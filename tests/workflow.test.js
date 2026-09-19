// Repository tests for the registration / verification / audit workflow.
//   node --test tests/
//
// Own key namespace so this file can run in parallel with the others.
process.env.KEY_PREFIX = "vv:test:workflow:";

const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");

const repo = require("../db/repository");
const { closeClient } = require("../db/redis");

before(async () => {
  await repo.resetAll();
});

after(async () => {
  await repo.resetAll();
  await closeClient();
});

describe("registrations", () => {
  test("ids are sequential and unique", async () => {
    const a = await repo.createRegistration({ name: "A", mobile: "9000000001" });
    const b = await repo.createRegistration({ name: "B", mobile: "9000000002" });
    assert.match(a.id, /^REG-\d+$/);
    assert.notEqual(a.id, b.id);
    const na = Number(a.id.split("-")[1]);
    const nb = Number(b.id.split("-")[1]);
    assert.equal(nb, na + 1, "ids must be gap-free and sequential");
  });

  test("new registrations start pending BLO with an empty history", async () => {
    const r = await repo.createRegistration({ name: "Start State" });
    assert.equal(r.status, "pending_blo");
    assert.deepEqual(r.history, []);
    assert.equal(typeof r.createdAt, "number");
  });

  test("update merges and stamps updatedAt", async () => {
    const r = await repo.createRegistration({ name: "Merges" });
    await new Promise((res) => setTimeout(res, 5));
    const updated = await repo.updateRegistration(r.id, {
      status: "pending_eci",
      history: [{ by: "blo1", action: "forwarded" }],
    });
    assert.equal(updated.status, "pending_eci");
    assert.equal(updated.name, "Merges", "original fields must survive");
    assert.equal(updated.history.length, 1);
    assert.ok(updated.updatedAt > updated.createdAt);
  });

  test("list filters by status and is newest-first", async () => {
    await repo.createRegistration({ name: "Filter Pending" });
    const r = await repo.createRegistration({ name: "Filter Approved" });
    await repo.updateRegistration(r.id, { status: "approved" });

    const approved = await repo.listRegistrations({ status: "approved" });
    assert.ok(approved.length >= 1);
    assert.ok(approved.every((x) => x.status === "approved"));

    const all = await repo.listRegistrations();
    assert.ok(all[0].createdAt >= all[all.length - 1].createdAt, "newest first");
  });

  test("countRegistrationsByStatus totals correctly", async () => {
    const counts = await repo.countRegistrationsByStatus();
    const all = await repo.listRegistrations();
    assert.equal(counts.total, all.length);
    const sum = counts.pending_blo + counts.pending_eci + counts.approved + counts.rejected;
    assert.equal(sum, counts.total, "every registration falls in exactly one bucket");
  });

  test("unknown registration returns null", async () => {
    assert.equal(await repo.getRegistration("REG-999999"), null);
    assert.equal(await repo.updateRegistration("REG-999999", { status: "x" }), null);
  });
});

describe("verifications", () => {
  test("refs are sequential and prefixed PEV-", async () => {
    const r1 = await repo.nextVerificationRef();
    const r2 = await repo.nextVerificationRef();
    assert.match(r1, /^PEV-\d+$/);
    assert.equal(Number(r2.split("-")[1]), Number(r1.split("-")[1]) + 1);
  });

  test("save then read round-trips nested stage objects", async () => {
    const ref = await repo.nextVerificationRef();
    await repo.saveVerification({
      ref,
      username: "voter1",
      epic: "ABC1234567",
      status: "verified",
      reasons: [],
      durationMs: 4231,
      stages: {
        lookup: { found: true, resultCount: 1 },
        compare: { classification: "consistent", mismatches: [] },
        liveness: { pass: true, frames: 140 },
      },
    });

    const got = await repo.getVerification(ref);
    assert.equal(got.status, "verified");
    assert.equal(got.durationMs, 4231);
    assert.equal(got.stages.lookup.found, true);
    assert.equal(got.stages.compare.classification, "consistent");
    assert.deepEqual(got.reasons, []);
    assert.equal(got.stages.liveness.frames, 140);
  });

  test("re-saving preserves createdAt", async () => {
    const ref = await repo.nextVerificationRef();
    const first = await repo.saveVerification({ ref, status: "blo_review", reasons: ["x"] });
    await new Promise((r) => setTimeout(r, 5));
    const second = await repo.saveVerification({ ref, status: "verified", reasons: [] });
    assert.equal(second.createdAt, first.createdAt, "createdAt must be stable");
    assert.equal(second.status, "verified", "later write wins for the changed field");
  });

  test("per-user index returns only that user's runs", async () => {
    const u = "only_me";
    const a = await repo.nextVerificationRef();
    await repo.saveVerification({ ref: a, username: u, status: "verified" });
    const mine = await repo.listVerificationsByUser(u);
    assert.ok(mine.length >= 1);
    assert.ok(mine.every((v) => v.username === u));
  });
});

describe("BLO queue", () => {
  test("items carry their kind so the portal can open the right record", async () => {
    await repo.addBloItem("registration", "REG-1001", { reason: "new application" });
    await repo.addBloItem("verification", "PEV-1005", { reason: "significant discrepancy" });
    const items = await repo.listBloItems();
    assert.ok(items.some((i) => i.kind === "registration" && i.id === "REG-1001"));
    const verItem = items.find((i) => i.kind === "verification");
    assert.equal(verItem.id, "PEV-1005");
    assert.equal(verItem.reason.reason, "significant discrepancy");
  });

  test("adding the same member twice does not duplicate it", async () => {
    await repo.addBloItem("registration", "REG-2000");
    await repo.addBloItem("registration", "REG-2000");
    const items = await repo.listBloItems();
    assert.equal(items.filter((i) => i.id === "REG-2000").length, 1);
  });

  test("remove takes it out of the queue", async () => {
    await repo.addBloItem("registration", "REG-3000");
    await repo.removeBloItem("registration", "REG-3000");
    const items = await repo.listBloItems();
    assert.equal(items.filter((i) => i.id === "REG-3000").length, 0);
  });
});

describe("audit log and baseline", () => {
  test("audit is newest-first and carries a timestamp", async () => {
    await repo.appendAudit({ action: "first", actor: "a" });
    await new Promise((r) => setTimeout(r, 5));
    await repo.appendAudit({ action: "second", actor: "b" });
    const log = await repo.listAudit(10);
    assert.equal(log[0].action, "second", "newest first");
    assert.equal(log[1].action, "first");
    assert.equal(typeof log[0].at, "number");
  });

  test("baseline samples round-trip", async () => {
    await repo.logBaseline({ durationSeconds: 412.5, label: "booth 14" });
    const samples = await repo.listBaseline();
    assert.ok(samples.length >= 1);
    assert.equal(samples[0].durationSeconds, 412.5);
    assert.equal(samples[0].label, "booth 14");
  });
});

describe("resetAll", () => {
  test("removes every namespaced key and nothing else", async () => {
    const { getClient } = require("../db/redis");
    const c = await getClient();
    await c.set("unrelated:key", "keep me");

    const removed = await repo.resetAll();
    assert.ok(removed > 0, "should have removed our keys");

    assert.equal(await c.exists("unrelated:key"), 1, "must not touch other namespaces");
    assert.equal(await repo.countElectors(), 0);
    assert.equal((await repo.listVerifications()).length, 0);
    assert.equal((await repo.listBloItems()).length, 0);
    assert.equal((await repo.listAudit()).length, 0);

    await c.del("unrelated:key");
  });
});