import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool.js';
import { bearer, requireRole } from '../../lib/auth.js';
import { delayFor } from '../support/tools.js';
import { surgeState } from '../dispatch/surge.js';

export async function opsRoutes(app: FastifyInstance) {
  const admin = { preValidation: requireRole('admin') };

  app.get('/api/ops/delays', { ...admin, schema: { tags: ['ops'], security: bearer, summary: 'Open orders grouped by delay reason' } }, async () => {
    const { rows } = await pool.query("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500");
    const orders = [];
    const counts: Record<string, number> = {};
    for (let i = 0; i < rows.length; i += 25) {
      const chunk = await Promise.all(rows.slice(i, i + 25).map(async (o) => ({ order_id: o.id, status: o.status, ...(await delayFor(o)) })));
      for (const d of chunk.filter((d) => d.category !== 'ON_TIME')) {
        counts[d.category] = (counts[d.category] ?? 0) + 1;
        orders.push(d);
      }
    }
    return { checked: rows.length, counts, orders };
  });

  app.get('/api/ops/surge', { ...admin, schema: { tags: ['ops'], security: bearer, summary: 'Demand vs. rider supply' } }, () => surgeState(0));

  app.get('/api/ops/invariants', { ...admin, schema: { tags: ['ops'], security: bearer, summary: 'Live proof: no double assignment, no over-capacity' } }, async () => {
    const q = async (sql: string) => Number((await pool.query(sql)).rows[0].n);
    const result = {
      orders_with_two_accepted_offers: await q("SELECT count(*) n FROM (SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY 1 HAVING count(*)>1) x"),
      riders_over_capacity: await q(`SELECT count(*) n FROM riders r WHERE
        (SELECT count(*) FROM orders o WHERE o.rider_id=r.id AND o.status IN ('READY','PICKED_UP')) > r.capacity`),
      riders_with_wrong_load_counter: await q(`SELECT count(*) n FROM riders r WHERE r.active_orders <>
        (SELECT count(*) FROM orders o WHERE o.rider_id=r.id AND o.status IN ('READY','PICKED_UP'))`),
      queued_jobs: await q('SELECT count(*) n FROM dispatch_jobs'),
    };
    return { ok: !result.orders_with_two_accepted_offers && !result.riders_over_capacity && !result.riders_with_wrong_load_counter, ...result };
  });
}
