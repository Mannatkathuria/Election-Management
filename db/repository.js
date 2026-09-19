// All Redis access lives here, so no route or service talks to a raw key.
//
// Every value inside a hash is JSON-encoded. That costs a few bytes but means a
// string, number, boolean, null, array or object always round-trips as the same
// type on the way out, which avoids the classic "is this '1' or 1?" bug class.
const { getClient } = require("./redis");
const config = require("../config");

const K = config.keyPrefix;

const keys = {
  elector: (epic) => `${K}elector:${String(epic).toUpperCase()}`,
  epics: () => `${K}epics`,
  mobileIndex: (mobile) => `${K}elector:mobile:${String(mobile).trim()}`,
  user: (username) => `${K}user:${String(username).toLowerCase()}`,
  users: () => `${K}users`,
  registration: (id) => `${K}registration:${id}`,
  registrations: () => `${K}registrations`,
  verification: (ref) => `${K}verification:${ref}`,
  verifications: () => `${K}verifications`,
  verificationsByUser: (username) => `${K}verifications:user:${String(username).toLowerCase()}`,
  bloQueue: () => `${K}blo:queue`,
  audit: () => `${K}audit`,
  baseline: () => `${K}baseline`,
  seq: (name) => `${K}seq:${name}`,
};

function toHash(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    out[k] = JSON.stringify(v === undefined ? null : v);
  }
  return out;
}

function fromHash(hash) {
  if (!hash || Object.keys(hash).length === 0) return null;
  const out = {};
  for (const [k, v] of Object.entries(hash)) {
    try {
      out[k] = JSON.parse(v);
    } catch (_) {
      out[k] = v;
    }
  }
  return out;
}

// Monotonic ids (REG-1001, PEV-1001, ...). INCR is atomic, so two concurrent
// registrations can never be handed the same id.
async function nextId(name, prefix) {
  const c = await getClient();
  const n = await c.incr(keys.seq(name));
  return `${prefix}-${1000 + n}`;
}

// ---------------- electors (the electoral roll) ----------------

async function upsertElector(record) {
  const c = await getClient();
  const epic = String(record.epic).toUpperCase();
  const existing = await c.hGetAll(keys.elector(epic));
  const now = Date.now();

  // Preserve the original createdAt across updates.
  const merged = Object.assign({}, fromHash(existing) || {}, record, {
    epic,
    createdAt: (fromHash(existing) || {}).createdAt || record.createdAt || now,
    updatedAt: now,
  });

  await c.hSet(keys.elector(epic), toHash(merged));
  await c.sAdd(keys.epics(), epic);
  if (merged.mobile) await c.set(keys.mobileIndex(merged.mobile), epic);
  return merged;
}

async function getElector(epic) {
  if (!epic) return null;
  const c = await getClient();
  return fromHash(await c.hGetAll(keys.elector(epic)));
}

async function findElectorByMobile(mobile) {
  if (!mobile) return null;
  const c = await getClient();
  const epic = await c.get(keys.mobileIndex(mobile));
  return epic ? getElector(epic) : null;
}

async function deleteElector(epic) {
  const c = await getClient();
  const record = await getElector(epic);
  if (!record) return false;
  await c.del(keys.elector(epic));
  await c.sRem(keys.epics(), String(epic).toUpperCase());
  if (record.mobile) await c.del(keys.mobileIndex(record.mobile));
  return true;
}

// The roll is small enough that filtering in-process is fine, and it keeps the
// prototype free of a RediSearch dependency. A production roll would search
// server-side against an index.
async function listElectors({ search = "", limit = 100, offset = 0 } = {}) {
  const c = await getClient();
  const epics = await c.sMembers(keys.epics());
  const records = [];
  for (const epic of epics.sort()) {
    const r = await getElector(epic);
    if (r) records.push(r);
  }
  const q = String(search).trim().toLowerCase();
  const filtered = q
    ? records.filter((r) =>
        [r.epic, r.name, r.relative, r.mobile, r.constituency, r.boothNo]
          .filter(Boolean)
          .some((f) => String(f).toLowerCase().includes(q))
      )
    : records;

  filtered.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  return { total: filtered.length, items: filtered.slice(offset, offset + limit) };
}

async function countElectors() {
  const c = await getClient();
  return c.sCard(keys.epics());
}

// ---------------- users (portal accounts) ----------------

async function createUser(user) {
  const c = await getClient();
  const username = String(user.username).toLowerCase();
  await c.hSet(keys.user(username), toHash(Object.assign({}, user, { username })));
  await c.sAdd(keys.users(), username);
  return Object.assign({}, user, { username });
}

async function getUser(username) {
  if (!username) return null;
  const c = await getClient();
  return fromHash(await c.hGetAll(keys.user(username)));
}

async function userExists(username) {
  const c = await getClient();
  return (await c.exists(keys.user(username))) === 1;
}

async function updateUser(username, patch) {
  const c = await getClient();
  const existing = await getUser(username);
  if (!existing) return null;
  const merged = Object.assign({}, existing, patch);
  await c.hSet(keys.user(String(username).toLowerCase()), toHash(merged));
  return merged;
}

async function listUsers() {
  const c = await getClient();
  const names = await c.sMembers(keys.users());
  const out = [];
  for (const n of names.sort()) {
    const u = await getUser(n);
    if (u) out.push(u);
  }
  return out;
}

// ---------------- registrations (voter -> BLO -> ECI) ----------------

async function createRegistration(data) {
  const c = await getClient();
  const id = await nextId("registration", "REG");
  const now = Date.now();
  const record = Object.assign({ status: "pending_blo", history: [] }, data, {
    id,
    createdAt: now,
    updatedAt: now,
  });
  await c.hSet(keys.registration(id), toHash(record));
  await c.zAdd(keys.registrations(), [{ score: now, value: id }]);
  return record;
}

async function getRegistration(id) {
  if (!id) return null;
  const c = await getClient();
  return fromHash(await c.hGetAll(keys.registration(id)));
}

async function updateRegistration(id, patch) {
  const c = await getClient();
  const existing = await getRegistration(id);
  if (!existing) return null;
  const merged = Object.assign({}, existing, patch, { updatedAt: Date.now() });
  await c.hSet(keys.registration(id), toHash(merged));
  return merged;
}

// Newest first, since both portals show the most recent submissions at the top.
async function listRegistrations({ status = null, limit = 500 } = {}) {
  const c = await getClient();
  const ids = await c.zRange(keys.registrations(), 0, -1, { REV: true });
  const out = [];
  for (const id of ids) {
    const r = await getRegistration(id);
    if (r && (!status || r.status === status)) out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

async function countRegistrationsByStatus() {
  const all = await listRegistrations({ limit: 100000 });
  const counts = { total: all.length, pending_blo: 0, pending_eci: 0, approved: 0, rejected: 0 };
  for (const r of all) {
    if (counts[r.status] !== undefined) counts[r.status] += 1;
  }
  return counts;
}

// ---------------- verifications (Stage 1-8 runs) ----------------

async function nextVerificationRef() {
  return nextId("verification", "PEV");
}

async function saveVerification(record) {
  const c = await getClient();
  const ref = record.ref;
  const existing = fromHash(await c.hGetAll(keys.verification(ref)));
  const merged = Object.assign({}, existing || {}, record, {
    createdAt: (existing || {}).createdAt || record.createdAt || Date.now(),
    updatedAt: Date.now(),
  });
  await c.hSet(keys.verification(ref), toHash(merged));
  await c.zAdd(keys.verifications(), [{ score: merged.createdAt, value: ref }]);
  if (merged.username) {
    await c.zAdd(keys.verificationsByUser(merged.username), [{ score: merged.createdAt, value: ref }]);
  }
  return merged;
}

async function getVerification(ref) {
  if (!ref) return null;
  const c = await getClient();
  return fromHash(await c.hGetAll(keys.verification(ref)));
}

async function listVerifications({ limit = 500 } = {}) {
  const c = await getClient();
  const refs = await c.zRange(keys.verifications(), 0, -1, { REV: true });
  const out = [];
  for (const ref of refs) {
    const v = await getVerification(ref);
    if (v) out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

async function listVerificationsByUser(username, { limit = 50 } = {}) {
  const c = await getClient();
  const refs = await c.zRange(keys.verificationsByUser(username), 0, -1, { REV: true });
  const out = [];
  for (const ref of refs) {
    const v = await getVerification(ref);
    if (v) out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------- BLO workflow queue ----------------
// One queue carries both kinds of work a Booth Level Officer handles:
//   registration:<id>  -> an application needing field verification
//   verification:<ref> -> a verification run that could not be auto-confirmed
// The member is prefixed so the portal knows which record to open.

const BLO_REASON_KEY = () => `${K}blo:reason`;

async function addBloItem(kind, id, reason) {
  const c = await getClient();
  const member = `${kind}:${id}`;
  await c.zAdd(keys.bloQueue(), [{ score: Date.now(), value: member }]);
  await c.hSet(BLO_REASON_KEY(), { [member]: JSON.stringify(reason || null) });
  return member;
}

async function listBloItems() {
  const c = await getClient();
  const members = await c.zRangeWithScores(keys.bloQueue(), 0, -1, { REV: true });
  const reasons = await c.hGetAll(BLO_REASON_KEY());
  return members.map((m) => {
    const [kind, ...rest] = String(m.value).split(":");
    let reason = null;
    try {
      reason = reasons[m.value] ? JSON.parse(reasons[m.value]) : null;
    } catch (_) {
      reason = null;
    }
    return { kind, id: rest.join(":"), member: m.value, addedAt: m.score, reason };
  });
}

async function removeBloItem(kind, id) {
  const c = await getClient();
  const member = `${kind}:${id}`;
  await c.zRem(keys.bloQueue(), member);
  await c.hDel(BLO_REASON_KEY(), member);
  return member;
}

// ---------------- audit log (append-only) ----------------

const AUDIT_CAP = 2000;

async function appendAudit(entry) {
  const c = await getClient();
  const record = Object.assign({ at: Date.now() }, entry);
  await c.lPush(keys.audit(), JSON.stringify(record));
  // Keep the list bounded so an unattended prototype cannot grow without limit.
  await c.lTrim(keys.audit(), 0, AUDIT_CAP - 1);
  return record;
}

async function listAudit(limit = 200) {
  const c = await getClient();
  const raw = await c.lRange(keys.audit(), 0, limit - 1);
  return raw.map((r) => {
    try {
      return JSON.parse(r);
    } catch (_) {
      return { at: 0, action: "unparseable", raw: r };
    }
  });
}

// ---------------- Stage 8 baseline samples ----------------

async function logBaseline(entry) {
  const c = await getClient();
  const record = Object.assign({ loggedAt: Date.now() }, entry);
  await c.lPush(keys.baseline(), JSON.stringify(record));
  return record;
}

async function listBaseline(limit = 1000) {
  const c = await getClient();
  const raw = await c.lRange(keys.baseline(), 0, limit - 1);
  return raw
    .map((r) => {
      try {
        return JSON.parse(r);
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean);
}

// ---------------- maintenance ----------------

// Wipes only this app's namespace, never the whole Redis instance.
async function resetAll() {
  const c = await getClient();
  const found = await c.keys(`${K}*`);
  if (found.length) await c.del(found);
  return found.length;
}

module.exports = {
  keys,
  nextId,
  // electors
  upsertElector,
  getElector,
  findElectorByMobile,
  deleteElector,
  listElectors,
  countElectors,
  // users
  createUser,
  getUser,
  userExists,
  updateUser,
  listUsers,
  // registrations
  createRegistration,
  getRegistration,
  updateRegistration,
  listRegistrations,
  countRegistrationsByStatus,
  // verifications
  nextVerificationRef,
  saveVerification,
  getVerification,
  listVerifications,
  listVerificationsByUser,
  // workflow queue
  addBloItem,
  listBloItems,
  removeBloItem,
  // audit + baseline
  appendAudit,
  listAudit,
  logBaseline,
  listBaseline,
  // maintenance
  resetAll,
};