# Pre-Election Verification — Prototype

A working, full-stack prototype of the pre-election online verification platform:
it shifts electoral-record and identity verification from the polling-day queue
into a pre-election online flow, while keeping every uncertain case routed to a
human (Booth Level Officer) rather than auto-deciding eligibility.

## Architecture

**Stack:** Node.js 20 + Express 5, sessions stored in **Redis** via
`connect-redis`. No build step. Runtime dependencies: `express`,
`express-session`, `connect-redis`, `redis`. Face-api and its models are
**vendored** into `public/vendor/face-api/` so the app runs fully offline.

```
Browser (public/)                  role portals + on-device face engine
   │  fetch(JSON) + cookie session vv.sid
   ▼
routes/   auth · voter · blo · eci    HTTP translation only (guards in server.js)
   │
   ▼
services/  auth · registration · verification · audit   all business rules + state machines
   │
   ▼
db/repository.js    the ONLY module that touches Redis keys
   ▼
Redis  (docker: voter-verify-redis, namespace vv:*)

ports/electoralRollPort.js   the single boundary to the "ECI roll service" (dummy/sandbox)
middleware/guards.js          requireAuth / requireRole (API: 401/403 JSON)
                              requirePageAuth (pages: 302 redirect to /login.html)
config.js                     every tunable, env-overridable
```

### Three portals

| Role | Portal | Demo account |
|---|---|---|
| Elector | `http://localhost:3000/` | `voter1` / `voter-pass-1` |
| BLO (Booth Level Officer) | `/blo.html` | `blo1` / `blo-pass-1` |
| ECI (Electoral Commission) | `/eci.html` | `eci1` / `eci-pass-1` |

Self-signup (`POST /api/auth/register`) creates **voter** accounts only — staff
accounts are provisioned on first boot.

### Stages (elector flow →)

| Stage | Where |
|---|---|
| 1. Electoral-record lookup | `/` Stage 1 panel, `POST /api/verify/lookup` / `confirm` |
| 2. Supporting credential | `/` Stage 2 panel, `POST /api/verify/credential` |
| 3. Information comparison | `/` Stage 3 panel, `POST /api/verify/compare` |
| 4. Face detection (real, on-device) | `/` Stage 4 panel, `POST /api/verify/face/detect` |
| 5. Face matching (NOT implemented — placeholder) | `POST /api/verify/face/verify` → `implemented:false` |
| 6. Liveness challenge (real) | `/` Stage 6 panel, `POST /api/verify/liveness/challenge` / `/verify` |
| 7. Final classification | `/` result panel, `POST /api/verify/finalize` |
| 8. Performance evaluation | `/blo.html` metrics, `GET /api/blo/metrics` |

**Design rule:** no automated check ever auto-rejects an elector — every failure
path routes to a BLO manual review queue.

## Running it

```bash
# 1. Redis (Docker)
docker start voter-verify-redis
#   first time: docker run -d --name voter-verify-redis -p 6379:6379 redis:7

# 2. Install + start
cd voter-verify
npm install
node server.js            # or: npm start

# 3. Tests (against Redis)
node --test tests/
```

Then open:
- **Elector flow:** http://localhost:3000/
- **BLO portal:** https://localhost:3000/blo.html
- **ECI portal:** https://localhost:3000/eci.html
- **Sign in:** https://localhost:3000/login.html

### Environment overrides

`PORT`, `REDIS_URL`, `KEY_PREFIX`, `SESSION_SECRET`, `SESSION_TTL_MS`,
`ROLL_PORT_LATENCY_MS`, `ROLL_PORT_FAILURE_RATE`.

## What is real vs. simulated

- **Electoral roll** — a small mock dataset (`ports/electoralRollPort.js`,
  Redis-backed). Replace with a real ECI service call in production.
- **Aadhaar / DigiLocker / PAN / DL credential** — simulated (`buildMockCredential`
  in `services/verification.js`). Never talks to UIDAI.
- **Face detection (Stage 4) + liveness (Stage 6)** — **real**, on-device via
  vendored face-api. Camera frames never leave the browser; only a bounding
  box, confidence score, EAR and yaw value are sent to the server.
- **Face matching (Stage 5)** — deliberately **not implemented** (no reference
  images on the roll). Returns a flagged `implemented: false` placeholder so it
  can never be mistaken for a real match.
- **Client-asserted liveness evidence** — server coherence-checks it but cannot
  attest it (documented limitation; production needs server-side inference or
  attestation).

## Extending toward a real deployment

Everything a real integration touches is isolated behind a small surface:

- `ports/electoralRollPort.js` → replace with an HTTP client to the authorised
  ECI service (Voters' Services Portal / ERONET).
- `buildMockCredential()` in `services/verification.js` → replace with real
  Aadhaar Secure QR validation / DigiLocker consent-based fetch.
- `POST /api/verify/face/verify` → still needs a genuine matching model + per-
  elector reference photographs.
- `db/repository.js` → replace Redis with Postgres + proper auth, access control,
  encryption at rest, and retention limits before handling real elector data.
