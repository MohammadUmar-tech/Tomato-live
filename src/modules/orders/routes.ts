import type { FastifyInstance } from 'fastify';
import { bearer, limit, requireRole } from '../../lib/auth.js';
import { badRequest } from '../../lib/errors.js';
import { pointSchema, uuidParams } from '../../lib/geo.js';
import { assertCanView, findOrder, liveView, orderJson } from './repo.js';
import { changeStatus, createOrder, listOrders, type NewOrder } from './service.js';
import { STATUSES } from './stateMachine.js';

export async function orderRoutes(app: FastifyInstance) {
  app.post<{ Body: NewOrder }>('/api/orders', {
    config: limit(600),
    preValidation: requireRole('customer'),
    schema: {
      tags: ['orders'], security: bearer,
      summary: 'Place an order (idempotent)',
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', description: 'Required. Unique per order attempt.' } } },
      body: {
        type: 'object', required: ['restaurant_id'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            type: 'array', maxItems: 100,
            items: {
              type: 'object', required: ['price'],
              properties: {
                name: { type: 'string', maxLength: 200 },
                qty: { type: 'integer', minimum: 1, maximum: 100 },
                quantity: { type: 'integer', minimum: 1, maximum: 100 },
                price: { type: 'number', minimum: 0, maximum: 1000000 },
              },
            },
          },
          total: { type: 'number', minimum: 0, maximum: 10000000 },
          delivery_location: pointSchema,
        },
        examples: [{ restaurant_id: '00000000-0000-0000-0000-000000000000', items: [{ name: 'Paneer Roll', qty: 2, price: 120 }], delivery_location: { lat: 28.62, lng: 77.21 } }],
      },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || key.length > 200) throw badRequest('Idempotency-Key header is required (1-200 characters)');
    const { order, replayed } = await createOrder(req.user.sub, key.trim(), req.body);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.code(replayed ? 200 : 201).send(orderJson(order));
  });

  app.get('/api/orders', {
    preValidation: requireRole(),
    schema: { tags: ['orders'], security: bearer, summary: 'My latest orders' },
  }, async (req) => ({ orders: (await listOrders(req.user)).map(orderJson) }));

  app.get<{ Params: { id: string } }>('/api/orders/:id', {
    preValidation: requireRole(),
    schema: { tags: ['orders'], security: bearer, summary: 'Order with live ETA', params: uuidParams('id') },
  }, async (req) => {
    const order = await findOrder(req.params.id);
    await assertCanView(req.user, order);
    return liveView(order);
  });

  app.post<{ Params: { id: string }; Body: { status: any } }>('/api/orders/:id/status', {
    preValidation: requireRole(),
    schema: {
      tags: ['orders'], security: bearer, summary: 'Move an order through the state machine',
      params: uuidParams('id'),
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: [...STATUSES] } } },
    },
  }, async (req) => changeStatus(req.params.id, req.body.status, req.user));
}
