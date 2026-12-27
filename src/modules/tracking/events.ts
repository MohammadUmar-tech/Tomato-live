/**
 * Publishing side of the realtime gateway. Events go through Redis pub/sub so any API
 * instance can serve any customer's stream.
 */
import { redis } from '../../redis.js';
import { computeEta } from './eta.js';
import type { RiderPosition } from '../riders/location.js';

export const channel = (orderId: string) => `order:${orderId}`;

/** Small cached copy of what ETA needs, so pings never read Postgres. */
export async function cacheRoute(order: any, acceptedAt?: number) {
  const key = `order:${order.id}:route`;
  const data: Record<string, string> = {
    status: order.status,
    plat: String(order.pickup_lat), plng: String(order.pickup_lng),
    dlat: String(order.drop_lat), dlng: String(order.drop_lng),
  };
  if (acceptedAt) data.accepted_at = String(acceptedAt);
  await redis.multi().hset(key, data).expire(key, 6 * 3600).exec();
}

export async function publishStatus(orderId: string, payload: object) {
  await redis.publish(channel(orderId), JSON.stringify({ event: 'status', data: payload }));
}

export async function publishLocation(riderId: string, position: RiderPosition, orderIds: string[]) {
  const reads = redis.pipeline();
  orderIds.forEach((id) => reads.hgetall(`order:${id}:route`));
  const routes = (await reads.exec()) ?? [];
  const writes = redis.pipeline();
  orderIds.forEach((orderId, i) => {
    const r = routes[i]?.[1] as Record<string, string> | undefined;
    if (!r?.status) return;
    const eta = computeEta({
      status: r.status,
      pickup: { lat: +r.plat, lng: +r.plng },
      drop: { lat: +r.dlat, lng: +r.dlng },
      acceptedAt: r.accepted_at ? +r.accepted_at : null,
      rider: position,
    });
    writes.publish(channel(orderId), JSON.stringify({
      event: 'location',
      data: {
        order_id: orderId, rider_id: riderId, lat: position.lat, lng: position.lng,
        status: r.status, at: new Date(position.at).toISOString(), ...eta,
      },
    }));
  });
  await writes.exec();
}
