import { pool, type Db } from '../../db/pool.js';
import { notFound, forbidden } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import { getPosition, isOnline } from '../riders/location.js';
import { computeEta } from '../tracking/eta.js';

export async function findOrder(id: string, db: Db = pool, lock = false) {
  const { rows } = await db.query(`SELECT * FROM orders WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export const addEvent = (db: Db, orderId: string, type: string, data: object = {}) =>
  db.query('INSERT INTO order_events (order_id, type, data) VALUES ($1,$2,$3)', [orderId, type, JSON.stringify(data)]);

export async function assertCanView(user: AuthUser, order: any) {
  if (user.role === 'admin') return;
  if ([order.customer_id, order.restaurant_id, order.rider_id].includes(user.sub)) return;
  if (user.role === 'rider') {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM offers WHERE order_id=$1 AND rider_id=$2 AND status='PENDING'", [order.id, user.sub]);
    if (rowCount) return;
  }
  throw forbidden('This order does not belong to you');
}

export function orderJson(o: any) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    delivery_location: { lat: o.drop_lat, lng: o.drop_lng },
    promised_at: o.promised_at,
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}

/** Order plus live rider position and ETA. */
export async function liveView(order: any) {
  const active = order.rider_id && !['DELIVERED', 'CANCELLED'].includes(order.status);
  const [position, online, accepted] = await Promise.all([
    active ? getPosition(order.rider_id) : null,
    active ? isOnline(order.rider_id) : false,
    pool.query("SELECT created_at FROM order_events WHERE order_id=$1 AND type='ACCEPTED' LIMIT 1", [order.id]),
  ]);
  const eta = computeEta({
    status: order.status,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    drop: { lat: order.drop_lat, lng: order.drop_lng },
    acceptedAt: accepted.rows[0]?.created_at.getTime(),
    rider: position,
  });
  return {
    ...orderJson(order),
    ...eta,
    rider_location: position
      ? { lat: position.lat, lng: position.lng, at: new Date(position.at).toISOString(), online }
      : null,
  };
}
