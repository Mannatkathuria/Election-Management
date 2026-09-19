const STAGES = [
  { key: "lookup",     title: "Electoral record",   sub: "Find your entry in the roll" },
  { key: "credential", title: "Supporting credential", sub: "Confirm a trusted ID document" },
  { key: "compare",    title: "Information check",  sub: "Match record against credential" },
  { key: "face",       title: "Face capture",       sub: "Real on-device detection" },
  { key: "liveness",   title: "Liveness check",     sub: "Measured challenge" },
  { key: "result",     title: "Result",             sub: "Verified or BLO review" },
];

const state = {
  ref: null,
  startedAt: null,
  stepIndex: 0,
  electorRecord: null,
  demoScenario: "match",
  finalized: null,
};

const root = document.getElementById("stageRoot");

// ---------- timer ----------
function fmt(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}
setInterval(() => {
  if (!state.startedAt) return;
  document.getElementById("timerPill").textContent = fmt(Date.now() - state.startedAt);
}, 1000);

// ---------- stepper ----------
function renderStepper() {
  const el = document.getElementById("stepper");
  el.innerHTML = STAGES.map((s, i) => {
    const cls = i < state.stepIndex ? "done" : i === state.stepIndex ? "active" : "";
    const mark = i < state.stepIndex
      ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none"><path d="M5 12.5L10 17L19 7" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`
      : (i + 1);
    return `<div class="step ${cls}">
      <div class="step-badge">${mark}</div>
      <div class="step-label"><div class="title">${s.title}</div><div class="sub">${s.sub}</div></div>
    </div>`;
  }).join("");
}

function goTo(index) {
  // The camera is only needed for Stage 4 (face) and Stage 6 (liveness); release
  // it as soon as the elector moves elsewhere so the indicator light goes off.
  if (index !== 3 && index !== 4) stopCamera();
  state.stepIndex = index;
  renderStepper();
  const renderers = [renderLookup, renderCredential, renderCompare, renderFace, renderLiveness, renderResult];
  renderers[index]();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------- api helper ----------
// POST helper for the elector flow. A 401 means the session is gone (expired,
// or the cookie was cleared) — send the elector back to sign in, remembering
// where they were. Non-JSON error bodies are tolerated so the page degrades
// rather than throwing.
async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) {
      const next = encodeURIComponent(window.location.pathname);
      window.location.href = "/login.html?next=" + next;
      return data;
    }
    console.error("API error:", res.status, data.error || data);
  }
  return data;
}

// Finalising is a one-time event: cache the server's response so re-entering the
// result panel shows the assigned reference ID and the elapsed time that was
// actually recorded, instead of re-measuring and burning another reference ID.
async function finalizeOnce() {
  if (!state.finalized) {
    state.finalized = await api("/api/verify/finalize", { ref: state.ref });
  }
  return state.finalized;
}

// ---------- shared camera ----------
// One stream is shared between Stage 4 and Stage 6 so the elector is only asked
// for permission once, and it is released by goTo() when they move on.
const camera = { stream: null, rafLoop: null, generation: 0 };

async function startCamera(videoEl) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("This browser does not expose a camera API (getUserMedia)");
  }
  if (!camera.stream) {
    camera.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, facingMode: "user" },
    });
  }
  videoEl.srcObject = camera.stream;
  await videoEl.play().catch(() => {});
  return camera.stream;
}

function stopCamera() {
  // Bumping the generation invalidates any loop that is mid-inference, so a
  // loop started earlier can never reschedule itself after this point.
  camera.generation += 1;
  if (camera.rafLoop) {
    clearTimeout(camera.rafLoop);
    camera.rafLoop = null;
  }
  if (camera.stream) {
    camera.stream.getTracks().forEach((t) => t.stop());
    camera.stream = null;
  }
}

// Repeatedly analyses the live video and hands each measurement to `onFrame`.
// A timer rather than requestAnimationFrame: inference takes tens of
// milliseconds, so frame-rate scheduling would just queue up work.
// Only one loop is ever live; starting a new one supersedes the previous.
function runAnalysisLoop(videoEl, onFrame, intervalMs) {
  camera.generation += 1;
  const myGeneration = camera.generation;
  const active = () => myGeneration === camera.generation && !!camera.stream;

  const tick = async () => {
    if (!active()) return;
    let metrics;
    try {
      metrics = await FaceEngine.analyze(videoEl);
    } catch (e) {
      metrics = { detected: false, error: e.message };
    }
    if (!active()) return;
    onFrame(metrics);
    if (active()) camera.rafLoop = setTimeout(tick, intervalMs || 400);
  };

  camera.rafLoop = setTimeout(tick, 0);
  return () => { camera.generation += 1; };
}

function requireCameraSupport(container) {
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) return true;
  container.innerHTML = `<div class="demo-controls" style="border-color:#B0402A; background:#FBE3DE;">
      <strong>This browser cannot provide a camera feed.</strong>
      <p class="hint">Face detection and liveness are real measurements from your camera, so they cannot run without one. Open this page over <span class="mono">http(s)://localhost</span> in a browser with camera support (note: <span class="mono">getUserMedia</span> is unavailable on insecure origins).</p>
    </div>`;
  return false;
}

// ---------- Stage 1: lookup ----------
function renderLookup() {
  root.innerHTML = `
    <div class="card">
      <span class="eyebrow-tag">Stage 1</span>
      <h2>Find your electoral record</h2>
      <p class="hint">This mirrors the electoral-roll search already offered by the ECI's Voters' Services Portal / Voter Helpline. In this prototype it queries a small mock roll.</p>
      <hr class="divider" />
      <div class="field">
        <label>Lookup method</label>
        <select id="lookupMethod">
          <option value="epic">EPIC number</option>
          <option value="details">Name / relative's name</option>
          <option value="mobile">Registered mobile number</option>
        </select>
      </div>
      <div id="lookupFields"></div>
      <div class="actions">
        <button class="btn-primary" id="lookupBtn">Search electoral roll</button>
      </div>
      <div id="lookupResult"></div>
      <p class="small" style="margin-top:1rem;">Try a sample EPIC like <span class="mono">QRR5593737</span>, or search by name (e.g. "Anil").</p>
    </div>`;

  function renderFields() {
    const method = document.getElementById("lookupMethod").value;
    const box = document.getElementById("lookupFields");
    if (method === "epic") {
      box.innerHTML = `<div class="field"><label>EPIC number</label><input id="f_epic" placeholder="e.g. QRR5593737" /></div>`;
    } else if (method === "mobile") {
      box.innerHTML = `<div class="field"><label>Registered mobile number</label><input id="f_mobile" placeholder="e.g. 9800000001" /></div>`;
    } else {
      box.innerHTML = `
        <div class="field"><label>Full name</label><input id="f_name" placeholder="As on the roll" /></div>
        <div class="field"><label>Relative's name (optional)</label><input id="f_relative" placeholder="Father / husband / mother" /></div>
        <div class="field"><label>Date of birth (optional)</label><input id="f_dob" type="date" /></div>`;
    }
  }
  document.getElementById("lookupMethod").addEventListener("change", renderFields);
  renderFields();

  document.getElementById("lookupBtn").addEventListener("click", async () => {
    const method = document.getElementById("lookupMethod").value;
    const payload = { ref: state.ref, method };
    if (method === "epic") payload.epic = document.getElementById("f_epic").value;
    if (method === "mobile") payload.mobile = document.getElementById("f_mobile").value;
    if (method === "details") {
      payload.details = {
        name: document.getElementById("f_name").value,
        relative: document.getElementById("f_relative").value,
        dob: document.getElementById("f_dob").value,
      };
    }
    const { matches } = await api("/api/verify/lookup", payload);
    const box = document.getElementById("lookupResult");
    if (!matches || matches.length === 0) {
      box.innerHTML = `
        <div class="demo-controls" style="border-color:#B0402A; background:#FBE3DE;">
          <strong>No matching record found.</strong>
          <p class="hint">Under the proposed design this does not mark you ineligible — it raises a verification exception routed to the Booth Level Officer for manual assistance.</p>
          <button class="btn-secondary" id="toBloBtn" style="margin-top:.6rem;">Continue to BLO review</button>
        </div>`;
      document.getElementById("toBloBtn").addEventListener("click", async () => {
        await finalizeOnce();
        goTo(5);
      });
      return;
    }
    box.innerHTML = `<hr class="divider" />` + matches.map((r) => `
      <table class="record-table">
        <tr><td>Name</td><td>${r.name}</td></tr>
        <tr><td>Relative's name</td><td>${r.relative}</td></tr>
        <tr><td>EPIC</td><td class="mono">${r.epic}</td></tr>
        <tr><td>Constituency / Part</td><td>${r.constituency}</td></tr>
      </table>
      <div class="actions">
        <button class="btn-primary" data-epic="${r.epic}">This is my record</button>
      </div>`).join("<hr class='divider'/>");
    box.querySelectorAll("button[data-epic]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const { record } = await api("/api/verify/confirm", { ref: state.ref, epic: btn.dataset.epic });
        state.electorRecord = record;
        goTo(1);
      });
    });
  });
}

// ---------- Stage 2: credential ----------
function renderCredential() {
  root.innerHTML = `
    <div class="card">
      <span class="eyebrow-tag">Stage 2</span>
      <h2>Present a supporting credential</h2>
      <p class="hint">Real deployments would prefer an issuer-backed, digitally verifiable source — UIDAI's Aadhaar Secure QR or a DigiLocker-issued document — over an uploaded photo. This prototype represents that call with a mock/sandbox response.</p>
      <hr class="divider" />
      <div class="field">
        <label>Credential type</label>
        <select id="credType">
          <option value="aadhaar_qr">Aadhaar Secure QR</option>
          <option value="digilocker">DigiLocker-issued document</option>
          <option value="pan">PAN</option>
          <option value="dl">Driving licence</option>
        </select>
      </div>
      <div class="demo-controls">
        <span class="eyebrow-tag">Evaluation control (prototype only)</span>
        <div class="field" style="margin-bottom:0;">
          <label>Simulate scenario</label>
          <select id="demoScenario">
            <option value="match">Everything consistent</option>
            <option value="minor_mismatch">Minor discrepancy (e.g. spelling)</option>
            <option value="significant_mismatch">Significant discrepancy (DOB / gender)</option>
            <option value="face_fail">Face matching fails (placeholder stage)</option>
          </select>
        </div>
        <p class="hint">Lets an evaluator exercise the discrepancy and BLO-routing branches deterministically. Note that face <em>detection</em> and <em>liveness</em> are no longer simulated: they are measured on-device, so a failure there is produced by genuinely not complying (cover the lens, don't blink, don't turn).</p>
      </div>
      <div class="actions">
        <button class="btn-primary" id="scanBtn">Simulate credential scan</button>
      </div>
      <div id="credResult"></div>
    </div>`;

  document.getElementById("scanBtn").addEventListener("click", async () => {
    const credentialType = document.getElementById("credType").value;
    const demoScenario = document.getElementById("demoScenario").value;
    state.demoScenario = demoScenario;
    const { record } = await api("/api/verify/credential", { ref: state.ref, credentialType, demoScenario });
    document.getElementById("credResult").innerHTML = `
      <hr class="divider" />
      <table class="record-table">
        <tr><td>Name on credential</td><td>${record.name}</td></tr>
        <tr><td>Date of birth</td><td>${record.dob}</td></tr>
        <tr><td>Gender</td><td>${record.gender}</td></tr>
      </table>
      <div class="actions"><button class="btn-primary" id="contCompare">Continue to comparison</button></div>`;
    document.getElementById("contCompare").addEventListener("click", () => goTo(2));
  });
}

// ---------- Stage 3: compare ----------
async function renderCompare() {
  const result = await api("/api/verify/compare", { ref: state.ref });
  const labelMap = { consistent: "Consistent", minor_discrepancy: "Minor discrepancy", significant_discrepancy: "Significant discrepancy" };
  const mismatchFields = new Set(result.mismatches.map((m) => m.field));

  function row(label, key) {
    const isMismatch = mismatchFields.has(key);
    return `<tr><td>${label}</td><td class="${isMismatch ? "mismatch" : "match"}">${isMismatch ? "Discrepancy flagged" : "Matches"}</td></tr>`;
  }

  root.innerHTML = `
    <div class="card">
      <span class="eyebrow-tag">Stage 3</span>
      <h2>Information comparison</h2>
      <p class="hint">The electoral record and the supporting credential are compared field by field. A mismatch never auto-rejects an elector — it sets the classification below.</p>
      <hr class="divider" />
      <div class="badge ${result.classification}">${labelMap[result.classification]}</div>
      <table class="record-table" style="margin-top:1rem;">
        ${row("Name", "name")}
        ${row("Date of birth", "date of birth")}
        ${row("Gender", "gender")}
      </table>
      <div class="actions">
        ${result.classification === "significant_discrepancy"
          ? `<button class="btn-danger-outline" id="toBloBtn">Route to BLO / manual review</button>`
          : `<button class="btn-primary" id="contFace">Continue to face verification</button>`}
      </div>
    </div>`;

  const cont = document.getElementById("contFace");
  if (cont) cont.addEventListener("click", () => goTo(3));
  const blo = document.getElementById("toBloBtn");
  if (blo) blo.addEventListener("click", async () => {
    await finalizeOnce();
    goTo(5);
  });
}

// ---------- Stage 4/5: face ----------
function renderFace() {
  root.innerHTML = `
    <div class="card">
      <span class="eyebrow-tag">Stages 4 &amp; 5</span>
      <h2>Face detection</h2>
      <p class="hint">A real detector (face-api TinyFaceDetector + 68-point landmarks) runs <strong>on this device</strong>, served from <span class="mono">/vendor/face-api</span>. No camera frame is uploaded — only the measurements shown below are sent. Detection is distinct from matching, which is out of scope here.</p>
      <hr class="divider" />
      <div class="model-status" id="modelStatus">Loading detection model…</div>
      <div class="webcam-box" id="webcamBox">Camera preview will appear here</div>
      <div class="live-readout" id="liveReadout">Live measurement will appear once the camera is on.</div>
      <div class="actions">
        <button class="btn-secondary" id="camBtn">Enable camera</button>
        <button class="btn-primary" id="captureBtn" disabled>Capture &amp; check face</button>
      </div>
      <div id="faceResult"></div>
    </div>`;

  if (!requireCameraSupport(document.getElementById("webcamBox"))) return;

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;

  const statusEl = document.getElementById("modelStatus");
  const readoutEl = document.getElementById("liveReadout");
  const captureBtn = document.getElementById("captureBtn");
  let lastMetrics = null;

  FaceEngine.loadModels()
    .then(() => { statusEl.textContent = "Detection model ready (" + FaceEngine.constants.DETECTOR_SCORE_THRESHOLD + " confidence floor)."; statusEl.classList.add("ok"); })
    .catch((e) => { statusEl.textContent = "Could not load the detection model: " + e.message; statusEl.classList.add("bad"); });

  document.getElementById("camBtn").addEventListener("click", async () => {
    const box = document.getElementById("webcamBox");
    box.innerHTML = "";
    box.appendChild(video);
    try {
      await startCamera(video);
      captureBtn.disabled = false;
      // Live readout: makes it visible that detection is genuinely running, and
      // that covering the lens really does stop it detecting a face.
      runAnalysisLoop(video, (m) => {
        lastMetrics = m;
        if (!m || !m.detected) {
          readoutEl.innerHTML = `<span class="bad">No face detected</span> — fill the frame with your face and hold still.`;
          return;
        }
        readoutEl.innerHTML =
          `<span class="ok">Face detected</span> · confidence <span class="mono">${m.score}</span>` +
          ` · box <span class="mono">${m.box.width}×${m.box.height}</span>` +
          ` · landmarks <span class="mono">${m.landmarksCount}</span>` +
          ` · EAR <span class="mono">${m.ear}</span>` +
          ` · yaw <span class="mono">${m.yaw}</span>`;
      }, 400);
    } catch (e) {
      box.textContent = "Camera unavailable: " + e.message;
      readoutEl.textContent = "Detection needs a working camera.";
    }
  });

  captureBtn.addEventListener("click", async () => {
    captureBtn.disabled = true;
    const detection = lastMetrics || { detected: false };
    const record = await api("/api/verify/face/detect", { ref: state.ref, detection });

    const detectBadge = record.accepted
      ? `<div class="badge consistent">Face detected</div>`
      : `<div class="badge significant_discrepancy">Detection rejected</div>`;

    const proceed = record.accepted;
    const verify = proceed
      ? await api("/api/verify/face/verify", { ref: state.ref, demoScenario: state.demoScenario })
      : null;

    document.getElementById("faceResult").innerHTML = `
      <hr class="divider" />
      <table class="record-table">
        <tr><td>Face present</td><td class="mono">${record.detected ? "yes" : "no"}</td></tr>
        <tr><td>Detector confidence</td><td class="mono">${record.detected ? record.score : "—"}</td></tr>
        <tr><td>Bounding box</td><td class="mono">${record.box ? record.box.width + "×" + record.box.height + " at " + record.box.x + "," + record.box.y : "—"}</td></tr>
        <tr><td>Landmarks resolved</td><td class="mono">${record.landmarksCount}</td></tr>
      </table>
      ${detectBadge}
      ${record.problems && record.problems.length ? `<ul class="match-list">${record.problems.map((p) => `<li>• ${p}</li>`).join("")}</ul>` : ""}
      ${verify ? `
        <hr class="divider" />
        <div class="demo-controls">
          <span class="eyebrow-tag">Stage 5 · not implemented</span>
          <p class="hint">Face <strong>matching</strong> against a reference photograph is out of scope for this prototype — the mock roll holds no reference images — so the figure below is a <strong>placeholder</strong>, not a measurement. It exists only so Stage 7's routing can be demonstrated.</p>
          <p>Placeholder value: <strong class="mono">${(verify.confidence * 100).toFixed(1)}%</strong> (threshold ${(verify.threshold * 100).toFixed(0)}%)</p>
        </div>
        <div class="badge ${verify.pass ? "consistent" : "significant_discrepancy"}">${verify.pass ? "Placeholder: would pass" : "Placeholder: would fail"}</div>
      ` : ""}
      <div class="actions">
        ${proceed
          ? `<button class="btn-primary" id="contLiveness">Continue to liveness check</button>`
          : `<button class="btn-primary" id="retryBtn">Try again</button>`}
      </div>`;

    const cont = document.getElementById("contLiveness");
    if (cont) cont.addEventListener("click", () => goTo(4));
    const retry = document.getElementById("retryBtn");
    if (retry) retry.addEventListener("click", () => { stopCamera(); renderFace(); });
  });
}

// ---------- Stage 6: liveness ----------
async function renderLiveness() {
  const challenge = await api("/api/verify/liveness/challenge", { ref: state.ref });
  const sequence = challenge.sequence;
  const timeoutMs = challenge.timeoutMs || 30000;

  root.innerHTML = `
    <div class="card">
      <span class="eyebrow-tag">Stage 6</span>
      <h2>Liveness check</h2>
      <p class="hint">A randomised challenge guards against a photo or screen being presented instead of a live person. These actions are <strong>measured from your facial landmarks on-device</strong> — the page watches for the real blinks and head rotation, so it advances on its own once you genuinely perform them. There is no "I've done it" button to press.</p>
      <hr class="divider" />
      <div class="challenge-list" id="challengeList"></div>
      <div class="webcam-box" id="livenessBox">Camera preview will appear here</div>
      <div class="live-readout" id="livenessReadout">Starting camera…</div>
      <div class="progress-track"><div class="progress-fill" id="progressFill"></div></div>
      <div id="livenessResult"></div>
    </div>`;

  if (!requireCameraSupport(document.getElementById("livenessBox"))) return;

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;

  const tracker = new FaceEngine.LivenessTracker(sequence, { timeoutMs });
  const listEl = document.getElementById("challengeList");
  const readoutEl = document.getElementById("livenessReadout");
  const fillEl = document.getElementById("progressFill");

  function paint() {
    const p = tracker.progress();
    listEl.innerHTML = p.challenges.map((c) =>
      `<span class="challenge-chip ${c.satisfied ? "done" : ""}">${c.satisfied ? "✓" : "○"} ${c.challenge}<span class="chip-detail">${c.detail}</span></span>`
    ).join("");
    const done = p.challenges.filter((c) => c.satisfied).length;
    fillEl.style.width = Math.round((done / p.challenges.length) * 100) + "%";
  }

  let submitted = false;

  async function submit(evidence) {
    if (submitted) return;
    submitted = true;
    stopLoop();
    readoutEl.textContent = "Checking the measured evidence…";

    const verdict = await api("/api/verify/liveness/verify", { ref: state.ref, evidence });

    document.getElementById("livenessResult").innerHTML = `
      <hr class="divider" />
      <table class="record-table">
        <tr><td>Frames analysed</td><td class="mono">${verdict.frames}</td></tr>
        <tr><td>Frames with a face</td><td class="mono">${verdict.framesWithFace} (${Math.round((verdict.facePresentRatio || 0) * 100)}%)</td></tr>
        <tr><td>Time taken</td><td class="mono">${(verdict.elapsedMs / 1000).toFixed(1)}s</td></tr>
      </table>
      <div class="badge ${verdict.pass ? "consistent" : "significant_discrepancy"}">${verdict.pass ? "Liveness confirmed" : "Liveness check not satisfied"}</div>
      ${verdict.problems && verdict.problems.length
        ? `<ul class="match-list">${verdict.problems.map((p) => `<li>• ${p}</li>`).join("")}</ul>`
        : ""}
      <div class="actions">
        ${verdict.pass
          ? `<button class="btn-primary" id="finishBtn">See final result</button>`
          : `<button class="btn-primary" id="retryLiveBtn">Try the check again</button>`}
      </div>`;

    const finish = document.getElementById("finishBtn");
    if (finish) finish.addEventListener("click", async () => { await finalizeOnce(); goTo(5); });
    const retry = document.getElementById("retryLiveBtn");
    if (retry) retry.addEventListener("click", () => { stopCamera(); renderLiveness(); });
  }

  let stopLoop = () => {};

  const box = document.getElementById("livenessBox");
  box.innerHTML = "";
  box.appendChild(video);

  try {
    await startCamera(video);
  } catch (e) {
    readoutEl.textContent = "Camera unavailable: " + e.message;
    return;
  }

  paint();

  stopLoop = runAnalysisLoop(video, (m) => {
    const p = tracker.feed(m);
    paint();
    if (m && m.detected) {
      readoutEl.innerHTML = `<span class="ok">Face detected</span> · EAR <span class="mono">${m.ear}</span> · yaw <span class="mono">${m.yaw}</span>`;
    } else {
      readoutEl.innerHTML = `<span class="bad">No face detected</span> — liveness needs a clear view of your face.`;
    }
    if (p.done) submit(tracker.evidence());
  }, 300);
}

// ---------- Stage 7: result ----------
async function renderResult() {
  // finalizeOnce() is idempotent, so reaching the result panel from any earlier
  // exit point (no match, significant discrepancy, failed face/liveness) shows
  // the same reference ID and duration that were recorded.
  const res = await finalizeOnce();
  const ok = res.status === "verified";
  root.innerHTML = `
    <div class="card">
      <div class="result-hero ${ok ? "ok" : "review"}">
        <div class="stamp-large">
          <svg viewBox="0 0 24 24" fill="none">${ok
            ? `<path d="M5 12.5L10 17L19 7" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`
            : `<path d="M12 8v5M12 16.5h.01" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/>`}</svg>
        </div>
        <h2>${ok ? "Verification successful" : "Referred for BLO / manual review"}</h2>
        <p class="ref-id">${res.referenceId || ""}</p>
      </div>
      <hr class="divider" />
      ${res.reasons && res.reasons.length ? `
        <p><strong>Reason for referral:</strong></p>
        <ul class="match-list">${res.reasons.map((r) => `<li>• ${r}</li>`).join("")}</ul>
      ` : `<p>Your electoral record, supporting credential, face verification and liveness check were all consistent. Please still carry your original identity document to the polling station.</p>`}
      <p class="small">Total elapsed time: <span class="mono">${res.durationMs ? (res.durationMs / 1000).toFixed(1) + "s" : "—"}</span> · logged to the research dashboard as a proposed-workflow sample.</p>
      <div class="actions">
        <button class="btn-secondary" onclick="location.reload()">Start a new verification</button>
        <a href="/blo.html"><button class="btn-primary" type="button">View research dashboard</button></a>
      </div>
    </div>`;
}

// ---------- sign out ----------
// The topbar "Sign out" link clears the session cookie and returns to login.
document.getElementById("logoutLink") && document.getElementById("logoutLink").addEventListener("click", async function (e) {
  e.preventDefault();
  try { await fetch("/api/auth/logout", { method: "POST" }); } catch (_) { /* ignore */ }
  window.location.href = "/login.html";
});

// ---------- boot ----------
(async function boot() {
  const { ref, startedAt } = await api("/api/verify/start", {});
  state.ref = ref;
  state.startedAt = startedAt;
  renderStepper();
  goTo(0);
})();
