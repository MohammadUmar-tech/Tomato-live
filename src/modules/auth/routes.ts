import type { FastifyInstance } from 'fastify';
import { pool, tx } from '../../db/pool.js';
import { bearer, limit, requireRole, type Role } from '../../lib/auth.js';
import { badRequest, conflict, unauthorized } from '../../lib/errors.js';
import { pointSchema, type Point } from '../../lib/geo.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { config } from '../../config.js';

const credentials = {
  email: { type: 'string', format: 'email', maxLength: 200 },
  password: { type: 'string', minLength: 8, maxLength: 100 },
};

export async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)]);
}

export async function authRoutes(app: FastifyInstance) {
  const token = (id: string, role: Role) => app.jwt.sign({ sub: id, role }, { expiresIn: '12h' });

  app.post<{ Body: { name: string; email: string; password: string; role: Role; location?: Point; capacity?: number } }>('/api/auth/register', {
    config: limit(30),
    schema: {
      tags: ['auth'], summary: 'Register a customer, restaurant or rider',
      body: {
        type: 'object', required: ['name', 'email', 'password', 'role'],
        properties: {
          ...credentials,
          name: { type: 'string', minLength: 1, maxLength: 100 },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
          location: pointSchema,
          capacity: { type: 'integer', minimum: 1, maximum: 5 },
        },
      },
    },
  }, async (req, reply) => {
    const { name, email, password, role, location, capacity } = req.body;
    if (role === 'restaurant' && !location) throw badRequest('Restaurants need a "location"');
    const hash = await hashPassword(password);
    const id = await tx(async (db) => {
      const { rows } = await db.query(
        'INSERT INTO users (role,name,email,password_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING RETURNING id',
        [role, name, email.toLowerCase(), hash]);
      if (!rows[0]) throw conflict('EMAIL_TAKEN', 'This email is already registered');
      if (role === 'restaurant') await db.query('INSERT INTO restaurants (id,lat,lng) VALUES ($1,$2,$3)', [rows[0].id, location!.lat, location!.lng]);
      if (role === 'rider') await db.query('INSERT INTO riders (id,capacity) VALUES ($1,$2)', [rows[0].id, capacity ?? 2]);
      return rows[0].id as string;
    });
    return reply.code(201).send({ id, role, token: token(id, role) });
  });

  app.post<{ Body: { email: string; password: string } }>('/api/auth/login', {
    config: limit(20),
    schema: { tags: ['auth'], summary: 'Get a JWT', body: { type: 'object', required: ['email', 'password'], properties: credentials } },
  }, async (req) => {
    const user = (await pool.query('SELECT * FROM users WHERE email=$1', [req.body.email.toLowerCase()])).rows[0];
    if (!user?.password_hash || !(await verifyPassword(req.body.password, user.password_hash))) throw unauthorized('Wrong email or password');
    return { id: user.id, role: user.role, token: token(user.id, user.role) };
  });

  app.get('/api/me', { preValidation: requireRole(), schema: { tags: ['auth'], security: bearer } }, async (req) =>
    (await pool.query('SELECT id, role, name, email FROM users WHERE id=$1', [req.user.sub])).rows[0] ?? null);

  app.get('/api/restaurants', { preValidation: requireRole(), schema: { tags: ['auth'], security: bearer, summary: 'List restaurants' } }, async () => ({
    restaurants: (await pool.query('SELECT r.id, u.name, r.lat, r.lng FROM restaurants r JOIN users u USING (id) ORDER BY u.created_at DESC LIMIT 100')).rows,
  }));
}
