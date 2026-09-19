// Service-layer tests: the registration state machine and the verification
// workflow, exercised against real Redis.
//
//   node --test tests/
//
// Own key namespace so this file can run in parallel with the others.
process.env.KEY_PREFIX = "vv:test:services:";

const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");

const repo = require("../db/repository");
const port = require("../ports/electoralRollPort");
const registration = require("../services/registration");
const verification = require("../services/verification");
const auth = require("../services/auth");
const { closeClient } = require("../db/redis");

const VOTER = { username: "voter1", role: "voter" };
const BLO = { username: "blo1", role: "blo" };
const ECI = { username: "eci1", role: "eci" };

const VALID_APPLICATION = {
  name: "Test Applicant",
  relative: "Test Parent",
  gender: "F",
  dob: "1995-06-15",
  mobile: "9111111111",
  address: "12 Ward Road, Mandi",
  constituency: "Mandi - Part 14",
  boothNo: "14",
};

before(async () => {
  await repo.resetAll();
  await port.seed({ count: 10, seed: 555 });
});

after(async () => {
  await repo.resetAll();
  await closeClient();
});

describe("registration validation", () => {
  test("accepts a well-formed application", () => {
    assert.deepEqual(registration.validate(VALID_APPLICATION), []);
  });

  test("rejects each malformed field", () => {
    const cases = [
      [{ name: "ab" }, "name"],
      [{ relative: "x" }, "relative"],
      [{ gender: "X" }, "gender"],
      [{ dob: "not-a-date" }, "dob"],
      [{ mobile: "12345" }, "mobile"],
      [{ address: "hi" }, "address"],
      [{ constituency: "" }, "constituency"],
      [{ boothNo: "" }, "boothNo"],
    ];
    for (const [patch, label] of cases) {
      const problems = registration.validate(Object.assign({}, VALID_APPLICATION, patch));
      assert.ok(problems.length > 0, `expected a problem for ${label}`);
    }
  });

  test("enforces the minimum age", () => {
    const tooYoung = new Date();
    tooYoung.setFullYear(tooYoung.getFullYear() - 10);
    const dob = tooYoung.toISOString().slice(0, 10);
    const problems = registration.validate(Object.assign({}, VALID_APPLICATION, { dob }));
    assert.ok(problems.some((p) => p.includes("at least 18")), problems.join("; "));
  });

  test("nobody can be older than 120", () => {
    const problems = registration.validate(Object.assign({}, VALID_APPLICATION, { dob: "1850-01-01" }));
    assert.ok(problems.some((p) => p.toLowerCase().includes("implausible")), problems.join("; "));
  });
});

describe("registration workflow", () => {
  test("full chain: submit -> BLO approve -> ECI approve issues an EPIC", async () => {
    const submitted = await registration.submit({ user: VOTER, data: VALID_APPLICATION });
    assert.equal(submitted.ok, true);
    assert.equal(submitted.registration.status, "pending_blo");

    const id = submitted.registration.id;
    const queue = await repo.listBloItems();
    assert.ok(queue.some((i) => i.kind === "registration" && i.id === id), "must enter the BLO queue");

    const blo = await registration.bloDecision({ actor: BLO, id, decision: "approve", note: "verified at door" });
    assert.equal(blo.ok, true);
    assert.equal(blo.registration.status, "pending_eci");
    assert.equal((await repo.listBloItems()).some((i) => i.id === id), false, "leaves the BLO queue");

    const eci = await registration.eciDecision({ actor: ECI, id, decision: "approve", note: "approved" });
    assert.equal(eci.ok, true);
    assert.equal(eci.registration.status, "approved");
    assert.match(eci.registration.epic, /^[A-Z]{3}\d{7}$/, "an EPIC must be issued");

    const onRoll = await port.findByEpic(eci.registration.epic);
    assert.ok(onRoll, "the elector must now be on the roll");
    assert.equal(onRoll.name, VALID_APPLICATION.name);
    assert.equal(onRoll.source, "registration");

    const history = eci.registration.history.map((h) => h.action);
    assert.deepEqual(history, ["submitted", "blo_approved", "eci_approved"]);
  });

  test("state guards: steps cannot be taken out of order", async () => {
    const s = await registration.submit({
      user: VOTER,
      data: Object.assign({}, VALID_APPLICATION, { mobile: "9222222222", name: "Out Of Order" }),
    });
    const id = s.registration.id;

    const tooEarly = await registration.eciDecision({ actor: ECI, id, decision: "approve" });
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.status, 409, "ECI cannot approve before BLO review");

    await registration.bloDecision({ actor: BLO, id, decision: "approve" });
    const twice = await registration.bloDecision({ actor: BLO, id, decision: "approve" });
    assert.equal(twice.ok, false);
    assert.equal(twice.status, 409, "BLO cannot re-decide a settled case");
  });

  test("rejection requires a reason", async () => {
    const s = await registration.submit({
      user: VOTER,
      data: Object.assign({}, VALID_APPLICATION, { mobile: "9333333333", name: "Needs Reason" }),
    });
    const noNote = await registration.bloDecision({ actor: BLO, id: s.registration.id, decision: "reject" });
    assert.equal(noNote.ok, false);
    assert.equal(noNote.status, 400);

    const withNote = await registration.bloDecision({
      actor: BLO, id: s.registration.id, decision: "reject", note: "documents unclear",
    });
    assert.equal(withNote.ok, true);
    assert.equal(withNote.registration.status, "rejected");
    assert.equal((await repo.listBloItems()).some((i) => i.id === s.registration.id), false);
  });
});

describe("registration safeguards", () => {
  test("a mobile already on the roll cannot re-register", async () => {
    const existing = (await port.search({ limit: 1 })).items[0];
    const res = await registration.submit({
      user: VOTER,
      data: Object.assign({}, VALID_APPLICATION, { mobile: existing.mobile, name: "Duplicate" }),
    });
    assert.equal(res.ok, false);
    assert.ok(res.problems[0].includes("already registered"), res.problems[0]);
    assert.equal(res.existingEpic, existing.epic);
  });

  test("one open application per mobile at a time", async () => {
    const data = Object.assign({}, VALID_APPLICATION, { mobile: "9444444444", name: "First Time" });
    const first = await registration.submit({ user: VOTER, data });
    assert.equal(first.ok, true);

    const second = await registration.submit({ user: VOTER, data });
    assert.equal(second.ok, false);
    assert.ok(second.problems[0].includes("already an open application"), second.problems[0]);
    assert.equal(second.openId, first.registration.id);
  });

  test("ECI rejection issues no EPIC and adds nobody to the roll", async () => {
    const before = await port.count();
    const s = await registration.submit({
      user: VOTER,
      data: Object.assign({}, VALID_APPLICATION, { mobile: "9555555555", name: "Eci Reject" }),
    });
    await registration.bloDecision({ actor: BLO, id: s.registration.id, decision: "approve" });
    const rej = await registration.eciDecision({
      actor: ECI, id: s.registration.id, decision: "reject", note: "not eligible",
    });
    assert.equal(rej.ok, true);
    assert.equal(rej.registration.status, "rejected");
    assert.equal(rej.registration.epic, undefined, "no EPIC on a rejected application");
    assert.equal(await port.count(), before, "roll size unchanged");
  });

  test("unknown registration id returns 404", async () => {
    const res = await registration.bloDecision({ actor: BLO, id: "REG-999999", decision: "approve" });
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
  });

  test("an approving ECI binds the new EPIC to the submitting account", async () => {
    await auth.createAccount({ username: "applicant", password: "password123", role: "voter" });
    const s = await registration.submit({
      user: { username: "applicant", role: "voter" },
      data: Object.assign({}, VALID_APPLICATION, { mobile: "9666666666", name: "Bound Applicant" }),
    });
    await registration.bloDecision({ actor: BLO, id: s.registration.id, decision: "approve" });
    const eci = await registration.eciDecision({ actor: ECI, id: s.registration.id, decision: "approve" });

    const account = await repo.getUser("applicant");
    assert.equal(account.epic, eci.registration.epic, "account must be bound to the issued EPIC");
  });
});

describe("verification: ownership", () => {
  test("a voter cannot touch another voter's run", async () => {
    const mine = await verification.start({ user: { username: "alice", role: "voter" } });

    const stolenLookup = await verification.lookup({
      ref: mine.ref,
      user: { username: "mallory", role: "voter" },
      method: "epic",
      epic: "ABC1234567",
    });
    assert.equal(stolenLookup.ok, false);
    assert.equal(stolenLookup.status, 404, "must not reveal that the ref exists");

    const stolenFinalize = await verification.finalize({
      ref: mine.ref,
      user: { username: "mallory", role: "voter" },
    });
    assert.equal(stolenFinalize.ok, false);
    assert.equal(stolenFinalize.status, 404);
  });

  test("staff can act on any run", async () => {
    const run = await verification.start({ user: { username: "bob", role: "voter" } });
    const asBlo = await verification.finalize({ ref: run.ref, user: BLO });
    assert.equal(asBlo.ok, true);
    const asEci = await verification.finalize({ ref: run.ref, user: ECI });
    assert.equal(asEci.ok, true);
  });

  test("unknown reference returns 404", async () => {
    const res = await verification.lookup({ ref: "PEV-000000", user: VOTER, method: "epic", epic: "X" });
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
  });
});

// ---------------- full Stage 1-8 pipeline ----------------

const GOOD_DETECTION = {
  detected: true,
  score: 0.91,
  box: { x: 100, y: 60, width: 200, height: 200 },
  landmarksCount: 68,
};

function evidenceFor(sequence) {
  const results = sequence.map((c) => {
    if (c === "Blink twice") return { challenge: c, satisfied: true, blinks: 2 };
    if (c.indexOf("Turn your head to the left") === 0) return { challenge: c, satisfied: true, peakYaw: -0.24 };
    if (c.indexOf("Turn your head to the right") === 0) return { challenge: c, satisfied: true, peakYaw: 0.24 };
    return { challenge: c, satisfied: true };
  });
  return { results, frames: 140, framesWithFace: 137, elapsedMs: 6000 };
}

async function runStages(ref, user, epic, { demoScenario = "match", liveness = true, face = true } = {}) {
  await verification.lookup({ ref, user, method: "epic", epic });
  await verification.confirmRecord({ ref, user, epic });
  await verification.credential({ ref, user, credentialType: "aadhaar_qr", demoScenario });
  await verification.compare({ ref, user });
  await verification.faceDetect({ ref, user, detection: GOOD_DETECTION });
  if (face) {
    await verification.faceVerify({
      ref, user, demoScenario: demoScenario === "face_fail" ? "face_fail" : "match",
    });
  }
  if (liveness) {
    const ch = await verification.livenessChallenge({ ref, user });
    await verification.livenessVerify({ ref, user, evidence: evidenceFor(ch.sequence) });
  }
}

describe("verification: Stage 1-8 pipeline", () => {
  let epic;

  before(async () => {
    epic = (await port.search({ limit: 1 })).items[0].epic;
  });

  test("a fully compliant run is classified verified", async () => {
    const user = { username: "happy", role: "voter" };
    const run = await verification.start({ user });
    await runStages(run.ref, user, epic);

    const result = await verification.finalize({ ref: run.ref, user });
    assert.equal(result.ok, true);
    assert.equal(result.status, "verified");
    assert.deepEqual(result.reasons, []);
    assert.equal(result.referenceId, run.ref);
    assert.ok(result.durationMs >= 0);
  });

  test("a significant credential discrepancy routes to BLO review, never auto-reject", async () => {
    const user = { username: "mismatch", role: "voter" };
    const run = await verification.start({ user });
    await runStages(run.ref, user, epic, { demoScenario: "significant_mismatch" });

    const result = await verification.finalize({ ref: run.ref, user });
    assert.equal(result.status, "blo_review");
    assert.ok(result.reasons.some((r) => r.includes("Significant discrepancy")));

    const queue = await repo.listBloItems();
    assert.ok(queue.some((i) => i.kind === "verification" && i.id === run.ref), "must queue for a human");
  });

  test("a failed face placeholder routes to review with the right reason", async () => {
    const user = { username: "facefail", role: "voter" };
    const run = await verification.start({ user });
    await runStages(run.ref, user, epic, { demoScenario: "face_fail" });

    const result = await verification.finalize({ ref: run.ref, user });
    assert.equal(result.status, "blo_review");
    assert.ok(result.reasons.some((r) => r.includes("Face verification confidence below threshold")));
  });

  test("an incomplete run is referred with explicit 'not completed' reasons", async () => {
    const user = { username: "incomplete", role: "voter" };
    const run = await verification.start({ user });
    await verification.lookup({ ref: run.ref, user, method: "epic", epic });

    const result = await verification.finalize({ ref: run.ref, user });
    assert.equal(result.status, "blo_review");
    assert.ok(result.reasons.includes("Electoral record not identified"));
    assert.ok(result.reasons.includes("Face verification not completed"));
    assert.ok(result.reasons.includes("Liveness check not completed"));
  });
});

describe("verification: guarantees", () => {
  let epic;

  before(async () => {
    epic = (await port.search({ limit: 1 })).items[0].epic;
  });

  test("finalize is idempotent: same classification, id and duration", async () => {
    const user = { username: "idem", role: "voter" };
    const run = await verification.start({ user });
    await runStages(run.ref, user, epic);

    const first = await verification.finalize({ ref: run.ref, user });
    await new Promise((r) => setTimeout(r, 15));
    const second = await verification.finalize({ ref: run.ref, user });
    const third = await verification.finalize({ ref: run.ref, user });

    assert.equal(second.status, first.status);
    assert.equal(second.referenceId, first.referenceId);
    assert.equal(second.durationMs, first.durationMs, "duration must not be re-measured");
    assert.equal(third.durationMs, first.durationMs);
  });

  test("face detection rejects an empty frame", async () => {
    const user = { username: "noface", role: "voter" };
    const run = await verification.start({ user });
    const res = await verification.faceDetect({ ref: run.ref, user, detection: { detected: false } });
    assert.equal(res.accepted, false);
    assert.ok(res.problems.length > 0);
  });

  test("face detection rejects an unusable box or missing landmarks", async () => {
    const user = { username: "badbox", role: "voter" };
    const run = await verification.start({ user });
    const res = await verification.faceDetect({
      ref: run.ref,
      user,
      detection: { detected: true, score: 0.9, box: { width: 0, height: 0 }, landmarksCount: 4 },
    });
    assert.equal(res.accepted, false);
    assert.equal(res.problems.length, 2);
  });

  test("liveness refuses an unissued or unsatisfied challenge", async () => {
    const user = { username: "deadface", role: "voter" };
    const run = await verification.start({ user });

    const beforeChallenge = await verification.livenessVerify({ ref: run.ref, user, evidence: {} });
    assert.equal(beforeChallenge.ok, false);
    assert.equal(beforeChallenge.status, 400);

    const ch = await verification.livenessChallenge({ ref: run.ref, user });
    const unsatisfied = await verification.livenessVerify({
      ref: run.ref,
      user,
      evidence: {
        results: ch.sequence.map((c) => ({ challenge: c, satisfied: false })),
        frames: 100,
        framesWithFace: 99,
      },
    });
    assert.equal(unsatisfied.pass, false);
  });

  test("stage order is enforced by the service", async () => {
    const user = { username: "order", role: "voter" };
    const run = await verification.start({ user });

    const credFirst = await verification.credential({ ref: run.ref, user, credentialType: "pan", demoScenario: "match" });
    assert.equal(credFirst.ok, false);
    assert.equal(credFirst.status, 400, "credential before lookup must be refused");

    const compareFirst = await verification.compare({ ref: run.ref, user });
    assert.equal(compareFirst.ok, false);
    assert.equal(compareFirst.status, 400, "compare before credential must be refused");
  });

  test("the placeholder face stage is always flagged not-implemented", async () => {
    const user = { username: "flag", role: "voter" };
    const run = await verification.start({ user });
    const res = await verification.faceVerify({ ref: run.ref, user, demoScenario: "match" });
    assert.equal(res.implemented, false, "must never look like a real match");
    assert.equal(res.pass, true);

    const failing = await verification.faceVerify({ ref: run.ref, user, demoScenario: "face_fail" });
    assert.equal(failing.pass, false);
    assert.equal(failing.implemented, false);
  });
});