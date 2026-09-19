// Authentication routes: sign-in, sign-out, session introspection and elector
// self-signup. Sessions are regenerated on every privilege change so a session
// id fixed before login cannot be reused afterwards.
const express = require("express");

const auth = require("../services/auth");
const audit = require("../services/audit");

const router = express.Router();

function regenerate(session) {
  return new Promise((resolve, reject) =>
    session.regenerate((e) => (e ? reject(e) : resolve()))
  );
}

function destroy(session) {
  return new Promise((resolve, reject) =>
    session.destroy((e) => (e ? reject(e) : resolve()))
  );
}

router.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  const outcome = await auth.authenticate(username, password);

  if (!outcome) {
    await audit.record(null, audit.ACTIONS.LOGIN_FAILED, {
      username: auth.normalizeUsername(username),
    });
    return res.status(401).json({ error: "Invalid username or password" });
  }
  if (outcome.disabled) {
    return res
      .status(403)
      .json({ error: "This account has been disabled", code: "ACCOUNT_DISABLED" });
  }

  await regenerate(req.session);
  req.session.user = outcome.user;
  await audit.record(outcome.user, audit.ACTIONS.LOGIN, { role: outcome.user.role });

  res.json({ user: outcome.user, redirectTo: auth.ROLE_HOME[outcome.user.role] || "/" });
});

router.post("/logout", async (req, res) => {
  const user = req.session.user;
  if (user) await audit.record(user, audit.ACTIONS.LOGOUT, {});
  await destroy(req.session);
  res.json({ ok: true });
});

router.get("/me", (req, res) => {
  res.json({
    user: (req.session && req.session.user) || null,
    roleHome: auth.ROLE_HOME,
  });
});

// Self-signup creates elector accounts only — staff accounts (blo, eci) are
// provisioned, never self-created, mirroring how the real hierarchy works.
router.post("/register", async (req, res) => {
  const { username, password, displayName } = req.body || {};
  const created = await auth.createAccount({
    username,
    password,
    role: "voter",
    displayName,
  });
  if (!created.ok) {
    return res
      .status(400)
      .json({ error: created.problems.join(". "), problems: created.problems });
  }

  await audit.record(created.user, audit.ACTIONS.ACCOUNT_CREATED, { role: "voter" });
  await regenerate(req.session);
  req.session.user = created.user;

  res.status(201).json({ user: created.user, redirectTo: auth.ROLE_HOME.voter });
});

module.exports = router;