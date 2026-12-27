/** Test hook for the judges. Registered only when EVAL_ENDPOINTS=true. */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { tx } from '../../db/pool.js';
import { offset, pointSchema, type Point } from '../../lib/geo.js';
import type { Role } from '../../lib/auth.js';

type Body = { riders?: number; restaurants?: number; customers?: number; near?: Point; rider_capacity?: number };
const count = { type: 'integer', minimum: 0, maximum: 1000 };

export async function evalRoutes(app: FastifyInstance) {
  app.post<{ Body: Body }>('/api/eval/actors', {
    schema: {
      tags: ['eval'], summary: 'Create test riders, restaurants and customers',
      body: {
        type: 'object',
        properties: { riders: count, restaurants: count, customers: count, near: pointSchema, rider_capacity: { type: 'integer', minimum: 1, maximum: 10 } },
        examples: [{ riders: 5, restaurants: 1, customers: 1, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 }],
      },
    },
  }, async (req) => {
    const { riders = 0, restaurants = 0, customers = 0, near = { lat: 28.6139, lng: 77.209 }, rider_capacity = 2 } = req.body;
    const make = (n: number, role: Role) => Array.from({ length: n }, () => ({ id: randomUUID(), role }));
    const R = make(riders, 'rider');
    const S = make(restaurants, 'restaurant');
    const C = make(customers, 'customer');
    const all = [...R, ...S, ...C];

    await tx(async (db) => {
      await db.query(
        `INSERT INTO users (id, role, name) SELECT i, r, 'eval ' || r FROM unnest($1::uuid[], $2::text[]) AS t(i, r)`,
        [all.map((a) => a.id), all.map((a) => a.role)]);
      await db.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [R.map((a) => a.id), rider_capacity]);
      // restaurants sit within ~200 m of "near"; riders appear on the map once they ping
      const spots = S.map((_, i) => (i ? offset(near, Math.sin(i) * 200, Math.cos(i) * 200) : near));
      await db.query(
        'INSERT INTO restaurants (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])',
        [S.map((a) => a.id), spots.map((p) => p.lat), spots.map((p) => p.lng)]);
    });

    const withToken = (a: { id: string; role: Role }) => ({ id: a.id, token: app.jwt.sign({ sub: a.id, role: a.role }, { expiresIn: '12h' }) });
    return {
      riders: R.map((a) => ({ ...withToken(a), capacity: rider_capacity })),
      restaurants: S.map(withToken),
      customers: C.map(withToken),
    };
  });
}
