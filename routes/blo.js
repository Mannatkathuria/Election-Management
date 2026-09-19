// BLO portal API: the unified field queue (registration applications needing
// field verification + verification runs referred for review), decisions on
// both, the manual baseline stopwatch and the Stage 8 comparison metrics.
const express = require("express");

const { requireRole } = require("../middleware/guards");
const repo = require("../db/repository");
const registration = require("../services/registration");
const verification = require("../services/verification");
const audit = require("../services/audit");

const router = express.Router();
router.use(requireRole("blo"));

// Bridges the service layer's `{ ok: false, status, error/problems }`
// convention onto HTTP status codes; successful payloads pass through.
function send(res, result) {
  if (result && result.ok === false) {
    return res
      .status(result.status || 400)
      .json({
        error: result.error || (result.problems || ["Invalid request"]).join(". "),
        problems: result.problems || undefined,
      });
  }
  return res.json(result);
}

// --- descriptive statistics for the Stage 8 baseline comparison --------------
function mean(values) {
  return values.length ? values.reduce((s, x) => s + x, 0) / values.length : null;
}
function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
const round1 = (v) => (v === null || Number.isNaN(v) ? null : Math.round(v * 10) / 10);

// One queue carries both kinds of work a BLO handles. Stale members (record
// deleted underneath us) are pruned on read so the queue self-heals.
router.get("/queue", async (req, res) => {
  const items = [];
  for (const item of await repo.listBloItems()) {
    const record =
      item.kind === "registration"
        ? await repo.getRegistration(item.id)
        : await repo.getVerification(item.id);
    if (!record) {
      await repo.removeBloItem(item.kind, item.id);
      continue;
    }
    items.push({ ...item, record });
  }
  res.json({ items });
});

// Field decision on a registration application: approve moves it to the ECI
// queue, reject (with a reason) closes it.
router.post("/registrations/:id/decision", async (req, res) => {
  send(res, await registration.bloDecision({
    actor: req.user,
    id: req.params.id,
    decision: req.body.decision,
    note: req.body.note,
  }));
});

router.get("/verifications", async (req, res) => {
  const all = await repo.listVerifications({ limit: 500 });
  const records = all
    .filter((r) => r.status && r.status !== verification.STATUS.IN_PROGRESS)
    .map((r) => ({
      ref: r.ref,
      username: r.username || null,
      epic: r.epic || null,
      status: r.status,
      reasons: r.reasons || [],
      createdAt: r.createdAt,
      durationMs: r.durationMs || 0,
      finalizedAt: r.finalizedAt || null,
      bloResolution: r.bloResolution || null,
    }));
  res.json({ records });
});

// Human decision on a verification run that could not be auto-confirmed.
// "cleared" promotes the run to verified; "rejected" marks it not eligible.
// Both are recorded on the run and in the audit trail, and the queue item is
// removed — a decision is one-time and visible to the ECI afterwards.
router.post("/verifications/:ref/decision", async (req, res) => {
  const ref = req.params.ref;
  const record = await repo.getVerification(ref);
  if (!record) return res.status(404).json({ error: "Verification not found" });
  if (record.status !== verification.STATUS.BLO_REVIEW) {
    return res
      .status(409)
      .json({ error: `This run is not awaiting BLO review (it is ${record.status})` });
  }

  const { resolution, note } = req.body || {};
  if (!["cleared", "rejected"].includes(resolution)) {
    return res.status(400).json({ error: "Resolution must be 'cleared' or 'rejected'" });
  }
  if (resolution === "rejected" && !String(note || "").trim()) {
    return res.status(400).json({ error: "A reason is required when rejecting a verification" });
  }

  const bloResolution = {
    by: req.user.username,
    at: Date.now(),
    resolution,
    note: String(note || "").trim(),
  };
  const status = resolution === "cleared" ? verification.STATUS.VERIFIED : "rejected";
  const updated = await repo.saveVerification({
    ref,
    status,
    bloResolution,
    resolvedAt: bloResolution.at,
  });
  await repo.removeBloItem("verification", ref);

  await audit.record(
    req.user,
    resolution === "cleared"
      ? audit.ACTIONS.VERIFICATION_BLO_CLEARED
      : audit.ACTIONS.VERIFICATION_BLO_REJECTED,
    { ref, note: bloResolution.note }
  );

  res.json({
    ok: true,
    record: { ref: updated.ref, status: updated.status, bloResolution: updated.bloResolution },
  });
});

// Manual baseline sample (how long the same check takes without the platform).
router.post("/baseline", async (req, res) => {
  const { durationSeconds, label } = req.body || {};
  if (typeof durationSeconds !== "number" || !(durationSeconds > 0)) {
    return res.status(400).json({ error: "durationSeconds must be a positive number" });
  }
  const entry = await repo.logBaseline({
    durationSeconds,
    label: String(label || "").trim() || "Manual verification",
    loggedBy: req.user.username,
  });
  await audit.record(req.user, audit.ACTIONS.BASELINE_LOGGED, {
    durationSeconds,
    label: entry.label,
  });
  res.status(201).json({ ok: true, entry });
});

// Stage 8: baseline (manual) vs proposed (this prototype) comparison.
router.get("/metrics", async (req, res) => {
  const all = await repo.listVerifications({ limit: 500 });
  const finalized = all.filter((r) => r.status && r.status !== verification.STATUS.IN_PROGRESS);
  const proposed = finalized.map((r) => (r.durationMs || 0) / 1000).filter((x) => x > 0);
  const baseline = (await repo.listBaseline())
    .map((b) => b.durationSeconds)
    .filter((x) => typeof x === "number" && x > 0);

  const verified = finalized.filter((r) => r.status === verification.STATUS.VERIFIED).length;
  const bloReview = finalized.filter((r) => r.status === verification.STATUS.BLO_REVIEW).length;
  const rejected = finalized.filter((r) => r.status === "rejected").length;
  const resolved = finalized.filter((r) => r.bloResolution).length;

  res.json({
    counts: { total: finalized.length, verified, bloReview, rejected },
    baseline: {
      n: baseline.length,
      meanSeconds: round1(mean(baseline)),
      medianSeconds: round1(median(baseline)),
      p95Seconds: round1(percentile(baseline, 95)),
    },
    proposed: {
      n: proposed.length,
      meanSeconds: round1(mean(proposed)),
      medianSeconds: round1(median(proposed)),
      p95Seconds: round1(percentile(proposed, 95)),
      manualInterventionsPer100: finalized.length
        ? round1((resolved / finalized.length) * 100)
        : null,
      verificationSuccessRatePct: finalized.length
        ? round1((verified / finalized.length) * 100)
        : null,
    },
  });
});

module.exports = router;