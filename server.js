// Express application: cookie sessions stored in Redis, a role-guarded JSON
// API (auth / elector / BLO / ECI routers) and static serving of the three
// portal pages. Everything overridable lives in config.js.
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const session = require("express-session");
const { RedisStore } = require("connect-redis");

const config = require("./config");
const { getClient, ping, closeClient } = require("./db/redis");
const repo = require("./db/repository");
const roll = require("./ports/electoralRollPort");
const auth = require("./services/auth");
const audit = require("./services/audit");
const { requireRole, requirePageAuth } = require("./middleware/guards");

// Accounts available on a fresh install so all three portals can be
// demonstrated immediately. These passwords are development-only.
const DEMO_ACCOUNTS = [
  { username: "eci1", password: "eci-pass-1", role: "eci", displayName: "ECI Control Room" },
  { username: "blo1", password: "blo-pass-1", role: "blo", displayName: "BLO · Booth 14" },
  { username: "voter1", password: "voter-pass-1", role: "voter", displayName: "Demo Elector One" },
  { username: "voter2", password: "voter-pass-2", role: "voter", displayName: "Demo Elector Two" },
];

async function ensureDemoAccounts() {
  for (const spec of DEMO_ACCOUNTS) {
    if (await repo.userExists(spec.username)) continue;
    const created = await auth.createAccount(spec);
    if (!created.ok) {
      throw new Error(`Could not bootstrap account ${spec.username}: ${created.problems.join("; ")}`);
    }
    await audit.record(null, audit.ACTIONS.ACCOUNT_CREATED, {
      username: spec.username,
      role: spec.role,
      seeded: true,
    });
  }
}

async function buildApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "2mb" }));

  // Sessions live in Redis under the app's key namespace (vv:sess:*) rather
  // than in process memory, so a server restart keeps everyone signed in and
  // resetAll() sweeps them up with every other key. getClient() must be
  // awaited: the store needs the connected client, not a promise of one.
  const redisClient = await getClient();
  app.use(
    session({
      store: new RedisStore({ client: redisClient, prefix: `${config.keyPrefix}sess:` }),
      name: "vv.sid",
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      genid: () => crypto.randomBytes(18).toString("base64url"),
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: config.isProduction,
        maxAge: config.sessionTtlMs,
      },
    })
  );

  app.use("/api/auth", require("./routes/auth"));
  app.use("/api/verify", require("./routes/voter"));
  app.use("/api/blo", requireRole("blo"), require("./routes/blo"));
  app.use("/api/eci", requireRole("eci"), require("./routes/eci"));

  // JSON 404 for anything under /api that no router claimed.
  app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

  // Guarded pages: signed-out visitors are redirected to /login.html, and a
  // visitor with the wrong role is bounced to their own portal.
  const page = (name) => (req, res) => res.sendFile(path.join(config.publicDir, name));
  app.get("/", requirePageAuth(null), page("index.html"));
  app.get("/blo.html", requirePageAuth("blo"), page("blo.html"));
  app.get("/eci.html", requirePageAuth("eci"), page("eci.html"));

  // Everything else (css, js, vendored face model, login.html) is static.
  app.use(express.static(config.publicDir, { index: false }));

  app.use((req, res) => res.status(404).send("Not found"));

  // Express 5 forwards rejected promises here. Body-parse failures get a
  // readable 400; everything else is logged and answered 500.
  app.use((err, req, res, _next) => {
    if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
      return res.status(400).json({ error: "Request body is not valid JSON" });
    }
    console.error(err);
    if (req.path.startsWith("/api")) return res.status(500).json({ error: "Internal server error" });
    res.status(500).send("Server error");
  });

  return app;
}

async function boot() {
  try {
    await ping();
  } catch (e) {
    console.error(`Redis is unreachable at ${config.redisUrl}: ${e.message}`);
    console.error("Start Redis first, e.g.:  docker start voter-verify-redis");
    process.exit(1);
  }

  // First run: populate the dummy roll so Stage 1 lookups have something to
  // find. The roll port simulates the external ECI electoral-roll service.
  if ((await roll.count()) === 0) {
    const created = await roll.seed({ count: 24 });
    await audit.record(null, audit.ACTIONS.ROLL_SEEDED, { count: created.length, source: "boot" });
    console.log(`Seeded the dummy electoral roll with ${created.length} electors.`);
  }

  await ensureDemoAccounts();

  const app = await buildApp();
  app.listen(config.port, () => {
    console.log(`Pre-Election Verification prototype running at http://localhost:${config.port}`);
    console.log(`  Sign-in page:    http://localhost:${config.port}/login.html`);
    console.log(`  Elector portal:  /            (voter1 / voter-pass-1)`);
    console.log(`  BLO portal:      /blo.html    (blo1 / blo-pass-1)`);
    console.log(`  ECI portal:      /eci.html    (eci1 / eci-pass-1)`);
  });

  const shutdown = async () => {
    try {
      await closeClient();
    } catch (_) { /* already closed */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

boot();
