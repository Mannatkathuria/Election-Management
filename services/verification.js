// Verification workflow: Stages 1-8 of the methodology.
//
// Scope of the biometric stages (unchanged from the earlier design):
//   Stage 4 face DETECTION and Stage 6 LIVENESS are real, measured on-device by
//   public/js/face-engine.js. The server validates the reported evidence and
//   applies the pass/fail rule.
//   Stage 5 face MATCHING is deliberately NOT implemented — the roll holds no
//   reference photographs — so it returns a flagged placeholder that must never
//   be read as a match result.
//
// Every run is owned by the account that started it. getOwned() enforces that,
// so an elector cannot read or advance another elector's verification by
// guessing a reference id.
const repo = require("../db/repository");
const port = require("../ports/electoralRollPort");
const audit = require("./audit");
const config = require("../config");

const STATUS = { IN_PROGRESS: "in_progress", VERIFIED: "verified", BLO_REVIEW: "blo_review" };

// ---------------- mock supporting credential ----------------
// In a real system this record would come from an issuer-backed, digitally
// verifiable source (Aadhaar Secure QR validation, a DigiLocker-issued
// document) rather than being fabricated locally. `demoScenario` exists only so
// the discrepancy branches can be demonstrated deterministically.
function buildMockCredential(electorRecord, credentialType, demoScenario) {
  const cred = {
    credentialType,
    name: electorRecord.name,
    dob: electorRecord.dob,
    gender: electorRecord.gender,
  };
  if (demoScenario === "minor_mismatch") {
    // e.g. a transliteration / spelling difference — low severity
    cred.name = cred.name.replace(/a/gi, "aa");
  }
  if (demoScenario === "significant_mismatch") {
    cred.dob = "1900-01-01";
    cred.gender = cred.gender === "M" ? "F" : "M";
  }
  return cred;
}

function normalize(s) {
  return String(s || "").trim().toLowerCase();
}

function compareRecords(electorRecord, credentialRecord) {
  const mismatches = [];
  const a = normalize(electorRecord.name).replace(/\s+/g, "");
  const b = normalize(credentialRecord.name).replace(/\s+/g, "");
  if (a !== b) mismatches.push({ field: "name", severity: "minor" });
  if (electorRecord.dob !== credentialRecord.dob) {
    mismatches.push({ field: "date of birth", severity: "significant" });
  }
  if (electorRecord.gender !== credentialRecord.gender) {
    mismatches.push({ field: "gender", severity: "significant" });
  }

  let classification = "consistent";
  if (mismatches.some((m) => m.severity === "significant")) classification = "significant_discrepancy";
  else if (mismatches.length > 0) classification = "minor_discrepancy";

  return { classification, mismatches };
}

// ---------------- ownership ----------------

// Returns the verification if the caller may act on it, else an error object.
async function getOwned(ref, user) {
  const record = await repo.getVerification(ref);
  if (!record) return { ok: false, status: 404, error: "Verification not found" };

  const isStaff = user && (user.role === "blo" || user.role === "eci");
  if (!isStaff && record.username !== (user ? user.username : null)) {
    // Deliberately 404 rather than 403: a 403 would confirm the ref exists.
    return { ok: false, status: 404, error: "Verification not found" };
  }
  return { ok: true, record };
}

// ---------------- Stage 1: start + lookup ----------------

async function start({ user }) {
  const ref = await repo.nextVerificationRef();
  const record = await repo.saveVerification({
    ref,
    username: user ? user.username : null,
    epic: user && user.epic ? user.epic : null,
    status: STATUS.IN_PROGRESS,
    reasons: [],
    stages: {},
    startedAt: Date.now(),
  });
  return record;
}

async function setStage(ref, name, data) {
  const record = await repo.getVerification(ref);
  if (!record) return null;
  const stages = Object.assign({}, record.stages || {});
  stages[name] = Object.assign({}, data, { at: Date.now() });
  return repo.saveVerification({ ref, stages });
}

async function lookup({ ref, user, method, epic, mobile, details }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  let matches = [];
  if (method === "epic") {
    const r = await port.findByEpic(epic);
    matches = r ? [r] : [];
  } else if (method === "mobile") {
    const r = await port.findByMobile(mobile);
    matches = r ? [r] : [];
  } else if (method === "details") {
    matches = await port.findByDetails(details || {});
  } else {
    return { ok: false, status: 400, error: "Lookup method must be epic, mobile or details" };
  }

  await setStage(ref, "lookup", { method, found: matches.length > 0, resultCount: matches.length });
  return { ok: true, matches };
}

async function confirmRecord({ ref, user, epic }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const record = await port.findByEpic(epic);
  if (!record) return { ok: false, status: 404, error: "Record not found on the roll" };

  await repo.saveVerification({ ref, epic: record.epic });
  await setStage(ref, "lookup_confirm", { record });
  return { ok: true, record };
}

// ---------------- Stage 2/3: credential + comparison ----------------

async function credential({ ref, user, credentialType, demoScenario }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const electorRecord =
    owned.record.stages && owned.record.stages.lookup_confirm
      ? owned.record.stages.lookup_confirm.record
      : null;
  if (!electorRecord) {
    return { ok: false, status: 400, error: "Complete the electoral-record lookup first" };
  }

  const credentialRecord = buildMockCredential(electorRecord, credentialType, demoScenario);
  const saved = await setStage(ref, "credential", {
    credentialType,
    record: credentialRecord,
    demoScenario: demoScenario || "match",
  });
  return { ok: true, record: credentialRecord, verification: saved };
}

async function compare({ ref, user }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const stages = owned.record.stages || {};
  const electorRecord = stages.lookup_confirm && stages.lookup_confirm.record;
  const credentialRecord = stages.credential && stages.credential.record;
  if (!electorRecord || !credentialRecord) {
    return { ok: false, status: 400, error: "Prior stages are incomplete" };
  }

  const result = compareRecords(electorRecord, credentialRecord);
  await setStage(ref, "compare", result);
  return Object.assign({ ok: true }, result);
}

// ---------------- Stage 4/5: face ----------------

async function faceDetect({ ref, user, detection }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const d = detection || {};
  const detected = d.detected === true;
  const score = typeof d.score === "number" ? d.score : 0;
  const box = d.box && typeof d.box === "object" ? d.box : null;
  const landmarksCount = typeof d.landmarksCount === "number" ? d.landmarksCount : 0;

  const problems = [];
  if (!detected) {
    problems.push("No face was detected in the captured frame");
  } else {
    if (score < config.detectionScoreMin) problems.push("Detection confidence is below the accepted floor");
    if (!box || !(box.width > 0) || !(box.height > 0)) problems.push("Detected face box is not usable");
    if (landmarksCount < config.landmarksRequired) problems.push("Facial landmarks were not resolved");
  }

  const result = {
    detected,
    accepted: detected && problems.length === 0,
    score,
    box,
    landmarksCount,
    problems,
  };
  await setStage(ref, "face_detect", result);
  return Object.assign({ ok: true }, result);
}

async function faceVerify({ ref, user, demoScenario }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  // NOT IMPLEMENTED — see the scope note at the top of this file. The mock roll
  // holds no reference photographs, so there is nothing to match against. This
  // placeholder exists only so Stage 7 routing can be demonstrated, and
  // `implemented: false` is surfaced in the UI so it cannot be mistaken for a
  // real match result.
  //
  // The value is a fixed constant, not a random number: the evaluator control
  // exists so each branch can be demonstrated *deterministically*, and a random
  // result would defeat that (choosing "everything consistent" would still fail
  // roughly one run in ten).
  const PLACEHOLDER_PASS = 0.93;
  const PLACEHOLDER_FAIL = 0.41;
  const confidence = demoScenario === "face_fail" ? PLACEHOLDER_FAIL : PLACEHOLDER_PASS;

  const result = {
    confidence: Number(confidence.toFixed(3)),
    pass: confidence >= config.faceThreshold,
    threshold: config.faceThreshold,
    implemented: false,
  };
  await setStage(ref, "face_verify", result);
  return Object.assign({ ok: true }, result);
}

// ---------------- Stage 6: liveness ----------------

async function livenessChallenge({ ref, user }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const shuffled = [...config.livenessChallengeBank].sort(() => Math.random() - 0.5);
  const sequence = shuffled.slice(0, 2);

  // Bind the issued sequence to this run. Without it the verify step would have
  // no record of what was actually asked, and a sequence could be answered
  // against a different run or replayed.
  await setStage(ref, "liveness_challenge", { sequence, issuedAt: Date.now() });
  return { ok: true, sequence, timeoutMs: config.livenessTimeoutMs };
}

async function livenessVerify({ ref, user, evidence }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const issued = owned.record.stages && owned.record.stages.liveness_challenge;
  if (!issued) {
    return { ok: false, status: 400, error: "No liveness challenge was issued for this run" };
  }

  const ev = evidence || {};
  const results = Array.isArray(ev.results) ? ev.results : [];
  const frames = Number(ev.frames) || 0;
  const framesWithFace = Number(ev.framesWithFace) || 0;
  const elapsedMs = Number(ev.elapsedMs) || 0;
  const faceRatio = frames ? framesWithFace / frames : 0;

  const problems = [];
  if (frames < config.livenessMinFrames) problems.push("Too few frames were analysed to establish liveness");
  if (faceRatio < config.livenessMinFaceRatio) problems.push("The face was not present for enough of the check");

  // Every issued challenge must be answered once, reported satisfied, and
  // backed by evidence of the right kind for that challenge.
  const byChallenge = new Map();
  results.forEach((r) => {
    if (r && typeof r.challenge === "string") byChallenge.set(r.challenge, r);
  });

  issued.sequence.forEach((challenge) => {
    const r = byChallenge.get(challenge);
    if (!r) {
      problems.push("Challenge not answered: " + challenge);
      return;
    }
    if (r.satisfied !== true) {
      problems.push("Challenge not satisfied: " + challenge);
      return;
    }
    if (challenge === "Blink twice" && !(typeof r.blinks === "number" && r.blinks >= config.minBlinks)) {
      problems.push("Blink challenge is not backed by the required blink evidence");
    }
    if (
      challenge.indexOf("Turn your head") === 0 &&
      !(typeof r.peakYaw === "number" && Math.abs(r.peakYaw) >= config.yawTurnThreshold)
    ) {
      problems.push("Head-turn challenge is not backed by the required rotation evidence");
    }
  });

  const result = {
    pass: problems.length === 0,
    problems,
    frames,
    framesWithFace,
    facePresentRatio: Math.round(faceRatio * 100) / 100,
    elapsedMs,
    challenges: issued.sequence,
  };
  await setStage(ref, "liveness", result);
  return Object.assign({ ok: true }, result);
}

// ---------------- Stage 7: final classification ----------------

async function finalize({ ref, user }) {
  const owned = await getOwned(ref, user);
  if (!owned.ok) return owned;

  const record = owned.record;

  // Idempotent: a run's classification and reference id are assigned once and
  // never re-decided. Besides matching the principle that no automated step may
  // silently re-classify a case, this stops durationMs from being re-measured
  // when the UI legitimately asks for the result more than once.
  if (record.status !== STATUS.IN_PROGRESS && record.finalizedAt) {
    return { ok: true, ...publicResult(record) };
  }

  const stages = record.stages || {};
  const lookup = stages.lookup_confirm;
  const compare = stages.compare;
  const face = stages.face_verify;
  const liveness = stages.liveness;

  const reasons = [];
  if (!lookup) reasons.push("Electoral record not identified");
  if (compare && compare.classification === "significant_discrepancy") {
    reasons.push("Significant discrepancy between electoral record and supporting credential");
  }
  if (face && !face.pass) reasons.push("Face verification confidence below threshold");
  if (liveness && !liveness.pass) reasons.push("Liveness challenge not satisfied");
  if (!face) reasons.push("Face verification not completed");
  if (!liveness) reasons.push("Liveness check not completed");

  const status = reasons.length === 0 ? STATUS.VERIFIED : STATUS.BLO_REVIEW;
  const durationMs = Date.now() - (record.startedAt || record.createdAt || Date.now());

  const saved = await repo.saveVerification({
    ref,
    status,
    reasons,
    durationMs,
    finalizedAt: Date.now(),
  });

  // Anything that could not be auto-confirmed becomes work for a human, never
  // an automatic rejection. This is the design's central commitment.
  if (status === STATUS.BLO_REVIEW) {
    await repo.addBloItem("verification", ref, { reasons, epic: saved.epic || null });
  }

  await audit.record(user, audit.ACTIONS.VERIFICATION_COMPLETED, {
    ref,
    status,
    durationMs,
    reasonCount: reasons.length,
  });

  return { ok: true, ...publicResult(saved) };
}

function publicResult(record) {
  return {
    ref: record.ref,
    status: record.status,
    reasons: record.reasons || [],
    referenceId: record.ref,
    durationMs: record.durationMs || 0,
    finalizedAt: record.finalizedAt || null,
  };
}

module.exports = {
  STATUS,
  buildMockCredential,
  compareRecords,
  getOwned,
  start,
  lookup,
  confirmRecord,
  credential,
  compare,
  faceDetect,
  faceVerify,
  livenessChallenge,
  livenessVerify,
  finalize,
};