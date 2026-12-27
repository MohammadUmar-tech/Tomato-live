import { pool, tx } from '../../db/pool.js';
import { redis } from '../../redis.js';
import { conflict, notFound } from '../../lib/errors.js';
import { addEvent, findOrder, liveView } from '../orders/repo.js';
import { cacheRoute, publishStatus } from '../tracking/events.js';
import { wakeDispatch } from '../dispatch/signal.js';

export async function listOffers(riderId: string) {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at, distance_m, batched FROM offers
      WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [riderId]);
  return rows;
}

export async function acceptOffer(riderId: string, offerId: string) {
  const found = (await pool.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId])).rows[0];
  if (!found) throw notFound('Offer');

  const result = await tx(async (db) => {
    const order = await findOrder(found.order_id, db, true); // same lock order as the worker: order first
    const offer = (await db.query(
      'SELECT *, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];

    if (offer.status === 'ACCEPTED' && order.rider_id === riderId) return { order, repeat: true }; // safe retry
    if (offer.status === 'EXPIRED') return { error: conflict('OFFER_EXPIRED', 'This offer timed out and moved to another rider') };
    if (offer.status !== 'PENDING') return { error: conflict('OFFER_CLOSED', `This offer is ${offer.status.toLowerCase()}`) };
    if (offer.late) {
      // arrived after 30s even though the worker has not processed the timeout yet
      await db.query("UPDATE offers SET status='EXPIRED' WHERE id=$1", [offerId]);
      await db.query('UPDATE dispatch_jobs SET run_at=now() WHERE order_id=$1', [order.id]);
      await addEvent(db, order.id, 'OFFER_EXPIRED', { rider_id: riderId });
      return { error: conflict('OFFER_EXPIRED', 'This offer timed out and moved to another rider') };
    }
    if (order.status !== 'READY' || order.rider_id) return { error: conflict('ORDER_UNAVAILABLE', 'This order is no longer available') };

    const slot = await db.query(
      'UPDATE riders SET active_orders = active_orders + 1 WHERE id=$1 AND active_orders < capacity', [riderId]);
    if (!slot.rowCount) return { error: conflict('RIDER_AT_CAPACITY', 'You are already carrying your maximum number of orders') };

    const updated = (await db.query('UPDATE orders SET rider_id=$2, updated_at=now() WHERE id=$1 RETURNING *', [order.id, riderId])).rows[0];
    await db.query("UPDATE offers SET status='ACCEPTED' WHERE id=$1", [offerId]);
    await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [order.id]);
    await addEvent(db, order.id, 'RIDER_ASSIGNED', { rider_id: riderId });
    return { order: updated, repeat: false };
  });

  if (result.error) {
    await wakeDispatch();
    throw result.error;
  }
  const order = result.order!;
  if (!result.repeat) {
    await cacheRoute(order);
    await redis.sadd(`rider:${riderId}:orders`, order.id);
  }
  const view = await liveView(order);
  if (!result.repeat) await publishStatus(order.id, view);
  return { offer_id: offerId, order_id: order.id, rider_id: riderId, status: order.status, order: view };
}

export async function rejectOffer(riderId: string, offerId: string) {
  const { rows } = await pool.query(
    "UPDATE offers SET status='REJECTED' WHERE id=$1 AND rider_id=$2 AND status='PENDING' RETURNING order_id", [offerId, riderId]);
  if (!rows[0]) throw conflict('OFFER_CLOSED', 'This offer is not pending');
  await pool.query('UPDATE dispatch_jobs SET run_at=now() WHERE order_id=$1', [rows[0].order_id]);
  await addEvent(pool, rows[0].order_id, 'OFFER_REJECTED', { rider_id: riderId });
  await wakeDispatch();
  return { offer_id: offerId, status: 'REJECTED' };
}
