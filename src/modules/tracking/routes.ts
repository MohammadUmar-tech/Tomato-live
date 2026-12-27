/** Realtime gateway: Server-Sent Events fed by Redis pub/sub. */
import type { FastifyInstance } from 'fastify';
import { subscriber } from '../../redis.js';
import { bearer, requireRole } from '../../lib/auth.js';
import { uuidParams } from '../../lib/geo.js';
import { assertCanView, findOrder, liveView } from '../orders/repo.js';
import { channel } from './events.js';

type Listener = (message: string) => void;
const listeners = new Map<string, Set<Listener>>(); // one Redis subscription per order, many streams

subscriber.on('message', (ch: string, message: string) => listeners.get(ch)?.forEach((l) => l(message)));

async function subscribe(ch: string, listener: Listener) {
  let set = listeners.get(ch);
  if (!set) listeners.set(ch, (set = new Set()));
  set.add(listener);
  if (set.size === 1) await subscriber.subscribe(ch);
  return () => {
    set!.delete(listener);
    if (!set!.size && listeners.get(ch) === set) {
      listeners.delete(ch);
      void subscriber.unsubscribe(ch).catch(() => {});
    }
  };
}

const open = new Set<() => void>();
export const closeAllStreams = () => open.forEach((close) => close());

export async function trackingRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>('/api/orders/:id/track', {
    preValidation: async (req) => {
      // browsers' EventSource cannot set headers, so ?token= is accepted here only
      const { token } = req.query as { token?: string };
      if (token && !req.headers.authorization) req.headers.authorization = `Bearer ${token}`;
      await requireRole()(req);
    },
    schema: {
      tags: ['tracking'], security: bearer, summary: 'Live order stream (SSE): snapshot, status, location',
      params: uuidParams('id'),
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    const order = await findOrder(req.params.id);
    await assertCanView(req.user, order);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    const write = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let ready = false;
    const buffered: string[] = [];
    let cleanup = () => {};
    const forward = (message: string) => {
      const { event, data } = JSON.parse(message);
      write(event, data);
      if (event === 'status' && ['DELIVERED', 'CANCELLED'].includes(data.status)) cleanup();
    };
    // subscribe BEFORE reading the snapshot so no change falls in the gap
    const unsubscribe = await subscribe(channel(order.id), (m) => (ready ? forward(m) : buffered.push(m)));
    const heartbeat = setInterval(() => !res.writableEnded && res.write(': ping\n\n'), 15_000);
    cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      open.delete(cleanup);
      if (!res.writableEnded) res.end();
    };
    open.add(cleanup);
    res.on('close', () => cleanup());

    try {
      const snapshot = await liveView(await findOrder(order.id));
      write('snapshot', snapshot);
      ready = true;
      buffered.forEach(forward);
      if (['DELIVERED', 'CANCELLED'].includes(snapshot.status)) cleanup();
    } catch (err) {
      req.log.error(err);
      cleanup();
    }
  });
}
