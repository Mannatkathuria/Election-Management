# voter-verify — Final Report

**Pre-Election Online Verification Platform (academic prototype)**
*Report generated 2026-09-18 · backend verified this session: tests 63/63 passing, server smoke-tested against Redis. Frontend gaps from §16 (portal pages, legacy API contract, stale README) closed 2026-09-18.

This is the wrap-up document for the `voter-verify` prototype. It explains what the
system does, how each workflow runs end-to-end through the code, what is verified
working, and what still needs finishing (Section 16).

---

## 1. Purpose

The prototype moves electoral-record and identity verification out of the
polling-day queue into a **pre-election online flow**, and implements Stages 1–8
of the methodology. Its central commitment: **no automated check ever
auto-rejects an elector** — every uncertain case is routed to a human Booth
Level Officer (BLO) instead.

It also models the real three-level hierarchy of election administration:

- **Elector (voter)** — runs the online verification (Stages 1–7) and can
  submit new registration applications.
- **BLO** — field verification of new applications + human review of every
  verification run the system could not auto-confirm.
- **ECI (Electoral Commission)** — oversight: final approval of registrations
  (which mints the EPIC onto the roll), roll browsing, audit trail, metrics.

## 2. Architecture

Runtime: **Node.js + Express 5**, sessions stored in **Redis** via
`connect-redis`. No build step; only four runtime dependencies
(`express`, `express-session`, `connect-redis`, `redis`). Everything lives in
one Redis namespace (`vv:`) so the app can share an instance safely.

```
Browser (public/)                 role portals + on-device face engine
   │  fetch(JSON) + cookie session vv.sid
   ▼
routes/       auth · voter · blo · eci      HTTP translation only (guards applied in server.js)
   ▼
services/     auth · registration · verification · audit     all business rules + state machines
   ▼
db/repository.js                              the ONLY module that touches Redis keys
   ▼
Redis (docker container: voter-verify-redis)

ports/electoralRollPort.js    the single boundary to the "ECI roll service"
                              (dummy/sandbox: Redis-backed, seeded, latency + failure injection)
middleware/guards.js          requireAuth / requireRole (API: 401/403 JSON)
                              requirePageAuth (pages: 302 redirect to /login.html)
config.js                     every tunable env-overridable (port, REDIS_URL, thresholds…)
```

Layering rules worth preserving:

- Routes contain no business logic — they call one service function and map
  `{ ok, status, error/problems }` onto HTTP status codes (`send()` helper).
- Services never build Redis keys — all access goes through `db/repository.js`.
- Only `ports/electoralRollPort.js` reads/writes roll records. Replacing the
  dummy port with a real ECI service client touches exactly one file.
- Every state change goes through `services/audit.js` (append-only trail).

## 3. Roles and demo accounts

Seeded automatically on first boot (`server.js → ensureDemoAccounts`).
Passwords are development-only.

| Username | Password | Role | Portal |
|---|---|---|---|
| `eci1` | `eci-pass-1` | eci | `/eci.html` |
| `blo1` | `blo-pass-1` | blo | `/blo.html` |
| `voter1` | `voter-pass-1` | voter | `/` |
| `voter2` | `voter-pass-2` | voter | `/` |

Self-signup (`POST /api/auth/register`) creates **voter** accounts only — staff
accounts are provisioned, never self-created, mirroring the real hierarchy.

## 4. Data model (Redis key map)

All values are stored as hash fields JSON-encoded by `toHash()`/`fromHash()`,
so every type round-trips intact (no `'1'` vs `1` bug class).

| Key | Contents |
|---|---|
| `vv:elector:<EPIC>` | one roll record (hash) |
| `vv:epics` | set of all EPICs (roll membership) |
| `vv:elector:mobile:<mobile>` | mobile → EPIC index |
| `vv:user:<username>` | portal account (salt, scrypt hash, role, epic…) |
| `vv:users` | set of usernames |
| `vv:registration:<REG-nnn>` | registration application (hash, incl. `history[]`) |
| `vv:registrations` | zset of ids scored by createdAt (newest-first lists) |
| `vv:verification:<PEV-nnn>` | verification run (hash incl. nested `stages{}`) |
| `vv:verifications` / `vv:verifications:user:<name>` | zsets of run refs (all / per-owner) |
| `vv:blo:queue` | zset, members `registration:<id>` or `verification:<ref>`, scored by enqueue time |
| `vv:blo:reason` | hash: queue member → reason payload |
| `vv:audit` | list, newest first, capped at 2000 entries |
| `vv:baseline` | list of manual stopwatch samples (Stage 8) |
| `vv:seq:<name>` | counters; atomic `INCR` → `REG-1001…`, `PEV-1001…` |
| `vv:sess:*` | express-session store (cookie `vv.sid`, 8 h TTL, regenerated on every login/signup) |

`resetAll()` wipes only `vv:*` keys — never the whole instance (tested).

## 5. Workflow A — Authentication

`services/auth.js` + `routes/auth.js` + `middleware/guards.js`.

1. **Sign-in** `POST /api/auth/login` — `authenticate()` looks the account up
   and compares `scrypt(password, salt, 64)` with `timingSafeEqual`
   (constant-time). If the user does not exist, a **decoy hash comparison** is
   still run so timing cannot enumerate usernames. Disabled accounts get 403.
2. **Session regeneration** — the session id is regenerated on every privilege
   change (login, signup), so a session id fixed before login cannot be reused
   afterwards. Session data lives in Redis (`vv:sess:*`), so a server restart
   keeps everyone signed in.
3. **Guards** — two flavours:
   - API: `requireAuth` → 401 JSON; `requireRole('blo')` etc. → 403 JSON with
     the caller's role. Applied to the whole `/api/blo` and `/api/eci` routers
     in `server.js`; the voter router applies `requireAuth` internally.
   - Pages: `requirePageAuth(role)` redirects signed-out visitors to
     `/login.html?next=<target>` and wrong-role visitors to their own portal
     (`ROLE_HOME`).
4. **Audit** — `auth.login`, `auth.login_failed`, `auth.logout`,
   `auth.account_created` are all recorded.

*Verified live:* `GET /` without a session → `302 /login.html?next=%2F`;
`POST /api/auth/login` (voter1) → 200 with the safe user object (secrets
stripped by `safeUser()`).

## 6. Workflow B — Registration of a new elector (voter → BLO → ECI)

`services/registration.js`. Status machine:

```
pending_blo ──BLO approve──▶ pending_eci ──ECI approve──▶ approved (EPIC minted + published)
     │                          │
     └──BLO reject (note req.)──┴──ECI reject (note req.)──▶ rejected
```

1. **Submit** `POST /api/verify/registrations` — validation: name/relative
   ≥ 3 chars, gender `M|F|O`, ISO date of birth with age 18–120, exactly-10-digit
   mobile, address, constituency, booth. Two duplicate guards:
   - mobile already on the roll → refused with the existing EPIC, telling the
     elector to use **verification** instead;
   - an open application (`pending_blo`/`pending_eci`) for the same mobile →
     refused with its id.
   On success the record is created `pending_blo` with a `history[]` trail and
   enqueued for the BLO (`addBloItem("registration", id, …)`).
2. **BLO field decision** `POST /api/blo/registrations/:id/decision` — guard:
   status must be `pending_blo` (else 409). `approve` → `pending_eci`;
   `reject` requires a note → `rejected`. Decision + actor recorded in
   `bloDecision` and `history`.
3. **ECI final decision** `POST /api/eci/registrations/:id/decision` — guard:
   status must be `pending_eci` (else 409). Reject requires a note. **Approve
   is the moment an elector formally enters the roll**:
   - an EPIC is minted via `port.issueEpic()` (uniqueness-checked against the
     roll) — an unapproved application never consumes an EPIC number;
   - the elector is published onto the roll via `port.publish({...})`;
   - the registration is updated (`approved`, `epic`, `issuedAt`, history);
   - if the application was submitted by an account (`submittedBy`), the EPIC
     is **bound to that account** (`user.epic`) so the elector can immediately
     run verification against their own record;
   - audited with the minted EPIC.

The status guards are what stop an ECI officer approving an application a BLO
never saw, or a BLO re-deciding a decided case — the three-level separation.

## 7. Workflow C — Verification run (Stages 1–7, the elector's online flow)

`services/verification.js` + `routes/voter.js`. Every run is created with a
monotonic reference `PEV-nnn` and is **owned by the account that started it**:
`getOwned()` lets staff (blo/eci) read any run, a voter only their own — and a
foreign ref answers **404, not 403**, so guessing a reference id confirms
nothing. Each completed stage is stored in the run's `stages{}` map with a
timestamp, so any run can be audited or resumed (`GET /api/verify/:ref`).

| Stage | Endpoint(s) | What actually happens |
|---|---|---|
| 1. Electoral-record lookup | `POST /api/verify/start` · `/lookup` · `/confirm` | `start` mints `PEV-nnn`. Lookup by **EPIC**, **mobile**, or **details** (name + optional relative/DOB) goes through the roll port. `confirm` binds the chosen EPIC to the run (`lookup_confirm`). |
| 2. Supporting credential | `POST /api/verify/credential` | Builds a **mock** credential from the confirmed roll record (real system: Aadhaar Secure QR / DigiLocker / PAN / DL). `demoScenario` injects a `minor_mismatch` (name spelling) or `significant_mismatch` (DOB + gender) deterministically so every branch can be demonstrated on demand. |
| 3. Information comparison | `POST /api/verify/compare` | Field-by-field: name → **minor**; date of birth → **significant**; gender → **significant**. Classification: `consistent` / `minor_discrepancy` / `significant_discrepancy`. |
| 4. Face detection (**real**) | `POST /api/verify/face/detect` | Measured on-device by `face-engine.js` (see §11). The server validates coherence: detection score ≥ **0.5** and **68** landmarks present. |
| 5. Face matching (**not implemented**) | `POST /api/verify/face/verify` | Deliberate placeholder — the roll holds no reference photographs, so there is nothing to match against. Returns fixed confidences **0.93** (pass) / **0.41** (`demoScenario:"face_fail"`) against threshold **0.75**, always flagged `implemented: false`. Never a match result. |
| 6. Liveness (**real**) | `POST /api/verify/liveness/challenge` · `/verify` | Challenge: **2 random** items from a bank of 4 ("Blink twice", "Turn your head to the left/right", "Look directly at the camera"), **bound to the run** so evidence cannot be answered against another run or replayed. Verify: server-side coherence — ≥ **20** frames analysed, face present ≥ **60 %** of frames, every issued challenge answered + satisfied + backed by the right evidence type (blink ⇒ `blinks` ≥ **2**; turn ⇒ `|peakYaw|` ≥ **0.12**); 30 s budget. |
| 7. Final classification | `POST /api/verify/finalize` | **Idempotent** — classification and reference id are assigned once. Reasons collected: record not identified; significant discrepancy; face verification failed / not completed; liveness failed / not completed. Zero reasons → `verified`; anything else → `blo_review`, the run is **added to the BLO queue** with its reasons, and `durationMs` (from `startedAt`) is recorded. Audited. |

Failure-path behaviour (the design's core): a minor discrepancy, a failed
face/liveness check or a significant discrepancy never ends the flow — it ends
in a **human review queue**. The elector sees "Referred for BLO / manual
review" with the reasons; the BLO sees the case with the same reasons.

## 8. Workflow D — BLO portal (field work + human review)

`routes/blo.js` (whole router behind `requireRole("blo")`).

- **Unified queue** `GET /api/blo/queue` — one queue, two kinds of work:
  `registration:<id>` (new application needing field verification) and
  `verification:<ref>` (a run the system could not auto-confirm), each with its
  reason payload. Stale members whose record was deleted underneath are
  **pruned on read**, so the queue self-heals.
- **Registration decision** — see §6 step 2.
- **Verification review** `GET /api/blo/verifications` +
  `POST /api/blo/verifications/:ref/decision` — `resolution: "cleared"`
  promotes the run to `verified`; `"rejected"` (note required) closes it.
  Both store a `bloResolution{by, at, resolution, note}`, remove the queue item
  and audit (`verification.blo_cleared` / `verification.blo_rejected`). Guard:
  the run must actually be in `blo_review`.
- **Manual baseline** `POST /api/blo/baseline` — the BLO/researcher times a
  manual verification (stopwatch) and logs it; these are the Stage 8
  **baseline** samples.
- **Metrics** `GET /api/blo/metrics` — see §10.

## 9. Workflow E — ECI portal (commission-level oversight)

`routes/eci.js` (whole router behind `requireRole("eci")`). The ECI sees
everything but decides only the final step.

- `GET /api/eci/overview` — one dashboard payload: registration counts by
  status, roll size, user counts by role, verification outcomes
  (verified / blo_review / rejected).
- `GET /api/eci/registrations?status=` — pipeline browser;
  `POST /api/eci/registrations/:id/decision` — the final approval that mints
  the EPIC (§6 step 3).
- `GET /api/eci/roll?search=&limit=&offset=` — roll browser (search across
  epic / name / relative / mobile / booth, in-process filtering — fine at
  prototype scale, an index in production).
- `POST /api/eci/roll/seed` — tops the dummy roll up with generated electors
  (deterministic mulberry32 RNG, collision-checked against Redis).
- `GET /api/eci/audit?limit=` — the append-only trail: who signed in, who
  approved what, who cleared which run.

## 10. Stage 8 — Performance evaluation

`GET /api/blo/metrics` computes, on demand:

| Metric | Source |
|---|---|
| Baseline mean / median / p95 seconds | manual stopwatch samples (`POST /api/blo/baseline`) |
| Proposed mean / median / p95 seconds | `durationMs` of every finalized run (auto-logged, one sample per run) |
| Counts: total / verified / bloReview / rejected | all finalized runs |
| `manualInterventionsPer100` | runs with a `bloResolution` ÷ finalized × 100 |
| `verificationSuccessRatePct` | `verified` ÷ finalized × 100 |

Statistics helpers (`mean`, `median`, interpolated `percentile`) live in
`routes/blo.js`.

## 11. On-device biometrics (`public/js/face-engine.js`)

- Uses the **vendored @vladmandic/face-api** build (`/vendor/face-api`, served
  locally): TinyFaceDetector for presence + 68-point landmark regressor for
  geometry. No network, no build step.
- **Privacy by construction:** camera frames are never uploaded. Only derived
  measurements leave the device — a bounding box, a confidence score, an
  eye-aspect-ratio (EAR) and a head-yaw estimate.
- Detection: `DETECTOR_INPUT_SIZE 320`, `DETECTOR_SCORE_THRESHOLD 0.5`.
- Blink: EAR with **hysteresis** (`EAR_CLOSED 0.21`, `EAR_OPEN 0.26`) so one
  blink isn't counted several times; `BLINKS_REQUIRED 2`.
- Head turn: normalised yaw, `YAW_TURN_THRESHOLD 0.12`, back-to-facing
  `YAW_FACING_THRESHOLD 0.08`; poses must be **held** (`POSE_HOLD_FRAMES 3`,
  `FACING_HOLD_MS 800`) so jitter can't satisfy a challenge. `YAW_INVERT`
  flips left/right on mirrored cameras. All calibration constants are grouped
  at the top of the file for tuning against real hardware.
- **Trust boundary (documented limitation):** inference runs on the elector's
  own device, so the server can only validate the *coherence* of the reported
  measurements (§7 Stage 6). A production system needs server-side inference
  or attestation so a client cannot assert its own liveness result.

## 12. Audit trail

`services/audit.js` records every meaningful state change with actor + role +
details, newest-first, capped at 2000 entries. Actions are named
`entity.verb` so they can be filtered by prefix:

`auth.login`, `auth.login_failed`, `auth.logout`, `auth.account_created`,
`registration.submitted`, `registration.blo_approved`, `registration.blo_rejected`,
`registration.eci_approved`, `registration.eci_rejected`,
`verification.completed`, `verification.blo_cleared`, `verification.blo_rejected`,
`metrics.baseline_logged`, `roll.seeded`, `system.reset`.

This is what makes the three-level workflow legible — the ECI portal's audit
view is the who-did-what-when record of every decision made by every officer.

## 13. Cross-cutting design principles

1. **No automated auto-reject** — every uncertain case routes to BLO review.
2. **Ownership in the service layer** (`getOwned`) — a voter can never read or
   advance another elector's run; unknown-to-caller → 404, never 403.
3. **Idempotent finalize** — classification assigned once; repeated requests
   return the same result without re-measuring `durationMs`.
4. **EPIC minted only at approval** — unapproved applications never consume an
   EPIC number.
5. **State-machine guards** — every transition asserts the current status
   (409 otherwise), which is what makes the voter→BLO→ECI separation real.
6. **Atomic, gap-free ids** — Redis `INCR` counters (`REG-1001…`, `PEV-1001…`).
7. **One Redis namespace** (`vv:`) — `resetAll()` sweeps only this app's keys.
8. **JSON-in-hash** storage — every value round-trips as its original type.
9. **Frontier isolation** — the roll is reachable only through
   `ports/electoralRollPort.js`; one file to swap for the real ECI service.
10. **Fail-closed config** — `NODE_ENV=production` without `SESSION_SECRET`
    refuses to boot.

## 14. Repository map

```
voter-verify/
├── server.js                  boot: Redis ping, roll seeding (24 if empty), demo accounts,
│                              session store (vv:sess:), router mounting, page guards, 404/500
├── config.js                  all env-overridable settings + biometric thresholds
├── db/
│   ├── redis.js               single shared node-redis connection (getClient/ping/close)
│   └── repository.js          every Redis key + access fn (electors, users, registrations,
│                              verifications, BLO queue, audit, baseline, ids, resetAll)
├── middleware/guards.js       requireAuth / requireRole (API) · requirePageAuth (pages)
├── ports/electoralRollPort.js dummy ECI roll service: find by epic/mobile/details,
│                              issueEpic, publish, remove, search, seed (seeded RNG),
│                              latency + failure injection
├── services/
│   ├── auth.js                roles, scrypt hashing, authenticate (decoy timing), safeUser
│   ├── registration.js        voter→BLO→ECI state machine, validation, EPIC minting
│   ├── verification.js        Stage 1–7 run lifecycle, ownership, classification
│   └── audit.js               ACTIONS catalogue + record()
├── routes/
│   ├── auth.js                login / logout / me / register (voter self-signup)
│   ├── voter.js               Stage 1–7 + registrations + my/ endpoints
│   ├── blo.js                 queue, decisions, verifications, baseline, metrics
│   └── eci.js                 overview, registrations, roll, seed, audit
├── public/
│   ├── index.html             elector portal shell (stepper + stage root)
│   ├── css/style.css
│   └── js/
│       ├── face-engine.js     on-device TinyFaceDetector + 68-landmark liveness engine
│       └── app.js             elector flow UI  ⚠ still targets the legacy API (see §16)
├── tests/                     repository · rollPort · services · workflow (node --test)
├── README.md                  ⚠ describes the older single-page architecture (see §16)
└── report.md                  this report
```

## 15. How to run — and verification status

```bash
# 1. Redis (the container used this session):
docker start voter-verify-redis
#    (first time: docker run -d --name voter-verify-redis -p 6379:6379 redis:7)

# 2. Install + start
cd voter-verify
npm install
node server.js            # or: npm start

# 3. Run the test suite
node --test tests/
```

Environment overrides: `PORT`, `REDIS_URL`, `KEY_PREFIX`, `SESSION_SECRET`,
`SESSION_TTL_MS`, `ROLL_PORT_LATENCY_MS`, `ROLL_PORT_FAILURE_RATE`.

**Validation performed this session (2026-09-18):**

- `node --test tests/` → **63/63 pass** across 16 suites (~0.4 s) against the
  running Redis: repository round-trips & sequencing, roll-port generation &
  collisions, registration/verification service workflows incl. ownership,
  BLO-queue behaviour, audit ordering, namespace-scoped reset.
- Server smoke test (real Redis): boot OK with roll seeding + demo accounts;
  `GET /` unauthenticated → `302 /login.html?next=%2F`;
  `POST /api/auth/login` (voter1) → 200 safe user JSON;
  `GET /api/verify/my/verifications` → 200 `{"verifications":[]}`;
  `POST /api/verify/start` → `201 {"ref":"PEV-1001",...}`.

## 16. Current gaps — what remains to finish (wrap-up checklist)

The backend (routes → services → repository → Redis → port) is **complete and
tested**. The project was mid-migration from a single-page design to the
three-portal, authenticated design when work wrapped up; the backlog below is
exactly what that migration left open:

1. **Missing portal pages** — `public/login.html`, `public/blo.html`,
   `public/eci.html` do not exist, but `server.js` serves/redirects to them
   (`requirePageAuth` → `/login.html?next=…`; `ROLE_HOME` → `/blo.html`,
   `/eci.html`). Until they exist, a browser reaches the guard and then a 404.
   The APIs behind all three portals are fully built (§8, §9).
2. **Frontend on the legacy contract** — `public/js/app.js` + `index.html`
   still call the old single-page endpoints: `/api/session/start`,
   `/api/finalize` (with `sessionId`) and link to `/admin.html`. They must be
   rewritten to the current API: `/api/verify/start` → `ref`, then
   `/api/verify/lookup|confirm|credential|compare|face/detect|face/verify|liveness/challenge|liveness/verify|finalize`,
   plus `/api/auth/*` for sign-in. The stage logic itself (face-engine +
   flow) is reusable.
3. **README.md is stale** — it documents the older architecture (single-page
   flow, `data/store.json`, `/admin.html`, top-level `/api/lookup`). Update it
   to the Redis/three-portal design, or point readers at this report.
4. **Stage 5 face matching intentionally unimplemented** — needs a genuine
   matching model + per-elector reference photographs (returns
   `implemented: false` placeholders — by design, not a bug).
5. **Client-asserted liveness evidence** — server coherence-checks it but
   cannot attest it; production needs server-side inference/attestation (§11).
6. **Mock/sandbox integrations by design** — mock credential, dummy roll port.
   A real deployment additionally needs encryption at rest, retention limits
   and access control (§13 lists the principles these attach to).

## Appendix — Full API reference

All bodies and responses are JSON. Errors: `400` validation, `401` not signed
in, `403` wrong role / disabled, `404` unknown (or hidden) record, `409`
invalid state transition.

| Method + path | Role | Purpose |
|---|---|---|
| `POST /api/auth/login` | any | sign in (regenerates session) |
| `POST /api/auth/logout` | any | sign out |
| `GET  /api/auth/me` | any | current user + role home map |
| `POST /api/auth/register` | public | voter self-signup only |
| `POST /api/verify/start` | signed-in | begin run → `PEV-nnn` |
| `POST /api/verify/lookup` | owner | Stage 1 search (epic / mobile / details) |
| `POST /api/verify/confirm` | owner | Stage 1 confirm record → binds EPIC |
| `POST /api/verify/credential` | owner | Stage 2 mock credential (+ demo scenario) |
| `POST /api/verify/compare` | owner | Stage 3 classification |
| `POST /api/verify/face/detect` | owner | Stage 4 on-device detection evidence |
| `POST /api/verify/face/verify` | owner | Stage 5 placeholder (`implemented:false`) |
| `POST /api/verify/liveness/challenge` | owner | Stage 6 issue 2 bound challenges |
| `POST /api/verify/liveness/verify` | owner | Stage 6 evidence validation |
| `POST /api/verify/finalize` | owner | Stage 7 classify → verified / blo_review |
| `GET  /api/verify/:ref` | owner/staff | current state of a run |
| `POST /api/verify/registrations` | signed-in | submit new-registration application |
| `GET  /api/verify/my/registrations` | voter | own applications |
| `GET  /api/verify/my/verifications` | voter | own runs |
| `GET  /api/blo/queue` | blo | unified queue (registrations + referred runs) |
| `POST /api/blo/registrations/:id/decision` | blo | field approve → ECI / reject |
| `GET  /api/blo/verifications` | blo | finalized runs |
| `POST /api/blo/verifications/:ref/decision` | blo | cleared → verified / rejected |
| `POST /api/blo/baseline` | blo | log manual stopwatch sample |
| `GET  /api/blo/metrics` | blo | Stage 8 comparison |
| `GET  /api/eci/overview` | eci | counts dashboard |
| `GET  /api/eci/registrations` | eci | pipeline browser (filter by status) |
| `POST /api/eci/registrations/:id/decision` | eci | final approve (mints EPIC) / reject |
| `GET  /api/eci/roll` | eci | roll browser (search/paginate) |
| `POST /api/eci/roll/seed` | eci | top up dummy roll |
| `GET  /api/eci/audit` | eci | append-only trail |

Pages: `/` (elector, any signed-in role) · `/blo.html` (blo) · `/eci.html`
(eci) · `/login.html` (public) — all guarded by `requirePageAuth`.

*— end of report —*





