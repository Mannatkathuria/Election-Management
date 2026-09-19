// Elector-facing API: the Stage 1-7 verification run plus new registration
// applications. Every route requires a signed-in account, and each run is
// owned by the account that started it — enforced inside the verification
// service (getOwned), not here.
const express = require("express");

const { requireAuth } = require("../middleware/guards");
const verification = require("../services/verification");
const registration = require("../services/registration");
const repo = require("../db/repository");

const router = express.Router();
router.use(requireAuth);

// Bridges the service layer's `{ ok: false, status, error/problems }`
// convention onto HTTP status codes; successful payloads pass through.
function send(res, result) {
  if (result && result.ok === false) {
    return res
      .status(result.status || 400)
      .json({
        error: result.error || (result.problems || ["Invalid request"]).join(". "),
        problems: result.problems || undefined,
        existingEpic: result.existingEpic || undefined,
        openId: result.openId || undefined,
      });
  }
  return res.json(result);
}

// ---- Stage 1: start the run, search the roll, confirm the record -----------

router.post("/start", async (req, res) => {
  const record = await verification.start({ user: req.user });
  res.status(201).json({ ref: record.ref, startedAt: record.startedAt, status: record.status });
});

router.post("/lookup", async (req, res) => {
  send(res, await verification.lookup({
    ref: req.body.ref,
    user: req.user,
    method: req.body.method,
    epic: req.body.epic,
    mobile: req.body.mobile,
    details: req.body.details,
  }));
});

router.post("/confirm", async (req, res) => {
  send(res, await verification.confirmRecord({
    ref: req.body.ref,
    user: req.user,
    epic: req.body.epic,
  }));
});

// ---- Stage 2/3: supporting credential + comparison --------------------------

router.post("/credential", async (req, res) => {
  send(res, await verification.credential({
    ref: req.body.ref,
    user: req.user,
    credentialType: req.body.credentialType || "mock_id",
    demoScenario: req.body.demoScenario,
  }));
});

router.post("/compare", async (req, res) => {
  send(res, await verification.compare({ ref: req.body.ref, user: req.user }));
});

// ---- Stage 4/5: face --------------------------------------------------------

router.post("/face/detect", async (req, res) => {
  send(res, await verification.faceDetect({
    ref: req.body.ref,
    user: req.user,
    detection: req.body.detection,
  }));
});

router.post("/face/verify", async (req, res) => {
  send(res, await verification.faceVerify({
    ref: req.body.ref,
    user: req.user,
    demoScenario: req.body.demoScenario,
  }));
});

// ---- Stage 6: liveness -------------------------------------------------------

router.post("/liveness/challenge", async (req, res) => {
  send(res, await verification.livenessChallenge({ ref: req.body.ref, user: req.user }));
});

router.post("/liveness/verify", async (req, res) => {
  send(res, await verification.livenessVerify({
    ref: req.body.ref,
    user: req.user,
    evidence: req.body.evidence,
  }));
});

// ---- Stage 7: classification -------------------------------------------------

router.post("/finalize", async (req, res) => {
  send(res, await verification.finalize({ ref: req.body.ref, user: req.user }));
});

// Current state of a run — lets a returning elector see where they stopped.
// Only the owner (or staff, for review) can read it; other refs 404.
router.get("/:ref", async (req, res) => {
  if (!/^PEV-\d+$/i.test(req.params.ref)) {
    return res.status(404).json({ error: "Verification not found" });
  }
  const owned = await verification.getOwned(req.params.ref, req.user);
  if (!owned.ok) return res.status(owned.status || 404).json({ error: owned.error });

  const r = owned.record;
  res.json({
    ref: r.ref,
    status: r.status,
    reasons: r.reasons || [],
    epic: r.epic || null,
    stages: Object.keys(r.stages || {}),
    startedAt: r.startedAt || null,
    durationMs: r.durationMs || 0,
    finalizedAt: r.finalizedAt || null,
  });
});

// ---- new registration application -------------------------------------------
// A well-formed application lands in the BLO field-verification queue.

router.post("/registrations", async (req, res) => {
  send(res, await registration.submit({ user: req.user, data: req.body || {} }));
});

// The signed-in elector's own applications and runs.
router.get("/my/registrations", async (req, res) => {
  const all = await repo.listRegistrations({ limit: 5000 });
  res.json({ registrations: all.filter((r) => r.submittedBy === req.user.username) });
});

router.get("/my/verifications", async (req, res) => {
  const runs = await repo.listVerificationsByUser(req.user.username, { limit: 50 });
  res.json({
    verifications: runs.map((r) => ({
      ref: r.ref,
      epic: r.epic || null,
      status: r.status,
      reasons: r.reasons || [],
      startedAt: r.startedAt || null,
      finalizedAt: r.finalizedAt || null,
      durationMs: r.durationMs || 0,
    })),
  });
});

module.exports = router;