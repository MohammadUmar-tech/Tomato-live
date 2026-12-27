import type { FastifyInstance } from 'fastify';
import { tx } from '../../db/pool.js';
import { config } from '../../config.js';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js';
import { addEvent, liveView } from '../orders/repo.js';
import { publishStatus } from '../tracking/events.js';
import { verifySignature } from './signature.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function paymentRoutes(app: FastifyInstance) {
  // the HMAC covers the exact bytes sent, so this plugin keeps the body as a raw string
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post('/api/payments/webhook', {
    schema: {
      tags: ['payments'], summary: 'Signed webhook from the mock payment provider',
      description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`',
    },
  }, async (req) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    const header = req.headers['x-signature'];
    const check = verifySignature(typeof header === 'string' ? header : undefined, raw, config.webhookSecret, config.webhookToleranceSec);
    if (!check.ok) throw new AppError(401, 'INVALID_SIGNATURE', check.reason);

    let event: any;
    try { event = JSON.parse(raw); } catch { throw badRequest('Body is not valid JSON'); }
    if (typeof event?.id !== 'string' || typeof event?.type !== 'string') throw badRequest('Event needs "id" and "type"');
    if (event.type !== 'payment.succeeded') return { received: true, ignored: true };
    const { order_id: orderId, amount } = event.data ?? {};
    if (typeof orderId !== 'string' || !UUID.test(orderId) || typeof amount !== 'number') {
      throw badRequest('data.order_id (uuid) and data.amount (number) are required');
    }

    const outcome = await tx(async (db) => {
      // inserting first makes concurrent deliveries of one event queue up behind each other
      const claim = await db.query(
        'INSERT INTO payment_events (event_id, signature, order_id, amount) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [event.id, check.signature, orderId, amount]);
      if (!claim.rowCount) {
        const seen = await db.query('SELECT 1 FROM payment_events WHERE signature=$1', [check.signature]);
        // byte-for-byte resend = replay attack; same event signed again = provider retry
        if (seen.rowCount) throw conflict('REPLAYED_WEBHOOK', 'This signed request was already processed');
        return { duplicate: true as const };
      }
      const order = (await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
      if (!order) throw notFound('Order');
      if (Math.round(order.total * 100) !== Math.round(amount * 100)) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
      }
      if (order.payment_status !== 'PENDING') return { duplicate: true as const };
      const status = order.status === 'CANCELLED' ? 'REFUND_PENDING' : 'PAID';
      const updated = (await db.query('UPDATE orders SET payment_status=$2, updated_at=now() WHERE id=$1 RETURNING *', [orderId, status])).rows[0];
      await addEvent(db, orderId, 'PAID', { event_id: event.id });
      return { duplicate: false as const, order: updated };
    });

    if (!outcome.duplicate) await publishStatus(orderId, await liveView(outcome.order));
    return { received: true, duplicate: outcome.duplicate };
  });
}
