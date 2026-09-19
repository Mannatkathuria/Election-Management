// ECI portal API: commission-level oversight. The ECI sees everything but
// decides only the final step — approving a registration mints an EPIC and
// publishes the elector onto the roll via the electoral-roll port. Also hosts
// the roll browser, the append-only audit trail and the demo roll seeder.
const express = require("express");

const { requireRole } = require("../middleware/guards");
const repo = require("../db/repository");
const roll = require("../ports/electoralRollPort");
const registration = require("../services/registration");
const verification = require("../services/verification");
const audit = require("../services/audit");

const router = express.Router();
router.use(requireRole("eci"));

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

router.get("/overview", async (req, res) => {
  const [regCounts, verifications, rollCount, users] = await Promise.all([
    repo.countRegistrationsByStatus(),
    repo.listVerifications({ limit: 500 }),
    roll.count(),
    repo.listUsers(),
  ]);

  const finalized = verifications.filter(
    (v) => v.status && v.status !== verification.STATUS.IN_PROGRESS
  );
  const byRole = users.reduce((acc, u) => {
    acc[u.role] = (acc[u.role] || 0) + 1;
    return acc;
  }, {});

  res.json({
    counts: {
      registrations: regCounts,
      roll: rollCount,
      users: { total: users.length, byRole },
      verifications: {
        total: finalized.length,
        verified: finalized.filter((v) => v.status === verification.STATUS.VERIFIED).length,
        bloReview: finalized.filter((v) => v.status === verification.STATUS.BLO_REVIEW).length,
        rejected: finalized.filter((v) => v.status === "rejected").length,
      },
    },
  });
});

router.get("/registrations", async (req, res) => {
  res.json({ registrations: await registration.listByStatus(req.query.status || null) });
});

// Final decision. Approval is the moment an EPIC is minted and the elector is
// published onto the roll (see registration.eciDecision).
router.post("/registrations/:id/decision", async (req, res) => {
  send(res, await registration.eciDecision({
    actor: req.user,
    id: req.params.id,
    decision: req.body.decision,
    note: req.body.note,
  }));
});

// Roll browser (search across epic / name / relative / mobile / booth).
router.get("/roll", async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  res.json({
    electors: await repo.listElectors({
      search: String(req.query.search || ""),
      limit,
      offset: Math.max(Number(req.query.offset) || 0, 0),
    }),
  });
});

// Demo utility: top the dummy roll up with generated electors.
router.post("/roll/seed", async (req, res) => {
  const n = Math.min(Math.max(Number((req.body || {}).count) || 12, 1), 200);
  const created = await roll.seed({ count: n, source: "eci-portal" });
  await audit.record(req.user, audit.ACTIONS.ROLL_SEEDED, {
    count: created.length,
    source: "eci-portal",
  });
  res.status(201).json({ ok: true, added: created.length, total: await roll.count() });
});

// Append-only trail: who approved what, who cleared which run, who signed in.
router.get("/audit", async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 2000);
  res.json({ entries: await repo.listAudit(limit) });
});

module.exports = router;