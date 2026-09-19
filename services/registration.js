// Registration workflow: voter submits -> BLO verifies in the field -> ECI
// approves and an EPIC is issued onto the roll.
//
// Each step asserts the record is in the status it expects. Without those
// guards an ECI officer could approve an application that a BLO had never
// seen, or a BLO could re-decide an already-decided case — both of which would
// break the three-level separation this app exists to model.
const repo = require("../db/repository");
const port = require("../ports/electoralRollPort");
const audit = require("./audit");

const STATUS = {
  PENDING_BLO: "pending_blo",
  PENDING_ECI: "pending_eci",
  APPROVED: "approved",
  REJECTED: "rejected",
};

const MIN_AGE = 18;

function ageFromDob(dob) {
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  return age;
}

function validate(data) {
  const problems = [];
  const get = (k) => String((data && data[k]) || "").trim();

  if (get("name").length < 3) problems.push("Full name is required");
  if (get("relative").length < 3) problems.push("Relative's name is required");
  if (!["M", "F", "O"].includes(get("gender"))) problems.push("Gender must be M, F or O");

  const dob = get("dob");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    problems.push("Date of birth must be a valid date");
  } else {
    const age = ageFromDob(dob);
    if (age === null) problems.push("Date of birth is not a real date");
    else if (age < MIN_AGE) problems.push(`Electors must be at least ${MIN_AGE} years old`);
    else if (age > 120) problems.push("Date of birth is implausible");
  }

  if (!/^\d{10}$/.test(get("mobile"))) problems.push("Mobile number must be exactly 10 digits");
  if (get("address").length < 5) problems.push("Address is required");
  if (!get("constituency")) problems.push("Constituency is required");
  if (!get("boothNo")) problems.push("Booth / part number is required");

  return problems;
}

async function submit({ user, data }) {
  const problems = validate(data);
  if (problems.length) return { ok: false, problems };

  const mobile = String(data.mobile).trim();

  // If this mobile is already on the roll there is nothing to register — the
  // elector should be verifying an existing record instead. Catching it here
  // avoids creating a duplicate that a BLO would then have to reject by hand.
  const existing = await port.findByMobile(mobile);
  if (existing) {
    return {
      ok: false,
      problems: [`That mobile number is already registered on the roll (${existing.epic}). Use verification instead of a new registration.`],
      existingEpic: existing.epic,
    };
  }

  // One open application per mobile at a time.
  const open = (await repo.listRegistrations({ limit: 5000 })).find(
    (r) => r.mobile === mobile && (r.status === STATUS.PENDING_BLO || r.status === STATUS.PENDING_ECI)
  );
  if (open) {
    return { ok: false, problems: [`There is already an open application for that mobile number (${open.id}).`], openId: open.id };
  }

  const record = await repo.createRegistration({
    name: String(data.name).trim(),
    relative: String(data.relative).trim(),
    gender: data.gender,
    dob: data.dob,
    mobile,
    address: String(data.address).trim(),
    constituency: data.constituency,
    boothNo: String(data.boothNo),
    age: ageFromDob(data.dob),
    submittedBy: user ? user.username : null,
    history: [{ at: Date.now(), by: user ? user.username : "anonymous", action: "submitted" }],
  });

  await repo.addBloItem("registration", record.id, { reason: "New application awaiting field verification" });
  await audit.record(user, audit.ACTIONS.REGISTRATION_SUBMITTED, {
    registrationId: record.id,
    name: record.name,
    boothNo: record.boothNo,
  });

  return { ok: true, registration: record };
}

async function bloDecision({ actor, id, decision, note }) {
  const record = await repo.getRegistration(id);
  if (!record) return { ok: false, status: 404, error: "Registration not found" };

  if (record.status !== STATUS.PENDING_BLO) {
    return {
      ok: false,
      status: 409,
      error: `This application is not awaiting BLO review (it is ${record.status})`,
    };
  }
  if (!["approve", "reject"].includes(decision)) {
    return { ok: false, status: 400, error: "Decision must be 'approve' or 'reject'" };
  }
  if (decision === "reject" && !String(note || "").trim()) {
    return { ok: false, status: 400, error: "A reason is required when rejecting an application" };
  }

  const historyEntry = {
    at: Date.now(),
    by: actor.username,
    action: decision === "approve" ? "blo_approved" : "blo_rejected",
    note: String(note || "").trim(),
  };

  const updated = await repo.updateRegistration(id, {
    status: decision === "approve" ? STATUS.PENDING_ECI : STATUS.REJECTED,
    bloDecision: { by: actor.username, at: Date.now(), decision, note: historyEntry.note },
    history: [...(record.history || []), historyEntry],
  });

  await repo.removeBloItem("registration", id);
  await audit.record(actor, decision === "approve" ? audit.ACTIONS.REGISTRATION_BLO_APPROVED : audit.ACTIONS.REGISTRATION_BLO_REJECTED, {
    registrationId: id,
    note: historyEntry.note,
  });

  return { ok: true, registration: updated };
}

async function eciDecision({ actor, id, decision, note }) {
  const record = await repo.getRegistration(id);
  if (!record) return { ok: false, status: 404, error: "Registration not found" };

  if (record.status !== STATUS.PENDING_ECI) {
    return {
      ok: false,
      status: 409,
      error: `This application is not awaiting ECI approval (it is ${record.status})`,
    };
  }
  if (!["approve", "reject"].includes(decision)) {
    return { ok: false, status: 400, error: "Decision must be 'approve' or 'reject'" };
  }
  if (decision === "reject" && !String(note || "").trim()) {
    return { ok: false, status: 400, error: "A reason is required when rejecting an application" };
  }

  if (decision === "reject") {
    const rejected = await repo.updateRegistration(id, {
      status: STATUS.REJECTED,
      eciDecision: { by: actor.username, at: Date.now(), decision, note: String(note || "").trim() },
      history: [
        ...(record.history || []),
        { at: Date.now(), by: actor.username, action: "eci_rejected", note: String(note || "").trim() },
      ],
    });
    await audit.record(actor, audit.ACTIONS.REGISTRATION_ECI_REJECTED, { registrationId: id, note });
    return { ok: true, registration: rejected };
  }

  // Approval is the moment an elector formally enters the roll, so the EPIC is
  // minted here rather than at submission — an unapproved application must
  // never consume an EPIC number.
  const epic = await port.issueEpic();

  const elector = await port.publish({
    epic,
    name: record.name,
    relative: record.relative,
    gender: record.gender,
    dob: record.dob,
    age: record.age,
    constituency: record.constituency,
    boothNo: record.boothNo,
    mobile: record.mobile,
    source: "registration",
    status: "active",
    registrationId: record.id,
  });

  const updated = await repo.updateRegistration(id, {
    status: STATUS.APPROVED,
    epic,
    issuedAt: Date.now(),
    eciDecision: { by: actor.username, at: Date.now(), decision, note: String(note || "").trim() },
    history: [
      ...(record.history || []),
      { at: Date.now(), by: actor.username, action: "eci_approved", note: String(note || "").trim(), epic },
    ],
  });

  // If an account submitted this application, bind the new EPIC to it so the
  // elector can immediately run the verification flow against their own record.
  let boundAccount = null;
  if (record.submittedBy) {
    const account = await repo.getUser(record.submittedBy);
    if (account) {
      await repo.updateUser(account.username, { epic });
      boundAccount = account.username;
    }
  }

  await audit.record(actor, audit.ACTIONS.REGISTRATION_ECI_APPROVED, {
    registrationId: id,
    epic,
    boundAccount,
  });

  return { ok: true, registration: updated, elector };
}

async function listByStatus(status) {
  return repo.listRegistrations({ status: status || null });
}

async function get(id) {
  return repo.getRegistration(id);
}

module.exports = {
  STATUS,
  MIN_AGE,
  ageFromDob,
  validate,
  submit,
  bloDecision,
  eciDecision,
  listByStatus,
  get,
};