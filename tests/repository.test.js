// Repository tests against a real Redis instance.
//   node --test tests/
//
// Each test file claims its own key namespace. node --test runs files in
// parallel processes, so without this every file's resetAll() would wipe the
// fixtures the others are mid-way through using.
process.env.KEY_PREFIX = "vv:test:repository:";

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

describe("electors", () => {
  test("upsert stores and reads back with types preserved", async () => {
    const saved = await repo.upsertElector({
      epic: "abc1234567", // lower case on purpose: should be normalised
      name: "Ritu Sharma",
      relative: "Om Prakash Sharma",
      gender: "F",
      dob: "1990-04-12",
      age: 36, // number must survive the JSON round trip
      constituency: "Mandi - Part 14",
      boothNo: "14",
      mobile: "9800000001",
      source: "seed",
    });

    assert.equal(saved.epic, "ABC1234567", "epic should be upper-cased");

    const got = await repo.getElector("ABC1234567");
    assert.equal(got.name, "Ritu Sharma");
    assert.equal(got.age, 36);
    assert.equal(typeof got.age, "number", "age must stay a number");
    assert.equal(got.constituency, "Mandi - Part 14");
  });

  test("mobile index resolves to the elector", async () => {
    await repo.upsertElector({ epic: "XYZ7654321", name: "Karan Thakur", mobile: "9800000002" });
    const found = await repo.findElectorByMobile("9800000002");
    assert.equal(found.epic, "XYZ7654321");
    assert.equal(found.name, "Karan Thakur");
  });

  test("unknown lookups return null, not a throw", async () => {
    assert.equal(await repo.getElector("NOPE0000000"), null);
    assert.equal(await repo.getElector(null), null);
    assert.equal(await repo.findElectorByMobile("0000000000"), null);
  });

  test("upsert preserves createdAt across updates", async () => {
    const first = await repo.upsertElector({ epic: "AAA0000001", name: "First" });
    await new Promise((r) => setTimeout(r, 5));
    const second = await repo.upsertElector({ epic: "AAA0000001", name: "Second" });
    assert.equal(second.createdAt, first.createdAt, "createdAt must not move");
    assert.ok(second.updatedAt >= first.updatedAt);
    assert.equal(second.name, "Second");
  });

  test("list and search", async () => {
    const all = await repo.listElectors();
    assert.ok(all.items.length >= 3);
    assert.equal(all.total, all.items.length);

    const byName = await repo.listElectors({ search: "ritu" });
    assert.equal(byName.items.length, 1);
    assert.equal(byName.items[0].name, "Ritu Sharma");

    const byBooth = await repo.listElectors({ search: "14" });
    assert.ok(byBooth.items.length >= 1);

    const paged = await repo.listElectors({ limit: 2, offset: 0 });
    assert.equal(paged.items.length, 2);
    assert.equal(paged.total, all.total, "total reflects the full match, not the page");
  });

  test("delete removes the record and its indexes", async () => {
    await repo.upsertElector({ epic: "DEL0000001", name: "Delete Me", mobile: "9999999999" });
    assert.equal(await repo.deleteElector("DEL0000001"), true);
    assert.equal(await repo.getElector("DEL0000001"), null);
    assert.equal(await repo.findElectorByMobile("9999999999"), null);
    assert.equal(await repo.deleteElector("DEL0000001"), false, "second delete is a no-op");
  });

  test("countElectors tracks the set", async () => {
    const n = await repo.countElectors();
    assert.equal(n, (await repo.listElectors()).items.length);
  });
});

describe("users", () => {
  test("create, read, exists, list", async () => {
    await repo.createUser({
      username: "Officer.One",
      password: "hash",
      salt: "s",
      role: "blo",
      displayName: "Officer One",
      boothNo: "14",
    });
    const u = await repo.getUser("officer.one"); // lookups are case-insensitive
    assert.equal(u.role, "blo");
    assert.equal(u.boothNo, "14");
    assert.equal(await repo.userExists("OFFICER.ONE"), true);
    assert.ok((await repo.listUsers()).some((x) => x.username === "officer.one"));
  });

  test("update merges without losing fields", async () => {
    const updated = await repo.updateUser("officer.one", { active: false });
    assert.equal(updated.active, false);
    assert.equal(updated.role, "blo", "role must survive a partial update");
  });

  test("creating the same username twice overwrites rather than duplicating", async () => {
    await repo.createUser({ username: "dupe", password: "a", role: "voter" });
    await repo.createUser({ username: "dupe", password: "b", role: "voter" });
    const users = await repo.listUsers();
    assert.equal(users.filter((u) => u.username === "dupe").length, 1);
    assert.equal((await repo.getUser("dupe")).password, "b");
  });
});