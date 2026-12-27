import { config } from '../../config.js';
import { distanceMeters, type Point } from '../../lib/geo.js';

const ROAD_FACTOR = 1.3;      // straight line -> road distance
const HANDOVER_SEC = 60;      // parking, collecting, handing over
const UNASSIGNED_PICKUP_SEC = 5 * 60;

export type EtaInput = {
  status: string;
  pickup: Point;
  drop: Point;
  acceptedAt?: number | null;
  rider?: (Point & { speed_kmh?: number }) | null;
};

const travel = (a: Point, b: Point, speedKmh = 20) =>
  (distanceMeters(a, b) * ROAD_FACTOR) / (Math.min(40, Math.max(10, speedKmh)) / 3.6);

export function computeEta(o: EtaInput, now = Date.now()) {
  if (o.status === 'CANCELLED') return { eta_seconds: null, eta_at: null };
  let seconds = 0;
  if (o.status === 'PICKED_UP') {
    seconds = travel(o.rider ?? o.pickup, o.drop, o.rider?.speed_kmh) + HANDOVER_SEC;
  } else if (o.status !== 'DELIVERED') {
    const prepTotal = config.prepMinutes * 60;
    let prepLeft = 0;
    if (o.status === 'PLACED') prepLeft = prepTotal + 120;
    if (o.status === 'ACCEPTED') prepLeft = Math.max(120, prepTotal - (now - (o.acceptedAt ?? now)) / 1000);
    const toPickup = o.rider ? travel(o.rider, o.pickup, o.rider.speed_kmh) : UNASSIGNED_PICKUP_SEC;
    // food prep and the rider's approach happen in parallel
    seconds = Math.max(prepLeft, toPickup) + travel(o.pickup, o.drop, o.rider?.speed_kmh) + 2 * HANDOVER_SEC;
  }
  const rounded = Math.round(seconds);
  return { eta_seconds: rounded, eta_at: new Date(now + rounded * 1000).toISOString() };
}
