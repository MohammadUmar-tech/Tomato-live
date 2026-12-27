/**
 * Dispatch worker. Jobs live in dispatch_jobs; each loop claims one due job together with its
 * order row (FOR UPDATE SKIP LOCKED), so any number of workers/instances run in parallel without
 * ever handling the same order, and a crash simply rolls back and leaves the job queued.
 * Lock order is always: order -> rider.
 */
import type pg from 'pg';
import { tx } from '../../db/pool.js';
import { config } from '../../config.js';
import { distanceMeters } from '../../lib/geo.js';
import { nearbyRiders, sweepOfflineRiders } from '../riders/location.js';
import { addEvent } from '../orders/repo.js';
import { surgeState } from './surge.js';
import { idle, listenForWake } from './signal.js';

/** Riders already carrying a not-yet-picked-up order with a nearby pickup and drop (same route). */
async function batchableRiders(db: pg.PoolClient, order: any, riderIds: string[]) {
  const set = new Set<string>();
  if (!config.batching || !riderIds.length) return set;
  const { rows } = await db.query(
    "SELECT rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE rider_id = ANY($1::uuid[]) AND status='READY'",
    [riderIds]);
  for (const r of rows) {
    const samePickup = distanceMeters({ lat: r.pickup_lat, lng: r.pickup_lng }, { lat: order.pickup_lat, lng: order.pickup_lng }) <= 500;
    const closeDrop = distanceMeters({ lat: r.drop_lat, lng: r.drop_lng }, { lat: order.drop_lat, lng: order.drop_lng }) <= 2000;
    if (samePickup && closeDrop) set.add(r.rider_id);
  }
  return set;
}

async function pickRider(db: pg.PoolClient, order: any, round: number, surge: Awaited<ReturnType<typeof surgeState>>) {
  const near = await nearbyRiders({ lat: order.pickup_lat, lng: order.pickup_lng }, surge.radius_m);
  if (!near.length) return { rider: null, excluded: 0 };
  const ids = near.map((r) => r.id);

  const { rows } = await db.query(
    `SELECT r.id,
            r.capacity - r.active_orders
              - (SELECT count(*) FROM offers o WHERE o.rider_id=r.id AND o.status='PENDING' AND o.expires_at > now()) AS free,
            EXISTS (SELECT 1 FROM offers o WHERE o.order_id=$2 AND o.rider_id=r.id AND o.round=$3) AS tried
       FROM riders r WHERE r.id = ANY($1::uuid[])`, [ids, order.id, round]);
  const info = new Map(rows.map((r) => [r.id, r]));
  const excluded = rows.filter((r) => r.tried).length;
  const eligible = near.filter((r) => info.has(r.id) && !info.get(r.id)!.tried && Number(info.get(r.id)!.free) > 0);
  const batch = await batchableRiders(db, order, eligible.map((r) => r.id));
  const score = (r: { id: string; distance: number }) => r.distance - (batch.has(r.id) ? surge.batch_bonus_m : 0);
  eligible.sort((a, b) => score(a) - score(b));

  for (const candidate of eligible) {
    // lock the rider, then re-check capacity: another worker may have just offered to them
    const locked = await db.query('SELECT capacity, active_orders FROM riders WHERE id=$1 FOR UPDATE SKIP LOCKED', [candidate.id]);
    if (!locked.rowCount) continue;
    const pending = await db.query(
      "SELECT count(*) AS n FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > now()", [candidate.id]);
    if (locked.rows[0].active_orders + Number(pending.rows[0].n) >= locked.rows[0].capacity) continue;
    return { rider: { ...candidate, batched: batch.has(candidate.id) }, excluded };
  }
  return { rider: null, excluded };
}

/** Handles one due job. Returns false when nothing is due. */
export async function processOneJob(): Promise<boolean> {
  const surge = await surgeState(); // read before the transaction: never hold two connections
  return tx(async (db) => {
    const { rows } = await db.query(
      `SELECT j.order_id, j.attempts, j.round, o.id, o.status, o.rider_id, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
         FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id
        WHERE j.run_at <= now()
        ORDER BY j.run_at
        LIMIT 1 FOR UPDATE OF j, o SKIP LOCKED`);
    const job = rows[0];
    if (!job) return false;

    if (job.status !== 'READY' || job.rider_id) {
      await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [job.order_id]);
      return true;
    }

    const pending = (await db.query("SELECT * FROM offers WHERE order_id=$1 AND status='PENDING'", [job.order_id])).rows[0];
    if (pending) {
      if (pending.expires_at.getTime() > Date.now()) {
        await db.query('UPDATE dispatch_jobs SET run_at=$2, waiting=false WHERE order_id=$1', [job.order_id, pending.expires_at]);
        return true;
      }
      await db.query("UPDATE offers SET status='EXPIRED' WHERE id=$1", [pending.id]);
      await addEvent(db, job.order_id, 'OFFER_EXPIRED', { rider_id: pending.rider_id });
    }

    const { rider, excluded } = await pickRider(db, job, job.round, surge);
    if (rider) {
      const offer = await db.query(
        `INSERT INTO offers (order_id, rider_id, round, distance_m, batched, expires_at)
         VALUES ($1,$2,$3,$4,$5, clock_timestamp() + make_interval(secs => $6)) RETURNING id, expires_at`,
        [job.order_id, rider.id, job.round, Math.round(rider.distance), rider.batched, config.offerTtlSec]);
      // the same job comes due again when the offer times out
      await db.query('UPDATE dispatch_jobs SET run_at=$2, waiting=false, attempts=0 WHERE order_id=$1', [job.order_id, offer.rows[0].expires_at]);
      await addEvent(db, job.order_id, 'OFFERED', { rider_id: rider.id, offer_id: offer.rows[0].id, batched: rider.batched });
    } else {
      // nobody available: back off 1,2,4..5s; once everyone nearby has had a turn, start a new round
      const nextRound = excluded > 0 && job.attempts >= 2 ? job.round + 1 : job.round;
      const delay = Math.min(5, 2 ** Math.min(job.attempts, 3));
      await db.query(
        `UPDATE dispatch_jobs SET run_at = now() + make_interval(secs => $2), attempts = attempts + 1, round=$3, waiting=true WHERE order_id=$1`,
        [job.order_id, delay, nextRound]);
      if (job.attempts === 0) await addEvent(db, job.order_id, 'NO_RIDER_AVAILABLE');
    }
    return true;
  });
}

export async function startWorker() {
  let running = true;
  await listenForWake();
  const loops = Array.from({ length: config.workerConcurrency }, async () => {
    while (running) {
      try {
        if (!(await processOneJob())) await idle(1000); // new work wakes us instantly; polling only covers timers
      } catch (err) {
        console.error('dispatch worker error', err);
        await idle(1000);
      }
    }
  });
  const sweeper = setInterval(() => void sweepOfflineRiders().catch((e) => console.error('sweeper', e.message)), 5000);
  return async () => {
    running = false;
    clearInterval(sweeper);
    await Promise.all(loops);
  };
}
