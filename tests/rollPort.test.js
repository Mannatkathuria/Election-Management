// Tests for the dummy electoral-roll port.
//
// Own key namespace so this file can run in parallel with the others.
process.env.KEY_PREFIX = "vv:test:rollport:";

const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");

const port = require("../ports/electoralRollPort");
const repo = require("../db/repository");
const config = require("../config");
const { closeClient } = require("../db/redis");

before(async () => {
  await repo.resetAll();
});

after(async () => {
  await repo.resetAll();
  await closeClient();
});

describe("generator", () => {
  test("makeRng is deterministic for a given seed", () => {
    const a = port.makeRng(42);
    const b = port.makeRng(42);
    const seqA = [a(), a(), a()];
    const seqB = [b(), b(), b()];
    assert.deepEqual(seqA, seqB, "same seed must give the same stream");

    const c = port.makeRng(43);
    assert.notDeepEqual([c(), c(), c()], seqA, "different seed must differ");
  });

  test("generated electors are well formed", () => {
    const rng = port.makeRng(7);
    for (let i = 0; i < 50; i++) {
      const e = port.generateElector({ rng, mobileSeed: i });
      assert.match(e.epic, /^[A-Z]{3}\d{7}$/, `bad epic: ${e.epic}`);
      assert.ok(e.name && e.name.length > 3, "needs a name");
      assert.ok(["M", "F"].includes(e.gender), "gender is M or F");
      assert.match(e.dob, /^\d{4}-\d{2}-\d{2}$/, `bad dob: ${e.dob}`);
      assert.ok(e.age >= 18 && e.age <= 100, `implausible age: ${e.age}`);
      assert.ok(port.PARTS.some((p) => p.constituency === e.constituency));
      assert.match(e.mobile, /^\d{10}$/);
    }
  });

  test("ageFromDob is correct around the birthday boundary", () => {
    const now = new Date();
    const y = now.getFullYear();
    // Birthday already passed this year.
    assert.equal(port.ageFromDob(`${y - 30}-01-01`), 30);
    // Birthday not yet reached this year (Dec 31 unless today is Dec 31).
    const future = `${y - 30}-12-31`;
    const expected = now.getUTCMonth() === 11 && now.getUTCDate() === 31 ? 30 : 29;
    assert.equal(port.ageFromDob(future), expected);
  });
});

describe("port interface", () => {
  test("seed populates the roll with unique epics and mobiles", async () => {
    const created = await port.seed({ count: 12, seed: 1234 });
    assert.equal(created.length, 12, "should create exactly the requested count");

    const epics = created.map((e) => e.epic);
    const mobiles = created.map((e) => e.mobile);
    assert.equal(new Set(epics).size, 12, "epics must be unique");
    assert.equal(new Set(mobiles).size, 12, "mobiles must be unique");
    assert.equal(await port.count(), 12);
  });

  test("re-seeding adds rather than duplicating", async () => {
    const before = await port.count();
    const again = await port.seed({ count: 5, seed: 1234 });
    assert.equal(again.length, 5);
    assert.equal(await port.count(), before + 5);

    // Nothing was overwritten: every original epic is still present.
    const all = await port.search({ limit: 1000 });
    const epics = all.items.map((e) => e.epic);
    assert.equal(new Set(epics).size, epics.length, "no duplicate epics on the roll");
  });

  test("findByEpic and findByMobile resolve to the same record", async () => {
    const sample = (await port.search({ limit: 1 })).items[0];
    const byEpic = await port.findByEpic(sample.epic);
    const byMobile = await port.findByMobile(sample.mobile);
    assert.equal(byEpic.epic, sample.epic);
    assert.equal(byMobile.epic, sample.epic, "both indexes must agree");
  });

  test("findByEpic is case-insensitive and null-safe", async () => {
    const sample = (await port.search({ limit: 1 })).items[0];
    const lower = await port.findByEpic(sample.epic.toLowerCase());
    assert.equal(lower.epic, sample.epic);
    assert.equal(await port.findByEpic("ZZZ0000000"), null);
    assert.equal(await port.findByEpic(null), null);
  });

  test("findByDetails narrows by name, dob and relative", async () => {
    const sample = (await port.search({ limit: 1 })).items[0];

    const byName = await port.findByDetails({ name: sample.name });
    assert.ok(byName.some((r) => r.epic === sample.epic));

    const byNameDob = await port.findByDetails({ name: sample.name, dob: sample.dob });
    assert.ok(byNameDob.some((r) => r.epic === sample.epic));

    // A wrong dob must exclude the record.
    const wrongDob = await port.findByDetails({ name: sample.name, dob: "1900-01-01" });
    assert.equal(wrongDob.some((r) => r.epic === sample.epic), false);

    assert.deepEqual(await port.findByDetails({}), [], "no name means no results");
  });

  test("issueEpic mints an unused code", async () => {
    const epic = await port.issueEpic();
    assert.match(epic, /^[A-Z]{3}\d{7}$/);
    assert.equal(await port.findByEpic(epic), null, "minted epic must not already exist");
  });

  test("publish then remove", async () => {
    const rng = port.makeRng(99);
    const record = port.generateElector({ rng, mobileSeed: 999999 });
    record.epic = "PUB0000001";

    await port.publish(record);
    assert.equal((await port.findByEpic("PUB0000001")).name, record.name);

    assert.equal(await port.remove("PUB0000001"), true);
    assert.equal(await port.findByEpic("PUB0000001"), null);
  });
});

describe("simulated transport", () => {
  test("latency is applied", async () => {
    const original = config.rollPort.latencyMs;
    config.rollPort.latencyMs = 60;
    const t0 = Date.now();
    await port.findByEpic("ANY");
    const elapsed = Date.now() - t0;
    config.rollPort.latencyMs = original;
    assert.ok(elapsed >= 55, `expected >=55ms, got ${elapsed}ms`);
  });

  test("failure injection raises RollServiceError", async () => {
    const original = config.rollPort.failureRate;
    config.rollPort.failureRate = 1;
    await assert.rejects(() => port.findByEpic("ANY"), (err) => {
      assert.equal(err.name, "RollServiceError");
      assert.equal(err.unavailable, true);
      return true;
    });
    config.rollPort.failureRate = original;
  });
});