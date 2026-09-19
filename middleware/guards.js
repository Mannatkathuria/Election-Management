// Role guards.
//
// Two flavours, because the app serves both a JSON API and HTML pages:
//   - API guards answer 401/403 JSON so fetch() callers can react.
//   - Page guards redirect to the login screen, since a browser hitting an
//     HTML route should land somewhere usable rather than see raw JSON.
const auth = require("../services/auth");

function currentUser(req) {
  return req.session && req.session.user ? req.session.user : null;
}

function requireAuth(req, res, next) {
  const user = currentUser(req);
  if (!user) {
    return res.status(401).json({ error: "Not authenticated", code: "NOT_AUTHENTICATED" });
  }
  req.user = user;
  next();
}

function requireRole(...roles) {
  return function (req, res, next) {
    const user = currentUser(req);
    if (!user) {
      return res.status(401).json({ error: "Not authenticated", code: "NOT_AUTHENTICATED" });
    }
    if (!roles.includes(user.role)) {
      return res.status(403).json({
        error: `This action requires one of: ${roles.join(", ")}`,
        code: "FORBIDDEN",
        yourRole: user.role,
      });
    }
    req.user = user;
    next();
  };
}

// For HTML pages: bounce to the login page, remembering where they wanted to go.
function requirePageAuth(role) {
  return function (req, res, next) {
    const user = currentUser(req);
    if (!user) {
      const target = encodeURIComponent(req.originalUrl || "/");
      return res.redirect(`/login.html?next=${target}`);
    }
    if (role && user.role !== role) {
      // Send them to their own portal rather than showing a dead end.
      return res.redirect(auth.ROLE_HOME[user.role] || "/login.html");
    }
    req.user = user;
    next();
  };
}

module.exports = { currentUser, requireAuth, requireRole, requirePageAuth };