import { createHash } from 'node:crypto';
import { pool, tx } from '../../db/pool.js';
import { redis } from '../../redis.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { offset, type Point } from '../../lib/geo.js';
import type { AuthUser } from '../../lib/auth.js';
import { computeEta } from '../tracking/eta.js';
import { cacheRoute, publishStatus } from '../tracking/events.js';
import { retryWaiting, wakeDispatch } from '../dispatch/signal.js';
import { addEvent, findOrder, liveView } from './repo.js';
import { TRANSITIONS, type Status } from './stateMachine.js';

export type NewOrder = {
  restaurant_id: string;
  items?: { name?: string; qty?: number; quantity?: number; price: number }[];
  total?: number;
  delivery_location?: Point;
};

export async function createOrder(customerId: string, key: string, body: NewOrder) {
  const items = (body.items ?? []).map((i) => ({ name: i.name ?? 'item', qty: i.qty ?? i.quantity ?? 1, price: i.price }));
  if (!items.length && body.total === undefined) throw badRequest('Send "items" (with price) or "total"');
  // item prices win over a client-supplied total
  const total = items.length ? Math.round(items.reduce((s, i) => s + i.qty * i.price * 100, 0)) / 100 : body.total!;
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

  return tx(async (db) => {
    // A concurrent request with the same key blocks on this insert until the first one commits.
    const claim = await db.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1,$2,$3)
       ON CONFLICT DO NOTHING`, [customerId, key, hash]);
    if (!claim.rowCount) {
      const { rows } = await db.query('SELECT * FROM idempotency_keys WHERE customer_id=$1 AND key=$2', [customerId, key]);
      if (rows[0].request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request body');
      }
      return { order: await findOrder(rows[0].order_id, db), replayed: true };
    }

    const restaurant = (await db.query('SELECT * FROM restaurants WHERE id=$1', [body.restaurant_id])).rows[0];
    if (!restaurant) throw notFound('Restaurant');
    const pickup = { lat: restaurant.lat, lng: restaurant.lng };
    const drop = body.delivery_location ?? offset(pickup, 1000, 1000);
    const eta = computeEta({ status: 'PLACED', pickup, drop });
    const { rows } = await db.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [customerId, body.restaurant_id, JSON.stringify(items), total, pickup.lat, pickup.lng, drop.lat, drop.lng, eta.eta_at]);
    await db.query('UPDATE idempotency_keys SET order_id=$3 WHERE customer_id=$1 AND key=$2', [customerId, key, rows[0].id]);
    await addEvent(db, rows[0].id, 'PLACED');
    return { order: rows[0], replayed: false };
  });
}

function assertOwner(user: AuthUser, order: any) {
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id, admin: user.sub }[user.role];
  if (owner !== user.sub) throw forbidden('This order is not yours to change');
}

export async function changeStatus(orderId: string, to: Status, user: AuthUser) {
  const { order, releasedRider } = await tx(async (db) => {
    const current = await findOrder(orderId, db, true); // row lock serialises competing changes
    assertOwner(user, current);
    const allowed = TRANSITIONS[current.status as Status][to];
    if (!allowed) throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${current.status} to ${to}`);
    if (!allowed.includes(user.role)) throw forbidden(`Role ${user.role} cannot move ${current.status} to ${to}`);
    if (to === 'ACCEPTED' && current.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can only be accepted after payment succeeds');
    }
    if (to === 'PICKED_UP' && !current.rider_id) throw conflict('NO_RIDER', 'No rider has accepted this order yet');

    const { rows } = await db.query(
      `UPDATE orders SET status=$2, updated_at=now(),
         payment_status = CASE WHEN $2='CANCELLED' AND payment_status='PAID' THEN 'REFUND_PENDING' ELSE payment_status END
       WHERE id=$1 RETURNING *`, [orderId, to]);
    await addEvent(db, orderId, to, { by: user.role });

    let released: string | null = null;
    if (to === 'READY') {
      // outbox: the job is committed together with the status, so it cannot be lost
      await db.query('INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [orderId]);
    }
    if (to === 'CANCELLED') {
      await db.query("UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING'", [orderId]);
      await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [orderId]);
    }
    if ((to === 'DELIVERED' || to === 'CANCELLED') && current.rider_id) {
      await db.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id=$1', [current.rider_id]);
      released = current.rider_id;
    }
    return { order: rows[0], releasedRider: released };
  });

  await cacheRoute(order, to === 'ACCEPTED' ? Date.now() : undefined);
  if (releasedRider) await redis.srem(`rider:${releasedRider}:orders`, order.id);
  const view = await liveView(order);
  await publishStatus(order.id, view);
  if (to === 'READY') await wakeDispatch();
  if (releasedRider) await retryWaiting();
  return view;
}

export async function listOrders(user: AuthUser, max = 50) {
  const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' }[user.role as 'customer'];
  const { rows } = column
    ? await pool.query(`SELECT * FROM orders WHERE ${column}=$1 ORDER BY created_at DESC LIMIT $2`, [user.sub, max])
    : await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT $1', [max]);
  return rows;
}

