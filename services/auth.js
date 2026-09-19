// Portal accounts: password hashing, authentication and role definitions.
//
// scrypt and timingSafeEqual both come from Node's built-in crypto, so the
// password path adds no dependency. scrypt is deliberately slow and
// memory-hard, which is what makes an offline dictionary attack on a stolen
// hash expensive.
const crypto = require("crypto");
const repo = require("../db/repository");

const ROLES = ["voter", "blo", "eci"];

const ROLE_LABELS = {
  voter: "Elector",
  blo: "Booth Level Officer",
  eci: "Electoral Commission",
};

const ROLE_HOME = {
  voter: "/",
  blo: "/blo.html",
  eci: "/eci.html",
};

const MIN_PASSWORD_LENGTH = 8;
const SCRYPT_KEYLEN = 64;

function createPasswordRecord(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString("hex");
  return { salt, passwordHash };
}

function verifyPassword(password, passwordHash, salt) {
  if (typeof password !== "string" || !passwordHash || !salt) return false;

  const candidate = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(passwordHash, "hex");

  // timingSafeEqual throws on a length mismatch, so check first. Comparing in
  // constant time stops an attacker learning the hash from response timing.
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function normalizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

function validateCredentials({ username, password }) {
  const problems = [];
  const u = normalizeUsername(username);

  if (!u) problems.push("Username is required");
  else if (!/^[a-z0-9._-]{3,32}$/.test(u)) {
    problems.push("Username must be 3-32 characters: letters, digits, dot, underscore or hyphen");
  }
  if (!password) problems.push("Password is required");
  else if (String(password).length < MIN_PASSWORD_LENGTH) {
    problems.push(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  return { problems, username: u };
}

async function createAccount({ username, password, role, displayName, epic, boothNo, constituency }) {
  const { problems, username: u } = validateCredentials({ username, password });
  if (!ROLES.includes(role)) problems.push(`Role must be one of: ${ROLES.join(", ")}`);
  if (await repo.userExists(u)) problems.push("That username is already taken");
  if (problems.length) return { ok: false, problems };

  const { salt, passwordHash } = createPasswordRecord(password);
  const user = await repo.createUser({
    username: u,
    salt,
    passwordHash,
    role,
    displayName: displayName || u,
    epic: epic || null,
    boothNo: boothNo || null,
    constituency: constituency || null,
    active: true,
    createdAt: Date.now(),
  });

  return { ok: true, user: safeUser(user) };
}

// Strips secrets before a user record is ever put in a response or a session.
function safeUser(user) {
  if (!user) return null;
  const { passwordHash, salt, ...rest } = user;
  return rest;
}

async function authenticate(username, password) {
  const u = normalizeUsername(username);
  const user = await repo.getUser(u);

  // Always run a hash comparison, even when the user does not exist, so that a
  // missing account and a wrong password take a similar amount of time and the
  // response cannot be used to enumerate valid usernames.
  const decoySalt = "00000000000000000000000000000000";
  if (!user) {
    verifyPassword(password || "", "00", decoySalt);
    return null;
  }

  if (!verifyPassword(password, user.passwordHash, user.salt)) return null;
  if (user.active === false) return { disabled: true, user: safeUser(user) };
  return { disabled: false, user: safeUser(user) };
}

module.exports = {
  ROLES,
  ROLE_LABELS,
  ROLE_HOME,
  MIN_PASSWORD_LENGTH,
  createPasswordRecord,
  verifyPassword,
  normalizeUsername,
  validateCredentials,
  createAccount,
  safeUser,
  authenticate,
};