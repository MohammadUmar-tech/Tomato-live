import Fastify, { type FastifyError } from 'fastify';
import jwt from '@fastify/jwt';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { redis } from './redis.js';
import { AppError } from './lib/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { evalRoutes } from './modules/eval/routes.js';

export async function buildApp() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'warn', redact: ['req.headers.authorization'] },
    trustProxy: true,
    bodyLimit: 64 * 1024,
    // never silently convert "5" to 5 or drop unknown fields
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, strict: false } },
  });

  // accept an empty JSON body (e.g. "accept offer" sent with a Content-Type but no payload)
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body) return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'), undefined);
    }
  });

  app.setErrorHandler((error: FastifyError | AppError, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.code(status).send({ error: { code, message, details, request_id: req.id } });
    if (error instanceof AppError) return send(error.statusCode, error.code, error.message, error.details);
    if ((error as FastifyError).validation) return send(400, 'VALIDATION_ERROR', error.message, (error as FastifyError).validation);
    const status = (error as FastifyError).statusCode ?? 500;
    if (status === 429) return send(429, 'RATE_LIMITED', 'Too many requests, slow down');
    if (status < 500) return send(status, 'BAD_REQUEST', error.message);
    req.log.error(error);
    return send(500, 'INTERNAL_ERROR', 'Something went wrong');
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } }));

  await app.register(cors, { origin: true });
  await app.register(jwt, { secret: config.jwtSecret });
  if (config.rateLimit) {
    await app.register(rateLimit, {
      global: false,
      redis,
      skipOnError: true,
      hook: 'preHandler', // after auth, so limits are per user rather than per shared IP
      keyGenerator: (req) => (req.user as { sub?: string } | undefined)?.sub ?? req.ip,
    });
  }
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking backend' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/', { schema: { hide: true } }, () => ({ service: 'tomato-live', docs: '/docs', health: '/health' }));
  app.get('/health', { schema: { tags: ['ops'] } }, async (_req, reply) => {
    try {
      await Promise.all([pool.query('SELECT 1'), redis.ping()]);
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(opsRoutes);
  if (config.evalEndpoints) await app.register(evalRoutes);
  return app;
}
