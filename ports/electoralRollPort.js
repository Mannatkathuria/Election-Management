// DUMMY APP-PORT: replicates the authorised ECI electoral-roll service.
//
// This module is the single boundary through which electoral-roll data is read
// or written. Nothing else in the app touches roll records directly. In a real
// deployment this is the one file you replace — with an HTTP client to the
// authorised ECI service (Voters' Services Portal / ERONET) under the
// appropriate legal and technical permissions — and the rest of the app is
// unaffected because it only depends on the functions exported at the bottom.
//
// Here it is a sandbox that (a) is backed by Redis so data persists, and
// (b) can generate realistic dummy electors, so the prototype has a populated
// roll to work against. It also simulates the things a real remote dependency
// does that a local function call does not: latency, and failure.
const repo = require("../db/repository");
const config = require("../config");

// ---------------- deterministic pseudo-random generation ----------------
// mulberry32: tiny, fast, and — crucially — seedable, so a given seed always
// produces the same roll. That makes seeded demos and tests reproducible.
function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MALE_NAMES = [
  "Karan Thakur", "Anil Kumar Negi", "Manoj Chauhan", "Rajesh Thakur",
  "Deepak Sharma", "Ashok Kumar", "Bhim Singh", "Hari Chand Thakur",
  "Vikram Rana", "Suresh Verma", "Roshan Lal", "Mohan Lal Sharma",
  "Chattar Singh", "Devender Kumar", "Naveen Chauhan", "Pankaj Negi",
];
const FEMALE_NAMES = [
  "Ritu Sharma", "Pooja Verma", "Simran Kaur", "Neha Rana",
  "Kavita Devi", "Meena Kumari", "Sunita Thakur", "Anita Sharma",
  "Rekha Devi", "Priya Negi", "Shalini Chauhan", "Bimla Devi",
  "Sarita Rana", "Kamlesh Kumari", "Usha Sharma", "Nisha Thakur",
];
const RELATIVE_MALE = [
  "Om Prakash Sharma", "Devi Ram Thakur", "Suresh Verma", "Bhim Singh Negi",
  "Gurmeet Singh", "Ram Lal Chauhan", "Vinod Rana", "Hari Chand Thakur",
  "Roshan Lal", "Mohan Lal Sharma", "Suraj Bhan", "Chattar Singh",
];
const RELATIVE_FEMALE = [
  "Shanti Devi", "Kaushalya Devi", "Prem Lata", "Savitri Devi",
  "Nirmala Devi", "Pushpa Devi", "Ram Pyari", "Leela Wati",
];

// Booth/part pairs, matching the constituencies used by the original mock roll
// so seeded data and any hand-written fixtures stay consistent.
const PARTS = [
  { constituency: "Mandi - Part 03", boothNo: "03" },
  { constituency: "Mandi - Part 07", boothNo: "07" },
  { constituency: "Mandi - Part 09", boothNo: "09" },
  { constituency: "Mandi - Part 14", boothNo: "14" },
  { constituency: "Mandi - Part 18", boothNo: "18" },
  { constituency: "Mandi - Part 21", boothNo: "21" },
];

const EPIC_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function epicFrom(rng) {
  let letters = "";
  for (let i = 0; i < 3; i++) letters += EPIC_LETTERS[Math.floor(rng() * 26)];
  let digits = "";
  for (let i = 0; i < 7; i++) digits += Math.floor(rng() * 10);
  return letters + digits;
}

function ageFromDob(dob) {
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  return age;
}

// Generates one plausible elector record. `mobileSeed` keeps mobiles unique
// within a batch without needing to check Redis on every record.
function generateElector({ rng, part, mobileSeed, source = "seed" }) {
  const gender = rng() < 0.5 ? "F" : "M";
  const name = gender === "F" ? pick(rng, FEMALE_NAMES) : pick(rng, MALE_NAMES);
  // A relative listed on the roll is usually the father or husband, but a
  // mother can be given too — so both pools are reachable.
  const relative = rng() < 0.2 ? pick(rng, RELATIVE_FEMALE) : pick(rng, RELATIVE_MALE);
  const birthYear = 1955 + Math.floor(rng() * 50);
  const month = 1 + Math.floor(rng() * 12);
  const day = 1 + Math.floor(rng() * 28);
  const dob = `${birthYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const chosenPart = part || pick(rng, PARTS);

  return {
    epic: epicFrom(rng),
    name,
    relative,
    gender,
    dob,
    age: ageFromDob(dob),
    constituency: chosenPart.constituency,
    boothNo: chosenPart.boothNo,
    mobile: String(9800000000 + (mobileSeed % 1000000)),
    source,
    status: "active",
  };
}

// ---------------- simulated transport ----------------
// A real ECI service is a network dependency: it takes time, and it can fail.
// Both are simulated here so the UI is forced to handle them rather than being
// written against a free, infallible function call.
class RollServiceError extends Error {
  constructor(message) {
    super(message);
    this.name = "RollServiceError";
    this.unavailable = true;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function transport() {
  const { latencyMs, failureRate } = config.rollPort;
  if (latencyMs > 0) await sleep(latencyMs);
  if (failureRate > 0 && Math.random() < failureRate) {
    throw new RollServiceError("Electoral-roll service temporarily unavailable");
  }
}

// ---------------- port interface ----------------

async function findByEpic(epic) {
  await transport();
  if (!epic) return null;
  return repo.getElector(epic);
}

async function findByMobile(mobile) {
  await transport();
  if (!mobile) return null;
  return repo.findElectorByMobile(mobile);
}

// Mirrors the portal's "search by name / relative's name / date of birth" form.
// Name is a substring match; the other two are exact when supplied.
async function findByDetails({ name, dob, relative } = {}) {
  await transport();
  if (!name) return [];

  const { items } = await repo.listElectors({ search: name, limit: 500 });
  const n = String(name).trim().toLowerCase();
  const rel = relative ? String(relative).trim().toLowerCase() : null;

  return items.filter((r) => {
    const nameOk = String(r.name || "").toLowerCase().includes(n);
    const dobOk = dob ? r.dob === dob : true;
    const relOk = rel ? String(r.relative || "").toLowerCase().includes(rel) : true;
    return nameOk && dobOk && relOk;
  });
}

// Mints an unused EPIC. Loops because a generated code can collide with one
// already on the roll.
async function issueEpic(rng) {
  const random = rng || Math.random;
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = epicFrom(random);
    if (!(await repo.getElector(candidate))) return candidate;
  }
  throw new Error("Could not mint a unique EPIC after 25 attempts");
}

// Writes a record onto the roll. Used by seeding and by ECI approval.
async function publish(record) {
  await transport();
  return repo.upsertElector(record);
}

async function remove(epic) {
  await transport();
  return repo.deleteElector(epic);
}

async function count() {
  return repo.countElectors();
}

async function search(opts) {
  await transport();
  return repo.listElectors(opts);
}

// Populates the roll with generated dummy electors. Uniqueness is enforced
// against Redis rather than assumed from the generator.
async function seed({ count: n = 24, seed: seedValue = 20240918, source = "seed" } = {}) {
  const rng = makeRng(seedValue);
  const created = [];
  let mobileSeed = 1;
  let guard = 0;

  while (created.length < n && guard < n * 20) {
    guard += 1;
    const part = PARTS[(created.length + Math.floor(rng() * PARTS.length)) % PARTS.length];
    const candidate = generateElector({ rng, part, mobileSeed: mobileSeed++, source });

    if (await repo.getElector(candidate.epic)) continue;                       // epic collision
    if (await repo.findElectorByMobile(candidate.mobile)) continue;            // mobile collision

    created.push(await repo.upsertElector(candidate));
  }

  return created;
}

module.exports = {
  RollServiceError,
  // port interface
  findByEpic,
  findByMobile,
  findByDetails,
  issueEpic,
  publish,
  remove,
  count,
  search,
  seed,
  // exposed for tests and the seeder
  makeRng,
  generateElector,
  ageFromDob,
  PARTS,
  _pools: { MALE_NAMES, FEMALE_NAMES, RELATIVE_MALE, RELATIVE_FEMALE },
};