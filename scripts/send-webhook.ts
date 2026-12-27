/** Plays the mock payment provider: npm run webhook -- <order_id> <amount> [base_url] */
import { createHmac, randomUUID } from 'node:crypto';

const [orderId, amount, base = process.env.BASE_URL ?? 'http://localhost:3000'] = process.argv.slice(2);
if (!orderId || !amount) {
  console.error('usage: npm run webhook -- <order_id> <amount> [base_url]');
  process.exit(1);
}
const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: Number(amount) } });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
const res = await fetch(`${base}/api/payments/webhook`, {
  method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` },
});
console.log(res.status, await res.text());
