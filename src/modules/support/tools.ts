/** The only way the assistant can read data. Every tool is scoped to the caller. */
import { pool } from '../../db/pool.js';
import type { AuthUser } from '../../lib/auth.js';
import { isOnline } from '../riders/location.js';
import { findOrder, liveView } from '../orders/repo.js';
import { notFound } from '../../lib/errors.js';
import { classifyDelay } from './delays.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownOrder(user: AuthUser, id: string) {
  if (!UUID.test(id)) throw notFound('Order');
  const order = await findOrder(id);
  // same answer for "missing" and "someone else's", so ids cannot be probed
  if (user.role !== 'admin' && order.customer_id !== user.sub) throw notFound('Order');
  return order;
}

export async function delayFor(order: any) {
  const [events, online] = await Promise.all([
    pool.query('SELECT type, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [order.id]),
    order.rider_id ? isOnline(order.rider_id) : Promise.resolve(false),
  ]);
  return classifyDelay({ ...order, has_rider: !!order.rider_id, rider_online: online, events: events.rows });
}

export const tools = {
  async list_my_orders(user: AuthUser) {
    const { rows } = await pool.query(
      `SELECT id, status, total, created_at FROM orders WHERE ($1 OR customer_id=$2) ORDER BY created_at DESC LIMIT 5`,
      [user.role === 'admin', user.sub]);
    return rows;
  },
  async get_order(user: AuthUser, id: string) {
    const view = await liveView(await ownOrder(user, id));
    return {
      order_id: view.id, status: view.status, payment_status: view.payment_status, total: view.total,
      rider_assigned: !!view.rider_id, rider_online: view.rider_location?.online ?? false,
      eta_minutes: view.eta_seconds === null || view.status === 'DELIVERED' ? null : Math.ceil(view.eta_seconds / 60),
      eta_at: view.eta_at,
    };
  },
  async get_delay_analysis(user: AuthUser, id: string) {
    return delayFor(await ownOrder(user, id));
  },
};

export const toolDefinitions = [
  { name: 'list_my_orders', description: "List the customer's recent orders", parameters: { type: 'object', properties: {} } },
  { name: 'get_order', description: 'Current status, rider and ETA of one order', parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'get_delay_analysis', description: 'Whether an order is late and why', parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
].map((f) => ({ type: 'function' as const, function: f }));
