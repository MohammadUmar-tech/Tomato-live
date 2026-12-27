# 🍅 Tomato Live

Order dispatch and live tracking backend for a food delivery app: nearest-rider assignment in under a second, no order ever given to two riders, no rider over capacity, live rider location with ETA.

**Stack:** Node.js 22, TypeScript, Fastify, PostgreSQL 16, Redis. One deployable with clear modules.

| Live URL | API docs |
|---|---|
| `https://tomato-live-q6hu.onrender.com` | `/docs` (OpenAPI / Swagger UI) |

## Contents
1. [Architecture](#1-architecture)
2. [The whole flow](#2-the-whole-flow)
3. [Quick start](#3-quick-start)
4. [Integrations: what goes where](#4-integrations-what-goes-where)
5. [Deploy](#5-deploy-on-render)
6. [API](#6-api)
7. [Design decisions](#7-design-decisions-walkthrough-answers)
8. [Testing and load results](#8-testing-and-load-results)
9. [Requirement checklist](#9-requirement-checklist)
10. [Assumptions and limits](#10-assumptions-and-limits)

## 1. Architecture

```mermaid
flowchart LR
  C[Customer] -->|REST| API
  S[Restaurant] -->|REST| API
  R[Rider] -->|ping every 5s / accept| API
  P[Payment provider] -->|signed webhook| API

  subgraph App[One deployable]
    API[Order API + Auth]
    LOC[Location ingestion]
    W[Dispatch worker]
    RT[Realtime gateway SSE]
    AI[AI support]
  end

  API -->|orders, offers, job queue| PG[(PostgreSQL)]
  W -->|claim jobs, SKIP LOCKED| PG
  LOC -->|GEOADD| RD[(Redis)]
  W -->|GEOSEARCH nearest| RD
  LOC -->|publish| RD
  RD -->|pub/sub| RT
  RT -->|SSE| C
  AI -->|tool calls| PG
  AI -.optional.-> LLM[LLM API]
```

**Who owns what**
- **PostgreSQL is the source of truth:** orders, offers, rider load, the dispatch queue.
- **Redis holds only live, rebuildable data:** rider positions, last-seen times, pub/sub, rate-limit counters.

```
src/
  server.ts  app.ts  config.ts  reconcile.ts
  db/          schema + pool + transaction helper
  lib/         errors, auth, geo, password
  modules/
    auth/      register, login, roles
    orders/    API, state machine, idempotency
    riders/    location ingestion, offers
    dispatch/  queue worker, surge, wake signal
    tracking/  SSE gateway, ETA
    payments/  webhook signature + processing
    support/   AI agent, scoped tools, delay classifier, grounding guard
    ops/       delays, surge, invariants
    eval/      judges' test hook
scripts/       simulate.ts, demo.ts, send-webhook.ts
test/          unit + integration (dispatch races)
```

## 2. The whole flow

```mermaid
sequenceDiagram
  participant Cu as Customer
  participant API
  participant Pay as Payment
  participant Rs as Restaurant
  participant Q as Queue (Postgres)
  participant W as Worker
  participant Rd as Rider

  Cu->>API: POST /api/orders (Idempotency-Key)
  API-->>Cu: PLACED
  Cu->>API: GET /api/orders/:id/track (SSE stays open)
  Pay->>API: POST /api/payments/webhook (HMAC)
  Rs->>API: status ACCEPTED (only if paid)
  Rs->>API: status READY
  API->>Q: insert job in the same transaction
  W->>Q: claim job
  W->>Rd: offer to nearest free rider (30 s)
  alt accepted in time
    Rd->>API: accept
  else timeout or decline
    W->>Q: job due again, offer next rider
  end
  loop every 5 s
    Rd->>API: location
    API-->>Cu: location + new ETA
  end
  Rd->>API: PICKED_UP, then DELIVERED
  API-->>Cu: status DELIVERED, stream closes
```

### Order state machine

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant (payment must be PAID)
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: admin
```

Everything else returns `409 ILLEGAL_TRANSITION`. Admin may perform any legal move. Cancelling a paid order marks it `REFUND_PENDING` and frees the rider's slot.

### Dispatch algorithm
1. `READY` writes a row in `dispatch_jobs` in the same transaction as the status change.
2. A worker claims a due job with `FOR UPDATE ... SKIP LOCKED`.
3. Redis `GEOSEARCH` returns online riders within 5 km, nearest first.
4. Riders with no free slot (carried orders + pending offers) or already tried are dropped.
5. A rider already heading to the same pickup with a nearby drop gets a batching bonus.
6. The rider row is locked, capacity re-checked, the offer inserted with a 30 s expiry, and the job rescheduled to that expiry.
7. Nobody available: retry after 1, 2, 4, then 5 s. A rider coming online or finishing an order triggers an immediate retry.

## 3. Quick start

### Option A: Docker (easiest, works on Windows, macOS, Linux)
Install [Docker Desktop](https://www.docker.com/products/docker-desktop/), then in the project folder:

```bash
docker compose up --build
```
Open http://localhost:3000/docs. Admin login: `admin@tomato.test` / `admin12345`.

### Option B: Run Node yourself
Needs Node 22.9+, PostgreSQL 16 and Redis 6.2+. On Windows, run only the databases in Docker:

```bash
docker compose up -d postgres redis
npm install
cp .env.example .env      # Windows PowerShell: copy .env.example .env
npm run dev
```
Tables are created automatically on startup.

### Check it works
In a second terminal:

```bash
npm run demo        # one order from checkout to delivery, with live events
npm test            # unit + race tests (needs the tomato_test database)
npm run simulate    # 100 moving riders, 200 orders
```
If `npm test` reports that `tomato_test` does not exist (an older Docker volume), run
`docker compose exec postgres createdb -U tomato tomato_test`.

The simulator creates its own actors. Settings are environment variables: `BASE_URL`, `RIDERS`, `ORDERS`, `DURATION` (seconds).
PowerShell: `$env:ORDERS=300; npm run simulate`.

## 4. Integrations: what goes where

All integrations are environment variables. **No code changes are needed.** Locally they go in `.env`; on Render under *Service → Environment*.

| Integration | Required | Variables | Where to get it | Code that uses it |
|---|---|---|---|---|
| PostgreSQL | yes | `DATABASE_URL`, `DATABASE_SSL` | Docker, Render Postgres, Neon, Supabase | `src/db/` |
| Redis | yes | `REDIS_URL` | Docker, Render Key Value | `src/redis.ts` |
| JWT signing | yes | `JWT_SECRET` | any long random string | `src/app.ts` |
| Payment webhook | yes | `WEBHOOK_SECRET` | given by the brief | `src/modules/payments/` |
| LLM | optional | `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | [console.groq.com](https://console.groq.com) | `src/modules/support/agent.ts` |
| Admin account | optional | `ADMIN_EMAIL`, `ADMIN_PASSWORD` | you choose | `src/modules/auth/` |
| Maps / routing | not used | | ETA uses distance and rider speed | `src/modules/tracking/eta.ts` |
| Real payment gateway | not used | | the brief asks for a mock provider | |

**Database setup.** Create an empty database and set `DATABASE_URL=postgres://USER:PASSWORD@HOST:5432/DBNAME`. The schema in `src/db/schema.ts` is applied on boot. For hosted databases that require SSL set `DATABASE_SSL=true`.

**Redis setup.** Set `REDIS_URL=redis://HOST:6379` (or `rediss://` for TLS). Use the `noeviction` memory policy. Avoid plans with a small monthly command quota: every ping uses several commands.

**LLM setup.** Create a key, set `LLM_API_KEY`, restart. Any OpenAI-compatible provider with tool calling works; change `LLM_BASE_URL` and `LLM_MODEL`. Free tiers have low limits and model names change, so check your provider's current list. If the call fails, is rate limited, or the answer is not supported by the data, the rules engine answers instead. The `source` field shows `llm` or `rules`.

### Data model
`users`, `restaurants`, `riders` (capacity, active_orders), `orders`, `offers`, `dispatch_jobs`, `order_events` (timeline), `idempotency_keys`, `payment_events`.

## 5. Deploy on Render

### Step 1: push to a **public** GitHub repo
Create an empty public repo on github.com (after the brief unlocks, as the rules require), then:

```bash
git init
git add .
git commit -m "Tomato Live backend"
git branch -M main
git remote add origin https://github.com/<you>/tomato-live.git
git push -u origin main
```
`.env` is in `.gitignore`; check it is not in the commit.

### Step 2: create the services
1. Sign up at [render.com](https://render.com) with GitHub.
2. **New → Blueprint**, pick the repo. `render.yaml` creates the web service, Postgres and Redis.
3. When asked, enter `ADMIN_EMAIL`, `ADMIN_PASSWORD` (8+ characters) and `LLM_API_KEY` (may be blank).
4. **Apply** and wait for the deploy to finish.

### Step 3: verify
```bash
curl https://tomato-live-q6hu.onrender.com/health      # {"status":"ok"}
BASE_URL=https://tomato-live-q6hu.onrender.com npm run demo
BASE_URL=https://tomato-live-q6hu.onrender.com ORDERS=300 npm run simulate
```
PowerShell: `$env:BASE_URL="https://tomato-live-q6hu.onrender.com"; npm run demo`

### Free plan warnings (read before judging day)
- The free web service sleeps after 15 minutes without traffic, which also pauses the worker. Open `/health` before the test, or have an uptime monitor call it every 10 minutes.
- Free Postgres expires 30 days after creation. Free Key Value is in memory and is wiped on restart (the app rebuilds it).
- Free instances are very small. Run the 300-order simulation against your deployment; if p95 is high or requests time out, move the web service (and database) to a paid plan for the judging period.
- Limits change; check [Render's free plan docs](https://render.com/docs/free).

## 6. API

Send `Authorization: Bearer <token>`. Full schemas at `/docs`.

| Method and path | Role | Purpose |
|---|---|---|
| `POST /api/auth/register`, `/login` | public | get a JWT |
| `GET /api/me`, `/api/restaurants` | any | profile, restaurant list |
| `POST /api/orders` | customer | place order, needs `Idempotency-Key` |
| `GET /api/orders`, `/api/orders/:id` | owner | list, detail with ETA |
| `POST /api/orders/:id/status` | by state | `{"status":"ACCEPTED"}` |
| `GET /api/orders/:id/track` | owner | SSE stream |
| `POST /api/riders/:id/location` | rider | `{"lat":..,"lng":..}` |
| `GET /api/riders/:id/offers` | rider | `{"offers":[{"offer_id","order_id",...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` / `reject` | rider | answer an offer |
| `GET /api/riders/:id`, `/route` | rider | load, stop order for batched trips |
| `POST /api/payments/webhook` | signature | payment result |
| `POST /api/support/ask` | customer | `{"question":"why is it late?","order_id":"optional"}` |
| `GET /api/ops/delays`, `/surge`, `/invariants` | admin | operations |
| `POST /api/eval/actors` | env flag | test actors |

### Create an order
```json
{ "restaurant_id": "<uuid>",
  "items": [{ "name": "Paneer Roll", "qty": 2, "price": 120 }],
  "delivery_location": { "lat": 28.62, "lng": 77.21 } }
```
`total` may be sent instead of `items`. First call returns `201`; a repeat with the same key returns `200` with the same order; the same key with a different body returns `422`.

### Live tracking (SSE)
```js
const es = new EventSource(`${url}/api/orders/${id}/track?token=${jwt}`);
es.addEventListener('snapshot', e => console.log(JSON.parse(e.data)));
es.addEventListener('location', e => console.log(JSON.parse(e.data))); // lat, lng, eta_seconds, eta_at
es.addEventListener('status',   e => {
  const order = JSON.parse(e.data);
  console.log(order.status);
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) es.close();
});
```

### Payment webhook
`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Test with `npm run webhook -- <order_id> <amount>`.

| Case | Response |
|---|---|
| Valid | `200` |
| Forged, malformed, or older than 5 minutes | `401` |
| Exact same signed request again (replay) | `409` |
| Same event id, freshly signed (provider retry) | `200 {"duplicate":true}`, nothing changes |
| Wrong amount / unknown order | `422` / `404` |

### Errors
Every error has one shape:
```json
{ "error": { "code": "OFFER_EXPIRED", "message": "...", "request_id": "req-1" } }
```

## 7. Design decisions (walkthrough answers)

### How is double assignment prevented?
Four layers, so one bug cannot break it:
1. **One job per order**, claimed with `FOR UPDATE SKIP LOCKED`, so two workers never dispatch the same order.
2. **Row locks** in a fixed order (order, then rider) in accept, cancel, delivery and dispatch.
3. **Re-checks inside the transaction:** offer still pending and not expired, order unassigned, and `UPDATE riders ... WHERE active_orders < capacity`.
4. **Database constraints:** a unique index allows one pending and one accepted offer per order; a `CHECK` forbids `active_orders > capacity`.

Pending offers count against capacity, so a rider is never offered more than they can accept.

### What happens when a rider accepts after the timeout?
`409 OFFER_EXPIRED`. Accept compares `expires_at` with the database clock while holding the order lock, so it fails even if the worker has not processed the timeout yet. The offer is marked expired and the job runs immediately for the next rider. If accept and timeout race, the lock makes one go first and the other sees the result.

### How do location writes scale?
A ping never touches PostgreSQL. It is a short Redis round trip: read previous position, then pipeline `GEOADD`, `ZADD`, `HSET`, `SMEMBERS`. JWTs are verified without a database lookup. Assuming 5,000 riders online, that is about 1,000 pings per second, roughly 5,000 to 7,000 Redis operations per second. Next steps as load grows: more API instances (stateless; SSE fans out through pub/sub), separate ingestion instances (`RUN_WORKER=false`), then GEO keys sharded by city zone.

### Why a Postgres-backed queue instead of a separate broker?
The job is committed atomically with `READY`, so an order cannot be ready but never queued. Delayed jobs give the 30 s timeout, a crashed worker rolls back and the job stays, and there is one less system to run. 50,000 orders a day is under 1 per second on average, well within its range.

### Offline riders
A rider silent for 60 s is ignored by every nearest-rider query immediately, and a sweeper removes them from the GEO set every 5 s.

### AI support cannot invent a status
- The model reads data only through tools scoped to the caller, so prompt injection cannot reach another customer's order.
- `status` and `eta_minutes` in the response come from the database, not the model.
- A guard rejects answers that claim an unsupported status or time; the template answer is used instead. It is a pattern check for English answers, so the structured fields are the authoritative part.
- Delay reasons are computed from the order timeline: `PAYMENT_PENDING`, `RESTAURANT_NOT_ACCEPTING`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_ACCEPTING`, `RIDER_SLOW_TO_PICKUP`, `RIDER_SIGNAL_LOST`, `SLOW_DELIVERY`, `RUNNING_LATE`, `ON_TIME`.

### Bonus features
- **Batching:** pickups within 500 m and drops within 2 km favour the rider already going there (`/route` gives the stop order).
- **Surge-aware:** when waiting orders approach free slots, the radius grows from 5 to 8 km and batching is weighted higher (`/api/ops/surge`).
- **Rate limiting:** per user, backed by Redis (orders 600/min, pings 120/min, support 60/min, login 20/min).

## 8. Testing and load results

`npm test` runs 13 tests: parallel idempotent creation, illegal transitions, forged/stale/replayed webhooks, 8 parallel workers with duplicate simultaneous accepts, late accept and reassignment, authorization, offline riders, batching, a full delivery, ETA, delay classification and the grounding guard.

Local run of the simulator (one machine, app and databases together, 100 riders, 300 orders over 120 s):

| Measure | Result |
|---|---|
| Orders delivered | 300 / 300 |
| Double assignments | 0 |
| Max orders per rider | 2 (capacity 2) |
| READY → rider sees offer | p50 0.4 s, p95 0.7 s |
| Errors | none |

These are local figures. A small free cloud instance will be slower.

## 9. Requirement checklist

| Requirement | Where |
|---|---|
| M1 auth, roles, validation, one error format | `modules/auth`, `lib/`, `app.ts` |
| M2 state machine, idempotent creation | `modules/orders` |
| M3 Redis GEO, offline after 60 s | `modules/riders/location.ts` |
| M4 queue-driven dispatch, 30 s offers, safe in parallel | `modules/dispatch`, `modules/riders/offers.ts` |
| M5 live tracking and ETA | `modules/tracking` |
| M6 signed, idempotent payments | `modules/payments` |
| M7 AI support and delay classification | `modules/support` |
| G1 race tests / G2 simulator | `test/` / `scripts/simulate.ts` |
| Bonus | batching, surge, rate limiting |

## 10. Assumptions and limits
- The visible brief does not fix the order request body; the shape above is this project's choice.
- There is no menu service, so item prices come from the client. A real system must price on the server.
- Test restaurants are placed at `near`; test riders appear on the map after their first ping.
- Refunds are flagged (`REFUND_PENDING`), not executed. Location history is not stored.
- ETA is an estimate from straight-line distance × 1.3 and rider speed, plus a preparation time (`PREP_MINUTES`).
- `EVAL_ENDPOINTS=true` lets anyone create test actors. Turn it off outside judging.

### Other settings
`OFFER_TTL_SECONDS` (30), `RIDER_SILENCE_SECONDS` (60), `DISPATCH_RADIUS_METERS` (5000), `SURGE_RADIUS_METERS` (8000), `PREP_MINUTES` (15), `BATCHING_ENABLED`, `RATE_LIMIT_ENABLED`, `WORKER_CONCURRENCY` (6), `DATABASE_POOL` (20), `RUN_WORKER`.

## Test logins

These are demo accounts on the live app. Get a token with `POST /api/auth/login` (see `/docs`).

| Role | Email | Password |
|---|---|---|
| Customer | `customer@tomato.test` | `TomatoDemo123` |
| Restaurant | `restaurant@tomato.test` | `TomatoDemo123` |
| Rider | `rider@tomato.test` | `TomatoDemo123` |

## Feature status

| Feature | Status |
|---|---|
| M1 to M7 | Built |
| Race tests and load simulator | Built |
| Batching, surge, rate limiting | Built |
| Full order flow on the live app (`npm run demo`) | Passed |
| 300-order load test | Passed on a local machine; no result recorded for the live app |
| Refunds | Flagged only, not executed |

## AI usage log

| Task | How AI (Claude) was used |
|---|---|
| Design and code | Generated the backend, tests and scripts from the problem statement |
| Documentation | Wrote README.md and ARCHITECTURE.md |
| Deployment | Gave setup and Render steps, which I carried out |
| Debugging | Traced a failing live demo to the demo script picking an older order's offer, and fixed the script |
| In the product | Optional AI model words the support answers, with a rules fallback |