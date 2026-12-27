/**
 * Hot path. 5,000 riders pinging every 5 s is ~1,000 writes/s, so a ping never touches Postgres:
 *   riders:geo   GEO set   -> nearest-rider search
 *   riders:seen  ZSET      -> last ping time (offline detection)
 *   riders:pos   HASH      -> last position and smoothed speed
 *   rider:{id}:orders SET  -> orders whose watchers need this ping
 */
import { redis } from '../../redis.js';
import { config } from '../../config.js';
import { distanceMeters, type Point } from '../../lib/geo.js';
import { publishLocation } from '../tracking/events.js';

export type RiderPosition = Point & { at: number; speed_kmh: number };

export async function getPosition(riderId: string): Promise<RiderPosition | null> {
  const raw = await redis.hget('riders:pos', riderId);
  return raw ? JSON.parse(raw) : null;
}

export async function isOnline(riderId: string) {
  const seen = await redis.zscore('riders:seen', riderId);
  return seen !== null && Number(seen) > Date.now() - config.riderSilenceSec * 1000;
}

export async function recordPing(riderId: string, point: Point) {
  const now = Date.now();
  const previous = await getPosition(riderId);
  let speed = previous?.speed_kmh ?? 20;
  if (previous && now - previous.at >= 1000 && now - previous.at < 60_000) {
    const kmh = (distanceMeters(previous, point) / ((now - previous.at) / 1000)) * 3.6;
    if (kmh > 3 && kmh < 80) speed = 0.7 * speed + 0.3 * kmh; // ignore standstill and GPS jumps
  }
  const position: RiderPosition = { lat: point.lat, lng: point.lng, at: now, speed_kmh: Math.round(speed * 10) / 10 };

  const results = await redis
    .pipeline()
    .geoadd('riders:geo', point.lng, point.lat, riderId)
    .zadd('riders:seen', now, riderId)
    .hset('riders:pos', riderId, JSON.stringify(position))
    .smembers(`rider:${riderId}:orders`)
    .exec();
  const failed = results?.find(([err]) => err);
  if (failed) throw failed[0];

  const orderIds = (results![3][1] as string[]) ?? [];
  if (orderIds.length) await publishLocation(riderId, position, orderIds);
  return position;
}

/** Nearest online riders first. */
export async function nearbyRiders(center: Point, radiusM: number, count = 200) {
  const found = (await redis.call(
    'GEOSEARCH', 'riders:geo', 'FROMLONLAT', center.lng, center.lat,
    'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST',
  )) as [string, string][];
  if (!found.length) return [];
  const seen = await redis.zmscore('riders:seen', ...found.map(([id]) => id));
  const cutoff = Date.now() - config.riderSilenceSec * 1000;
  return found
    .map(([id, dist], i) => ({ id, distance: Number(dist), seen: Number(seen[i] ?? 0) }))
    .filter((r) => r.seen > cutoff);
}

// Lua keeps "find silent riders + remove them" atomic, so a ping cannot slip in between.
const SWEEP = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1000)
for _, id in ipairs(ids) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
  redis.call('HDEL', KEYS[3], id)
end
return #ids`;

export const sweepOfflineRiders = () =>
  redis.eval(SWEEP, 3, 'riders:seen', 'riders:geo', 'riders:pos', Date.now() - config.riderSilenceSec * 1000) as Promise<number>;
