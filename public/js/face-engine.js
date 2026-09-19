/* On-device face analysis for the pre-election verification prototype.
 *
 * Runs entirely in the browser against the vendored @vladmandic/face-api build
 * in /vendor/face-api. Raw camera frames never leave the device; only derived
 * measurements (a bounding box, a confidence score, an eye-aspect-ratio and a
 * head-yaw estimate) are ever sent to the server.
 *
 * Scope note: this file performs face DETECTION (is a face present, and where)
 * and LIVENESS measurement (did the elector actually perform the randomised
 * action). Face *matching* — comparing a live face against a reference
 * photograph — is deliberately out of scope for this prototype, because the
 * mock electoral roll carries no reference images to match against.
 */
(function (global) {
  "use strict";

  var MODEL_URL = "/vendor/face-api/model";

  // ---- tunables -----------------------------------------------------------
  // These are calibration constants, not magic numbers: lighting, camera
  // distance and face shape all shift the observed values, so they are grouped
  // here to be tuned against real hardware.
  var DETECTOR_INPUT_SIZE = 320;
  var DETECTOR_SCORE_THRESHOLD = 0.5;

  // Eye Aspect Ratio: a closed eye collapses the vertical lid distances, so EAR
  // drops sharply. Two thresholds give hysteresis, otherwise a single blink can
  // be counted several times while the eye sits near one boundary.
  var EAR_CLOSED = 0.21;
  var EAR_OPEN = 0.26;
  var BLINKS_REQUIRED = 2;

  // Head yaw is expressed as a normalised asymmetry, roughly -1..1, and is ~0
  // when facing the camera squarely.
  var YAW_TURN_THRESHOLD = 0.12;
  var YAW_FACING_THRESHOLD = 0.08;

  // A pose must be held for consecutive frames / sustained time before it
  // counts, so a momentary jitter can't satisfy a challenge.
  var POSE_HOLD_FRAMES = 3;
  var FACING_HOLD_MS = 800;

  // Flip this if "left"/"right" come out mirrored on a given camera. See the
  // sign convention documented on headYaw() below.
  var YAW_INVERT = false;

  var DEFAULT_TIMEOUT_MS = 30000;

  // iBUG-68 landmark indices.
  var LEFT_EYE = [36, 37, 38, 39, 40, 41];
  var RIGHT_EYE = [42, 43, 44, 45, 46, 47];
  var NOSE_TIP = 30;
  var EYE_OUTER_LEFT = 36;
  var EYE_OUTER_RIGHT = 45;

  function euclid(a, b) {
    return Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y));
  }

  // ---- model loading ------------------------------------------------------
  var loadPromise = null;

  function loadModels() {
    if (loadPromise) return loadPromise;
    if (typeof faceapi === "undefined") {
      return Promise.reject(new Error("face-api library not loaded"));
    }
    loadPromise = Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
    ]).then(function () {
      return true;
    });
    return loadPromise;
  }

  function modelsReady() {
    return !!loadPromise;
  }

  // ---- per-frame analysis -------------------------------------------------
  function eyeAspectRatio(positions, indices) {
    var p1 = positions[indices[0]];
    var p2 = positions[indices[1]];
    var p3 = positions[indices[2]];
    var p4 = positions[indices[3]];
    var p5 = positions[indices[4]];
    var p6 = positions[indices[5]];
    var horizontal = euclid(p1, p4);
    if (horizontal === 0) return 0;
    return (euclid(p2, p6) + euclid(p3, p5)) / (2 * horizontal);
  }

  // Estimates head yaw from landmark asymmetry. When the head turns, the nose
  // tip moves toward one eye corner and away from the other, so the difference
  // of those two distances carries the rotation signal.
  //
  // Sign convention: NEGATIVE means the elector turned to their own left,
  // POSITIVE means their own right. (Turning to your own left swings your nose
  // toward the camera's right, shortening the nose-to-outer-eye distance on
  // that side.) Set YAW_INVERT above if a mirrored preview makes this feel
  // backwards on your hardware.
  function headYaw(positions) {
    var nose = positions[NOSE_TIP];
    var dLeft = euclid(nose, positions[EYE_OUTER_LEFT]);
    var dRight = euclid(nose, positions[EYE_OUTER_RIGHT]);
    var total = dLeft + dRight;
    if (total === 0) return 0;
    return (dRight - dLeft) / total;
  }

  // Runs detection + landmark regression on the current video frame.
  // Resolves to { detected: false } when no face is present, otherwise a
  // measurement record. Detection is genuinely evaluated here rather than
  // assumed, so a covered lens or an empty frame fails the stage.
  function analyze(video) {
    if (!video || video.readyState < 2) return Promise.resolve({ detected: false });
    return faceapi
      .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({
        inputSize: DETECTOR_INPUT_SIZE,
        scoreThreshold: DETECTOR_SCORE_THRESHOLD,
      }))
      .withFaceLandmarks()
      .then(function (result) {
        if (!result) return { detected: false };
        var positions = result.landmarks.positions;
        var box = result.detection.box;
        var ear = (eyeAspectRatio(positions, LEFT_EYE) + eyeAspectRatio(positions, RIGHT_EYE)) / 2;
        var yaw = headYaw(positions);
        if (YAW_INVERT) yaw = -yaw;
        return {
          detected: true,
          score: Math.round(result.detection.score * 1000) / 1000,
          box: {
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          },
          landmarksCount: positions.length,
          ear: Math.round(ear * 1000) / 1000,
          yaw: Math.round(yaw * 1000) / 1000,
        };
      });
  }

  // ---- liveness tracking --------------------------------------------------
  // Consumes a stream of per-frame measurements and decides whether each
  // challenge in the issued sequence was genuinely performed. Nothing here is
  // probabilistic: a challenge is satisfied only when the measured landmark
  // evidence shows the required action actually happened.
  function LivenessTracker(sequence, options) {
    var opts = options || {};
    this.sequence = (sequence || []).slice();
    this.timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.startedAt = Date.now();
    this.frames = 0;
    this.framesWithFace = 0;
    this.states = this.sequence.map(initialState);
  }

  function initialState(challenge) {
    var base = { challenge: challenge, satisfied: false, satisfiedAt: null };
    if (challenge === "Blink twice") {
      base.kind = "blink";
      base.blinks = 0;
      base.eyesClosed = false;
      return base;
    }
    if (challenge === "Look directly at the camera") {
      base.kind = "facing";
      base.facingSince = null;
      return base;
    }
    base.kind = "turn";
    base.direction = challenge.indexOf("left") !== -1 ? "left" : "right";
    base.holdFrames = 0;
    base.peakYaw = 0;
    return base;
  }

  LivenessTracker.prototype.elapsedMs = function () {
    return Date.now() - this.startedAt;
  };

  LivenessTracker.prototype.timedOut = function () {
    return this.elapsedMs() >= this.timeoutMs;
  };

  LivenessTracker.prototype.isDone = function () {
    return this.timedOut() || this.states.every(function (s) { return s.satisfied; });
  };

  LivenessTracker.prototype.feed = function (metrics) {
    if (this.isDone()) return this.progress();
    this.frames += 1;

    if (!metrics || !metrics.detected) {
      // Losing the face discards any partially-held pose, so a challenge can't
      // be satisfied and then abandoned.
      this.states.forEach(function (s) {
        if (s.kind === "turn") s.holdFrames = 0;
        if (s.kind === "facing") s.facingSince = null;
      });
      return this.progress();
    }

    this.framesWithFace += 1;
    var now = Date.now();
    var self = this;
    this.states.forEach(function (s) {
      if (!s.satisfied) self._feedOne(s, metrics, now);
    });
    return this.progress();
  };

  LivenessTracker.prototype._feedOne = function (s, m, now) {
    if (s.kind === "blink") {
      if (!s.eyesClosed && m.ear < EAR_CLOSED) {
        s.eyesClosed = true;
      } else if (s.eyesClosed && m.ear > EAR_OPEN) {
        s.eyesClosed = false;
        s.blinks += 1;
        if (s.blinks >= BLINKS_REQUIRED) {
          s.satisfied = true;
          s.satisfiedAt = now;
        }
      }
      return;
    }

    if (s.kind === "turn") {
      var onSide = s.direction === "left" ? m.yaw <= -YAW_TURN_THRESHOLD : m.yaw >= YAW_TURN_THRESHOLD;
      s.holdFrames = onSide ? s.holdFrames + 1 : 0;
      if (Math.abs(m.yaw) > s.peakYaw) s.peakYaw = Math.abs(m.yaw);
      if (s.holdFrames >= POSE_HOLD_FRAMES) {
        s.satisfied = true;
        s.satisfiedAt = now;
      }
      return;
    }

    // facing
    if (Math.abs(m.yaw) <= YAW_FACING_THRESHOLD) {
      if (s.facingSince === null) s.facingSince = now;
      else if (now - s.facingSince >= FACING_HOLD_MS) {
        s.satisfied = true;
        s.satisfiedAt = now;
      }
    } else {
      s.facingSince = null;
    }
  };

  LivenessTracker.prototype._detail = function (s) {
    if (s.kind === "blink") return s.blinks + " blink(s) detected";
    if (s.kind === "turn") return "peak yaw " + s.peakYaw.toFixed(3);
    return "held facing";
  };

  LivenessTracker.prototype.progress = function () {
    var self = this;
    return {
      done: this.isDone(),
      timedOut: this.timedOut(),
      elapsedMs: this.elapsedMs(),
      frames: this.frames,
      framesWithFace: this.framesWithFace,
      allSatisfied: this.states.every(function (s) { return s.satisfied; }),
      challenges: this.states.map(function (s) {
        return { challenge: s.challenge, satisfied: s.satisfied, detail: self._detail(s) };
      }),
    };
  };

  // The payload handed to the server. Deliberately contains only derived
  // measurements — never frames or images.
  LivenessTracker.prototype.evidence = function () {
    return {
      results: this.states.map(function (s) {
        var r = { challenge: s.challenge, satisfied: s.satisfied };
        if (s.kind === "blink") r.blinks = s.blinks;
        if (s.kind === "turn") r.peakYaw = Number(s.peakYaw.toFixed(3));
        return r;
      }),
      frames: this.frames,
      framesWithFace: this.framesWithFace,
      elapsedMs: this.elapsedMs(),
      timedOut: this.timedOut(),
    };
  };

  var api = {
    loadModels: loadModels,
    modelsReady: modelsReady,
    analyze: analyze,
    LivenessTracker: LivenessTracker,
    constants: {
      DETECTOR_SCORE_THRESHOLD: DETECTOR_SCORE_THRESHOLD,
      EAR_CLOSED: EAR_CLOSED,
      EAR_OPEN: EAR_OPEN,
      BLINKS_REQUIRED: BLINKS_REQUIRED,
      YAW_TURN_THRESHOLD: YAW_TURN_THRESHOLD,
      YAW_FACING_THRESHOLD: YAW_FACING_THRESHOLD,
    },
  };

  global.FaceEngine = api;
})(window);
