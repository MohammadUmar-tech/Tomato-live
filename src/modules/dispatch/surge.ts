/** Surge = orders waiting for a rider compared with free rider slots that are online. */
import { pool } from '../../db/pool.js';
import { redis } from '../../redis.js';
import { config } from '../../config.js';

let cache = { at: 0, value: { waiting_orders: 0, online_riders: 0, free_slots: 0, ratio: 0, surge: false, radius_m: config.dispatchRadiusM, batch_bonus_m: 500 } };

export async function surgeState(maxAgeMs = 3000) {
  if (Date.now() - cache.at < maxAgeMs) return cache.value;
  cache.at = Date.now(); // concurrent callers reuse the old value while this refreshes
  const online = await redis.zrangebyscore('riders:seen', Date.now() - config.riderSilenceSec * 1000, '+inf');
  const { rows } = await pool.query(
    `SELECT (SELECT count(*) FROM dispatch_jobs WHERE waiting) AS waiting,
            (SELECT coalesce(sum(capacity - active_orders),0) FROM riders WHERE id = ANY($1::uuid[])) AS free`,
    [online]);
  const waiting = Number(rows[0].waiting);
  const free = Number(rows[0].free);
  const ratio = Math.round((waiting / Math.max(free, 1)) * 100) / 100;
  const surge = waiting >= 5 && ratio >= 0.8;
  cache.value = {
    waiting_orders: waiting, online_riders: online.length, free_slots: free, ratio, surge,
    radius_m: surge ? config.surgeRadiusM : config.dispatchRadiusM,
    batch_bonus_m: surge ? 1500 : 500,
  };
  return cache.value;
}
