import type { FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type AuthUser = { sub: string; role: Role };

declare module '@fastify/jwt' {
  interface FastifyJWT { payload: AuthUser; user: AuthUser }
}

/** preValidation hook: verifies the JWT and, if roles are given, checks the role. */
export const requireRole = (...roles: Role[]) => async (req: FastifyRequest) => {
  try {
    await req.jwtVerify();
  } catch {
    throw unauthorized('Missing, invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
};

/** A rider may only act as themself; admins may act for any rider. */
export function assertSelf(user: AuthUser, id: string) {
  if (user.role !== 'admin' && user.sub !== id) throw forbidden('You can only act on your own account');
}

export const bearer = [{ bearerAuth: [] }];

export const limit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });
