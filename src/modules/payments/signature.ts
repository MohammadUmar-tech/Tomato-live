import { createHmac, timingSafeEqual } from 'node:crypto';

export const sign = (secret: string, timestamp: number, rawBody: string) =>
  `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;

export function verifySignature(header: string | undefined, rawBody: string, secret: string, toleranceSec: number, now = Date.now()) {
  const match = /^t=(\d+),\s*v1=([0-9a-fA-F]{64})$/.exec(header ?? '');
  if (!match) return { ok: false as const, reason: 'Missing or malformed X-Signature header' };
  const [, t, v1] = match;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(v1, 'hex'))) return { ok: false as const, reason: 'Signature does not match' };
  if (Math.abs(now / 1000 - Number(t)) > toleranceSec) return { ok: false as const, reason: 'Signature timestamp is outside the allowed window' };
  return { ok: true as const, signature: v1.toLowerCase() };
}
