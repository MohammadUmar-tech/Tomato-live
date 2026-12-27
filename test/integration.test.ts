/** Needs Postgres and Redis. Uses its own database and Redis index: see TEST_DATABASE_URL. */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
process.env.EVAL_ENDPOINTS = 'true';
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.LLM_API_KEY = '';
process.env.LOG_LEVEL = 'silent';

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { buildApp } = await import('../src/app.js');
const { migrate, pool } = await import('../src/db/pool.js');
const { redis, subscriber } = await import('../src/redis.js');
const { processOneJob } = await import('../src/modules/dispatch/worker.js');
const { sweepOfflineRiders, isOnline } = await import('../src/modules/riders/location.js');
const { sign } = await import('../src/modules/payments/signature.js');

const HERE = { lat: 28.6139, lng: 77.209 };
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => { await migrate(); app = await buildApp(); });
beforeEach(async () => {
  await redis.flushdb();
  await pool.query('TRUNCATE users, orders, offers, dispatch_jobs, order_events, payment_events, idempotency_keys CASCADE');
});
after(async () => { await app.close(); await pool.end(); redis.disconnect(); subscriber.disconnect(); });

async function call(method: 'GET' | 'POST', url: string, token?: string, payload?: any, headers: Record<string, string> = {}) {
  const res = await app.inject({ method, url, payload, headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.statusCode, body: res.json() as any };
}
async function actors(riders: number, capacity = 2, ping = true) {
  const { body } = await call('POST', '/api/eval/actors', undefined, { riders, restaurants: 1, customers: 1, near: HERE, rider_capacity: capacity });
  if (ping) {
    for (const [i, r] of body.riders.entries()) {
      await call('POST', `/api/riders/${r.id}/location`, r.token, { lat: HERE.lat + i * 0.001, lng: HERE.lng });
    }
  }
  return { riders: body.riders, restaurant: body.restaurants[0], customer: body.customers[0] };
}
type World = Awaited<ReturnType<typeof actors>>;
const newOrder = (w: World, key: string = randomUUID(), price = 100) =>
  call('POST', '/api/orders', w.customer.token, { restaurant_id: w.restaurant.id, items: [{ name: 'a', qty: 1, price }] }, { 'idempotency-key': key });
function pay(orderId: string, amount: number, id = `evt_${randomUUID()}`, t = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return call('POST', '/api/payments/webhook', undefined, raw, { 'content-type': 'application/json', 'x-signature': sign('whsec_aiopen_r2_test', t, raw) });
}
const setStatus = (id: string, token: string, status: string) => call('POST', `/api/orders/${id}/status`, token, { status });
async function readyOrder(w: World) {
  const { body } = await newOrder(w);
  await pay(body.id, body.total);
  await setStatus(body.id, w.restaurant.token, 'ACCEPTED');
  await setStatus(body.id, w.restaurant.token, 'READY');
  return body.id as string;
}
const drain = async (parallel = 8) => {
  await Promise.all(Array.from({ length: parallel }, async () => { while (await processOneJob()); }));
};
const offersOf = async (r: any) => (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r: any, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
const count = async (sql: string) => Number((await pool.query(sql)).rows[0].count);

test('idempotency: parallel requests with one key create one order', async () => {
  const w = await actors(0);
  const results = await Promise.all(Array.from({ length: 10 }, () => newOrder(w, 'same-key')));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(await count('SELECT count(*) FROM orders'), 1);
  assert.equal((await newOrder(w, 'same-key', 999)).status, 422);
});

test('state machine: illegal moves, unpaid accept and wrong roles are rejected', async () => {
  const w = await actors(0);
  const { body } = await newOrder(w);
  assert.equal((await setStatus(body.id, w.restaurant.token, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await setStatus(body.id, w.restaurant.token, 'READY')).body.error.code, 'ILLEGAL_TRANSITION');
  await pay(body.id, body.total);
  assert.equal((await setStatus(body.id, w.customer.token, 'ACCEPTED')).status, 403);
  assert.equal((await setStatus(body.id, w.restaurant.token, 'ACCEPTED')).status, 200);
  assert.equal((await setStatus(body.id, w.customer.token, 'CANCELLED')).status, 403);
  const cancelled = await setStatus(body.id, w.restaurant.token, 'CANCELLED');
  assert.equal(cancelled.body.payment_status, 'REFUND_PENDING');
  assert.equal((await setStatus(body.id, w.restaurant.token, 'READY')).status, 409);
});

test('webhook: forged, stale and replayed are rejected; provider retry is a no-op', async () => {
  const w = await actors(0);
  const { body } = await newOrder(w);
  const forged = await call('POST', '/api/payments/webhook', undefined, '{}', { 'content-type': 'application/json', 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` });
  assert.equal(forged.status, 401);
  assert.equal((await pay(body.id, body.total, 'evt_old', Math.floor(Date.now() / 1000) - 600)).status, 401);
  assert.equal((await pay(body.id, body.total + 1)).status, 422);
  const t = Math.floor(Date.now() / 1000) - 5;
  assert.equal((await pay(body.id, body.total, 'evt_1', t)).status, 200);
  assert.equal((await pay(body.id, body.total, 'evt_1', t)).status, 409);
  assert.equal((await pay(body.id, body.total, 'evt_1', t + 2)).body.duplicate, true);
  assert.equal(await count("SELECT count(*) FROM order_events WHERE type='PAID'"), 1);
});

test('dispatch race: 30 orders, 8 parallel workers, 5 riders of capacity 2', async () => {
  const w = await actors(5);
  for (let i = 0; i < 30; i++) await readyOrder(w);
  await drain();
  assert.equal(await count("SELECT count(*) FROM offers WHERE status='PENDING'"), 10, 'exactly the free slots are offered');
  // every rider fires all accepts at once, each twice
  const all = (await Promise.all(w.riders.map(async (r: any) => (await offersOf(r)).map((o: any) => [r, o.offer_id])))).flat();
  await Promise.all([...all, ...all].map(([r, id]: any) => accept(r, id)));
  assert.equal(await count('SELECT count(*) FROM orders WHERE rider_id IS NOT NULL'), 10);
  assert.equal(await count('SELECT count(*) FROM riders WHERE active_orders > capacity'), 0);
  assert.equal(await count('SELECT count(*) FROM riders WHERE active_orders = 2'), 5);
});

test('nearest rider is offered first; a late accept fails and the order moves on', async () => {
  const w = await actors(2);
  const orderId = await readyOrder(w);
  await drain();
  const [first] = await offersOf(w.riders[0]);
  assert.equal(first.order_id, orderId);
  assert.equal((await offersOf(w.riders[1])).length, 0);

  await pool.query("UPDATE offers SET expires_at = now() - interval '1 second'"); // 30 s pass
  const late = await accept(w.riders[0], first.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  await drain();
  const [second] = await offersOf(w.riders[1]);
  assert.equal(second.order_id, orderId);
  assert.equal((await accept(w.riders[1], second.offer_id)).status, 200);
});

test('a rider cannot act for another rider or accept a foreign offer', async () => {
  const w = await actors(2);
  await readyOrder(w);
  await drain();
  const [offer] = await offersOf(w.riders[0]);
  assert.equal((await call('GET', `/api/riders/${w.riders[0].id}/offers`, w.riders[1].token)).status, 403);
  assert.equal((await accept(w.riders[1], offer.offer_id)).status, 404);
});

test('silent riders go offline and are not offered orders', async () => {
  const w = await actors(1);
  const id = w.riders[0].id;
  await redis.zadd('riders:seen', Date.now() - 61_000, id);
  assert.equal(await isOnline(id), false);
  assert.equal(await sweepOfflineRiders(), 1);
  await readyOrder(w);
  await drain();
  assert.equal(await count('SELECT count(*) FROM offers'), 0);
});

test('full delivery: tracking data, ETA, capacity released, grounded support', async () => {
  const w = await actors(1);
  const id = await readyOrder(w);
  await drain();
  const [offer] = await offersOf(w.riders[0]);
  await accept(w.riders[0], offer.offer_id);
  const view = await call('GET', `/api/orders/${id}`, w.customer.token);
  assert.ok(view.body.eta_seconds > 0 && view.body.rider_location.online);
  const ask = () => call('POST', '/api/support/ask', w.customer.token, { question: 'where is my order?' });
  assert.equal((await ask()).body.status, 'READY');
  await setStatus(id, w.riders[0].token, 'PICKED_UP');
  assert.match((await ask()).body.answer, /picked up/);
  await setStatus(id, w.riders[0].token, 'DELIVERED');
  assert.equal(await count('SELECT count(*) FROM riders WHERE active_orders <> 0'), 0);
  assert.equal((await ask()).body.status, 'DELIVERED');
  const stranger = await actors(0);
  assert.equal((await call('GET', `/api/orders/${id}`, stranger.customer.token)).status, 403);
  assert.equal((await call('POST', '/api/support/ask', stranger.customer.token, { question: 'where', order_id: id })).status, 404);
});

test('batching: a second order on the same route goes to the rider already heading there', async () => {
  const w = await actors(2);
  const [a, b] = w.riders;
  const first = await readyOrder(w);
  await drain();
  await accept(a, (await offersOf(a))[0].offer_id);
  // rider a drifts 300 m away, rider b is right at the restaurant
  await call('POST', `/api/riders/${a.id}/location`, a.token, { lat: HERE.lat + 0.0027, lng: HERE.lng });
  await call('POST', `/api/riders/${b.id}/location`, b.token, HERE);
  const second = await readyOrder(w);
  await drain();
  const [offer] = await offersOf(a);
  assert.equal(offer.order_id, second);
  assert.equal(offer.batched, true);
  await accept(a, offer.offer_id);
  const { body } = await call('GET', `/api/riders/${a.id}/route`, a.token);
  assert.deepEqual(body.stops.map((s: any) => s.type), ['pickup', 'pickup', 'drop', 'drop']);
  assert.ok(body.stops.some((s: any) => s.order_id === first));
});
