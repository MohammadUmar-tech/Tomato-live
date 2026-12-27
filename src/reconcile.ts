/** Redis holds only derived data. This rebuilds it from Postgres (e.g. after a Redis restart). */
import { pool } from './db/pool.js';
import { redis } from './redis.js';
import { cacheRoute } from './modules/tracking/events.js';

export async function rebuildCache() {
  // the marker disappears only if Redis was wiped, so a healthy cache is never overwritten with older rows
  if (await redis.exists('cache:alive')) return;
  const { rows } = await pool.query("SELECT * FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')");
  for (const order of rows) {
    await cacheRoute(order);
    await redis.sadd(`rider:${order.rider_id}:orders`, order.id);
  }
  await redis.set('cache:alive', '1');
}
