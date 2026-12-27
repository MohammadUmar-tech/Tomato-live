import type { FastifyInstance } from 'fastify';
import { pool } from '../../db/pool.js';
import { assertSelf, bearer, limit, requireRole } from '../../lib/auth.js';
import { notFound } from '../../lib/errors.js';
import { distanceMeters, pointSchema, uuidParams, type Point } from '../../lib/geo.js';
import { getPosition, isOnline, recordPing } from './location.js';
import { acceptOffer, listOffers, rejectOffer } from './offers.js';
import { retryWaiting } from '../dispatch/signal.js';

/** Visit order for a batched trip: every pickup before its drop, nearest next stop first. */
function planRoute(start: Point | null, orders: any[]) {
  const todo = orders.map((o) => ({
    order_id: o.id, picked: o.status === 'PICKED_UP',
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
  }));
  const stops: { type: 'pickup' | 'drop'; order_id: string; lat: number; lng: number }[] = [];
  let here = start ?? todo[0]?.pickup;
  while (todo.length && here) {
    const options = todo.map((t, i) => ({ i, t, type: t.picked ? ('drop' as const) : ('pickup' as const), at: t.picked ? t.drop : t.pickup }));
    options.sort((a, b) => distanceMeters(here!, a.at) - distanceMeters(here!, b.at));
    const next = options[0];
    stops.push({ type: next.type, order_id: next.t.order_id, ...next.at });
    here = next.at;
    if (next.type === 'pickup') next.t.picked = true;
    else todo.splice(next.i, 1);
  }
  return stops;
}

export async function riderRoutes(app: FastifyInstance) {
  const rider = requireRole('rider', 'admin');

  app.post<{ Params: { id: string }; Body: Point }>('/api/riders/:id/location', {
    config: limit(120),
    preValidation: rider,
    schema: { tags: ['riders'], security: bearer, summary: 'Location ping (every 5 s)', params: uuidParams('id'), body: pointSchema },
  }, async (req) => {
    assertSelf(req.user, req.params.id);
    const wasOnline = await isOnline(req.params.id);
    const position = await recordPing(req.params.id, req.body);
    if (!wasOnline) await retryWaiting(); // a rider came online: waiting orders can be offered now
    return { ok: true, at: new Date(position.at).toISOString() };
  });

  app.get<{ Params: { id: string } }>('/api/riders/:id', {
    preValidation: rider,
    schema: { tags: ['riders'], security: bearer, summary: 'Rider load and online state', params: uuidParams('id') },
  }, async (req) => {
    assertSelf(req.user, req.params.id);
    const row = (await pool.query('SELECT id, capacity, active_orders FROM riders WHERE id=$1', [req.params.id])).rows[0];
    if (!row) throw notFound('Rider');
    return { ...row, online: await isOnline(row.id), location: await getPosition(row.id) };
  });

  app.get<{ Params: { id: string } }>('/api/riders/:id/offers', {
    preValidation: rider,
    schema: { tags: ['riders'], security: bearer, summary: 'Pending offers', params: uuidParams('id') },
  }, async (req) => {
    assertSelf(req.user, req.params.id);
    return { offers: await listOffers(req.params.id) };
  });

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/accept', {
    preValidation: rider,
    schema: { tags: ['riders'], security: bearer, summary: 'Accept an offer (within 30 s)', params: uuidParams('id', 'offerId') },
  }, async (req) => {
    assertSelf(req.user, req.params.id);
    return acceptOffer(req.params.id, req.params.offerId);
  });

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/reject', {
    preValidation: rider,
    schema: { tags: ['riders'], security: bearer, summary: 'Decline an offer', params: uuidParams('id', 'offerId') },
  }, async (req) => {
    assertSelf(req.user, req.params.id);
    return rejectOffer(req.params.id, req.params.offerId);
  });

  app.get<{ Params: { id: string } }>('/api/riders/:id/route', {
    preValidation: rider,
    schema: { tags: ['riders'], security: bearer, summary: 'Stop order for current (batched) deliveries', params: uuidParams('id') },
  }, async (req) => {
    assertSelf(req.user, req.params.id);
    const { rows } = await pool.query("SELECT * FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')", [req.params.id]);
    return { stops: planRoute(await getPosition(req.params.id), rows) };
  });
}
