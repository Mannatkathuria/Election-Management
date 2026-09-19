// Central configuration. Everything overridable by environment variable so the
// app can be pointed at a different Redis or run on another port without edits.
const path = require("path");

const config = {
  port: Number(process.env.PORT) || 3000,
  redisUrl: process.env.REDIS_URL || "redis://127.0.0.1:6379",

  // Namespace every key so this app can share a Redis instance safely.
  keyPrefix: process.env.KEY_PREFIX || "vv:",

  sessionSecret:
    process.env.SESSION_SECRET || "dev-only-insecure-secret-change-me",
  sessionTtlMs: Number(process.env.SESSION_TTL_MS) || 1000 * 60 * 60 * 8, // 8h

  // Stage 5 (face matching) is not implemented — see routes/voter.js.
  faceThreshold: 0.75,

  // Detection + liveness are measured on-device by public/js/face-engine.js.
  // The server validates the coherence of the reported evidence against these
  // floors. Keep in step with the constants in face-engine.js.
  detectionScoreMin: 0.5,
  landmarksRequired: 68,
  livenessMinFrames: 20,
  livenessMinFaceRatio: 0.6,
  livenessTimeoutMs: 30000,
  minBlinks: 2,
  yawTurnThreshold: 0.12,

  livenessChallengeBank: [
    "Blink twice",
    "Turn your head to the left",
    "Turn your head to the right",
    "Look directly at the camera",
  ],

  // Dummy electoral-roll port (ports/electoralRollPort.js).
  rollPort: {
    // Simulates the latency of the real ECI service so the UI has to cope with
    // a dependency that is not instant.
    latencyMs: Number(process.env.ROLL_PORT_LATENCY_MS) || 0,
    // Injects failures to exercise error handling: 0 = never, 1 = always.
    failureRate: Number(process.env.ROLL_PORT_FAILURE_RATE) || 0,
  },

  publicDir: path.join(__dirname, "public"),
  isProduction: process.env.NODE_ENV === "production",
};

// In production a default secret is a real vulnerability, so refuse to start.
if (config.isProduction && !process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET must be set when NODE_ENV=production");
}

module.exports = config;