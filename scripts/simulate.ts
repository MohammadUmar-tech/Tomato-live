/**
 * Load simulator: 100 moving riders and 200 orders (configurable) against a running server.
 *   npm run simulate
 *   BASE_URL=https://your-app.onrender.com ORDERS=300 RIDERS=100 DURATION=120 npm run simulate
 * The server needs EVAL_ENDPOINTS=true.
 */
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const DURATION = Number(process.env.DURATION ?? 120); // seconds over which orders arrive
const TRIP = Number(process.env.TRIP_SECONDS ?? 8);   // simulated time for each leg
const IGNORE = Number(process.env.IGNORE_RATE ?? 0.03); // share of offers riders never answer
const CAPACITY = 2;
const CENTER = { lat: 28.6139, lng: 77.209 };

type P = { lat: number; lng: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const around = (p: P, m: number): P => ({ lat: p.lat + ((Math.random() - 0.5) * 2 * m) / 111320, lng: p.lng + ((Math.random() - 0.5) * 2 * m) / 98000 });
const stats = { created: 0, delivered: 0, lateAccepts: 0, errors: new Map<string, number>() };
const readyAt = new Map<string, number>();
const offerDelays: number[] = [];
const assigned = new Map<string, string>(); // order -> rider
let doubleAssigned = 0;
let maxLoad = 0;

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const data: any = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
const note = (what: string, r: { status: number; data: any }) => {
  const key = `${what} -> ${r.status} ${r.data?.error?.code ?? ''}`;
  stats.errors.set(key, (stats.errors.get(key) ?? 0) + 1);
};

const actors = await api('POST', '/api/eval/actors', undefined, {
  riders: RIDERS, restaurants: 20, customers: 50, near: CENTER, rider_capacity: CAPACITY,
});
if (actors.status !== 200) throw new Error(`eval actors failed (${actors.status}). Is EVAL_ENDPOINTS=true?`);
const { riders, restaurants, customers } = actors.data;
console.log(`${RIDERS} riders, ${ORDERS} orders over ${DURATION}s against ${BASE}`);

let running = true;
const riderTasks = riders.map(async (rider: any) => {
  let position = around(CENTER, 2000);
  let load = 0;
  let lastPing = 0;
  const trips: Promise<void>[] = [];
  const deliver = async (orderId: string) => {
    await sleep(TRIP * 1000 * (0.5 + Math.random()));
    let r = await api('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'PICKED_UP' });
    if (r.status !== 200) note('pickup', r);
    await sleep(TRIP * 1000 * (0.5 + Math.random()));
    r = await api('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'DELIVERED' });
    if (r.status === 200) stats.delivered++; else note('deliver', r);
    load--;
  };
  const ignored = new Set<string>();
  await sleep(Math.random() * 1000);
  while (running) {
    if (Date.now() - lastPing >= 5000) {
      position = around(position, 150);
      lastPing = Date.now();
      const r = await api('POST', `/api/riders/${rider.id}/location`, rider.token, position);
      if (r.status !== 200) note('ping', r);
    }
    const offers = await api('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of offers.data.offers ?? []) {
      if (ignored.has(offer.offer_id)) continue;
      const started = readyAt.get(offer.order_id);
      if (started) { offerDelays.push(Date.now() - started); readyAt.delete(offer.order_id); }
      if (Math.random() < IGNORE) { ignored.add(offer.offer_id); continue; }
      const r = await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
      if (r.status !== 200) { if (r.data?.error?.code === 'OFFER_EXPIRED') stats.lateAccepts++; else note('accept', r); continue; }
      if (assigned.has(offer.order_id) && assigned.get(offer.order_id) !== rider.id) doubleAssigned++;
      assigned.set(offer.order_id, rider.id);
      maxLoad = Math.max(maxLoad, ++load);
      trips.push(deliver(offer.order_id));
    }
    await sleep(700);
  }
  await Promise.all(trips);
});

async function placeOrder(i: number) {
  const customer = customers[i % customers.length];
  const restaurant = restaurants[i % restaurants.length];
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Meal', qty: 1 + (i % 3), price: 149 }], delivery_location: around(CENTER, 2500) };
  const key = randomUUID();
  const created = await api('POST', '/api/orders', customer.token, body, { 'Idempotency-Key': key });
  if (created.status !== 201) return note('create', created);
  const { id, total } = created.data;
  stats.created++;
  const again = await api('POST', '/api/orders', customer.token, body, { 'Idempotency-Key': key });
  if (again.data.id !== id) note('idempotency broken', again);

  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const paid = await api('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${v1}` });
  if (paid.status !== 200) return note('webhook', paid);
  for (const status of ['ACCEPTED', 'READY']) {
    const r = await api('POST', `/api/orders/${id}/status`, restaurant.token, { status });
    if (r.status !== 200) return note(status, r);
  }
  readyAt.set(id, Date.now());
}

const startedAt = Date.now();
const placing: Promise<unknown>[] = [];
for (let i = 0; i < ORDERS; i++) {
  placing.push(placeOrder(i).catch((e) => note('network', { status: 0, data: { error: { code: e.message } } })));
  await sleep((DURATION * 1000) / ORDERS);
}
await Promise.all(placing);

const deadline = Date.now() + 180_000;
const progress = setInterval(() => console.log(`  created ${stats.created}  assigned ${assigned.size}  delivered ${stats.delivered}`), 10_000);
while (stats.delivered < stats.created && Date.now() < deadline) await sleep(1000);
running = false;
clearInterval(progress);
await Promise.all(riderTasks);

offerDelays.sort((a, b) => a - b);
const pct = (p: number) => (offerDelays.length ? `${(offerDelays[Math.floor((offerDelays.length - 1) * p)] / 1000).toFixed(1)}s` : 'n/a');
console.log('\n=== RESULT ===');
console.log(`orders created      ${stats.created}/${ORDERS}`);
console.log(`orders assigned     ${assigned.size}`);
console.log(`orders delivered    ${stats.delivered}`);
console.log(`double assignments  ${doubleAssigned}`);
console.log(`max load per rider  ${maxLoad} (capacity ${CAPACITY})`);
console.log(`READY -> offer seen p50 ${pct(0.5)}  p95 ${pct(0.95)}`);
console.log(`late accepts        ${stats.lateAccepts}`);
console.log(`total time          ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
console.log(`errors              ${stats.errors.size ? JSON.stringify(Object.fromEntries(stats.errors)) : 'none'}`);
process.exit(doubleAssigned || maxLoad > CAPACITY || stats.delivered < ORDERS ? 1 : 0);
