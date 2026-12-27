# Tomato Live: Architecture

## Overview

A food delivery backend that takes an order from checkout to doorstep. It is one TypeScript (Fastify) service with PostgreSQL and Redis. The API and the dispatch worker run in the same process.

```mermaid
flowchart LR
  C[Customer] -->|REST + SSE| API
  R[Restaurant] -->|REST| API
  D[Rider] -->|REST, location pings| API
  P[Mock payment provider] -->|signed webhook| API
  API[Fastify API] --> PG[(PostgreSQL)]
  API --> RD[(Redis)]
  W[Dispatch worker] --> PG
  W --> RD
  RD -->|pub/sub| API
  API -.->|optional| LLM[AI model]
```

## Who stores what

| Store | Holds | Why |
|---|---|---|
| PostgreSQL | Users, orders, offers, dispatch jobs, order events, payment events, idempotency keys | Source of truth, needs transactions |
| Redis | Rider positions and last-seen times, cached order routes, pub/sub, rate limit counters | Fast, frequently changing data |

A location ping is handled in Redis only and does not query PostgreSQL.

## Modules (`src/modules`)

| Module | Job |
|---|---|
| `auth` | Register, log in, JWT, roles |
| `orders` | Create orders and enforce status changes |
| `payments` | Verify and apply payment webhooks |
| `dispatch` | Choose riders, send offers, surge |
| `riders` | Location pings, accept or reject offers, trip route |
| `tracking` | ETA and live updates over Server-Sent Events |
| `support` | Delay classification and the support assistant |
| `ops` | Delay and safety reports for admins |
| `eval` | Test actors, only when `EVAL_ENDPOINTS=true` |

## Order lifecycle

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, with `CANCELLED` possible before pickup. Each transition is limited to certain roles. An order can be accepted by the restaurant only after payment succeeds.

```mermaid
sequenceDiagram
  participant C as Customer
  participant A as API
  participant W as Worker
  participant R as Rider
  C->>A: Place order (Idempotency-Key)
  A->>A: Payment webhook marks it PAID
  Note over A: Restaurant sets ACCEPTED, then READY
  A->>W: Dispatch job (same transaction as READY)
  W->>R: Offer, valid for 30 s
  R->>A: Accept
  A-->>C: Live status and ETA
  R->>A: PICKED_UP, location pings, DELIVERED
```

## Dispatch

1. Marking an order `READY` writes a row to `dispatch_jobs` in the same transaction, so the job cannot be lost.
2. Workers claim due jobs with `FOR UPDATE SKIP LOCKED`, so two workers never take the same order.
3. Redis `GEOSEARCH` finds online riders near the restaurant. Riders with no free capacity are skipped.
4. The nearest rider gets the offer. A rider already carrying a nearby order gets a distance bonus (batching).
5. If the offer is rejected or times out, another rider is tried. With nobody free, the job backs off and retries.

Waiting orders are offered to riders who come online later, so a rider must check the order ID on each offer.

## Correctness guarantees

- **No double assignment:** accepting locks the order row, and unique indexes allow only one pending and one accepted offer per order.
- **Capacity:** a database constraint stops a rider exceeding their limit.
- **Late accepts:** an accept after 30 s returns `409 OFFER_EXPIRED`.
- **Safe retries:** `Idempotency-Key` prevents duplicate orders, and repeating a successful accept returns the same result.
- **Payments:** HMAC signature over the raw body, a 5 minute time window, and stored event IDs against replays and duplicates.

## Tracking and ETA

The customer opens an SSE stream and receives a snapshot, then status and location events through Redis pub/sub. The ETA is an estimate from straight-line distance with a road factor, rider speed and a fixed preparation time. It does not use a map or traffic service.

## Surge

Surge turns on when at least 5 orders are waiting and waiting orders are at least 0.8 per free rider slot. The search radius grows from 5 km to 8 km and the batching bonus increases.

## Support assistant

The delay reason is calculated by fixed rules from the order's history. If an AI key is set, the model reads the order through tools limited to the caller's own orders. Its answer is checked against the data, and a template answer is used if the check or the model fails.

## Limits and next steps

- The free Render instance sleeps when idle, so the first request can be slow.
- One process serves both the API and the worker. To scale, run more API instances and separate workers (`RUN_WORKER=false` on the API).
- The next bottlenecks would be database connections and Redis memory and throughput.

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is"
  users ||--o| restaurants : "is"
  users ||--o{ orders : places
  restaurants ||--o{ orders : receives
  riders |o--o{ orders : delivers
  orders ||--o{ offers : has
  riders ||--o{ offers : receives
  orders ||--o| dispatch_jobs : queues
  orders ||--o{ order_events : logs
```

`payment_events` records processed webhooks and `idempotency_keys` records order requests. The full schema is in `src/db/schema.ts`.

## Trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| Job table in PostgreSQL instead of a message broker | A job commits together with the status change, and there is no extra service | Adds load to the database |
| Server-Sent Events instead of WebSockets | Simple, one-way updates fit order tracking | The client cannot send messages on the same channel |
| Positions only in Redis | Pings stay fast | No location history, and positions are lost if Redis is wiped |
| One offer at a time per order | Simple and fair, no accept race between riders | Slower assignment when riders do not answer |
| Distance-based ETA | No external map service | Ignores roads and traffic |
| Rules decide the delay reason, AI only words the answer | Consistent and checkable | Less flexible answers |