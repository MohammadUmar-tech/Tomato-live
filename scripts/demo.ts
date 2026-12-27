/** One order from checkout to doorstep, printed step by step. npm run demo (server needs EVAL_ENDPOINTS=true) */
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(label: string, method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const data: any = await res.json();
  if (label) console.log(`${res.status}  ${label}`);
  return data;
}

const here = { lat: 28.6139, lng: 77.209 };
const a = await api('create test actors', 'POST', '/api/eval/actors', undefined, { riders: 1, restaurants: 1, customers: 1, near: here });
const [rider, restaurant, customer] = [a.riders[0], a.restaurants[0], a.customers[0]];
const ping = (lat: number) => api(`rider ping (lat ${lat})`, 'POST', `/api/riders/${rider.id}/location`, rider.token, { lat, lng: here.lng });
await ping(28.625);

const order = await api('place order', 'POST', '/api/orders', customer.token,
  { restaurant_id: restaurant.id, items: [{ name: 'Paneer Roll', qty: 2, price: 120 }], delivery_location: { lat: 28.6, lng: 77.215 } },
  { 'Idempotency-Key': randomUUID() });

const stream = await fetch(`${BASE}/api/orders/${order.id}/track?token=${customer.token}`);
void (async () => {
  let buffer = '';
  for await (const chunk of stream.body!) {
    buffer += Buffer.from(chunk).toString();
    for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
      const m = /event: (\w+)\ndata: (.*)/.exec(buffer.slice(0, end));
      if (!m) continue;
      const d = JSON.parse(m[2]);
      console.log(`      [live] ${m[1].padEnd(8)} status=${d.status} eta=${d.eta_seconds}s${d.lat ? ` rider=${d.lat}` : ''}`);
    }
  }
})();

const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
await api('payment webhook', 'POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${v1}` });
const status = (s: string, token: string) => api(`status -> ${s}`, 'POST', `/api/orders/${order.id}/status`, token, { status: s });
await status('ACCEPTED', restaurant.token);
await status('READY', restaurant.token);

// Undelivered orders from earlier runs are still waiting for a rider, so take only the offer for THIS order.
let offer: any;
for (let i = 0; i < 60 && !offer; i++) {
  await sleep(500);
  const { offers } = await api('', 'GET', `/api/riders/${rider.id}/offers`, rider.token);
  offer = offers.find((o: any) => o.order_id === order.id);
  for (const old of offers.filter((o: any) => o.order_id !== order.id)) {
    await api('decline offer for an older order', 'POST', `/api/riders/${rider.id}/offers/${old.offer_id}/reject`, rider.token);
  }
}
if (!offer) throw new Error('No offer arrived for this order. Run the demo again.');
await api(`rider accepts offer`, 'POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
await ping(28.619);
const help = await api('ask support', 'POST', '/api/support/ask', customer.token, { question: 'Where is my order?' });
console.log(`      "${help.answer}" (source: ${help.source})`);
await status('PICKED_UP', rider.token);
await sleep(1500);
await ping(28.605);
await sleep(500);
await status('DELIVERED', rider.token);
const final = await api('', 'GET', `/api/orders/${order.id}`, customer.token);
console.log(`FINAL: status=${final.status} ${final.status === 'DELIVERED' && final.rider_id === rider.id ? 'PASS' : 'FAIL'}`);
await sleep(500);
process.exit(0);