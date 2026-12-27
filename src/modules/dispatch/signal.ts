/** Wakes idle workers immediately (on this and other instances) instead of waiting for the next poll. */
import { redis, subscriber } from '../../redis.js';
import { pool } from '../../db/pool.js';

const CHANNEL = 'dispatch:wake';
const sleepers = new Set<() => void>();

export async function listenForWake() {
  await subscriber.subscribe(CHANNEL);
  subscriber.on('message', (ch: string) => {
    if (ch === CHANNEL) wakeLocal();
  });
}
export function wakeLocal() {
  for (const wake of sleepers) wake();
}
export const wakeDispatch = () => redis.publish(CHANNEL, '1');

export const idle = (ms: number) =>
  new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); sleepers.delete(done); resolve(); };
    const timer = setTimeout(done, ms);
    sleepers.add(done);
  });

/** A rider slot just freed up: retry orders that are waiting for one. */
export async function retryWaiting() {
  await pool.query(`UPDATE dispatch_jobs SET run_at = now() WHERE order_id IN (
    SELECT order_id FROM dispatch_jobs WHERE waiting ORDER BY run_at LIMIT 20 FOR UPDATE SKIP LOCKED)`);
  await wakeDispatch();
}
