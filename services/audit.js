// Append-only audit trail. Every state change that matters goes through here so
// the ECI portal can show who did what, when — which is the whole point of a
// three-level workflow where decisions are made by different officers.
const repo = require("../db/repository");

// Actions are named "entity.verb" so they can be filtered by prefix later.
const ACTIONS = {
  LOGIN: "auth.login",
  LOGIN_FAILED: "auth.login_failed",
  LOGOUT: "auth.logout",
  ACCOUNT_CREATED: "auth.account_created",
  REGISTRATION_SUBMITTED: "registration.submitted",
  REGISTRATION_BLO_APPROVED: "registration.blo_approved",
  REGISTRATION_BLO_REJECTED: "registration.blo_rejected",
  REGISTRATION_ECI_APPROVED: "registration.eci_approved",
  REGISTRATION_ECI_REJECTED: "registration.eci_rejected",
  VERIFICATION_COMPLETED: "verification.completed",
  VERIFICATION_BLO_CLEARED: "verification.blo_cleared",
  VERIFICATION_BLO_REJECTED: "verification.blo_rejected",
  BASELINE_LOGGED: "metrics.baseline_logged",
  ROLL_SEEDED: "roll.seeded",
  DATA_RESET: "system.reset",
};

// `actor` is the session user (or null for system/anonymous events).
async function record(actor, action, details = {}) {
  return repo.appendAudit({
    action,
    actor: actor ? actor.username : "system",
    role: actor ? actor.role : "system",
    details,
  });
}

module.exports = { ACTIONS, record };