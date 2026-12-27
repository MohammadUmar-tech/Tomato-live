/**
 * Delay classification from the order's real timeline. Deterministic on purpose: ops needs the
 * same answer every time, and the support agent can only quote what is computed here.
 */
import { config } from '../../config.js';

export type DelayCategory =
  | 'ON_TIME' | 'PAYMENT_PENDING' | 'RESTAURANT_NOT_ACCEPTING' | 'KITCHEN_DELAY'
  | 'NO_RIDER_AVAILABLE' | 'RIDERS_NOT_ACCEPTING' | 'RIDER_SLOW_TO_PICKUP'
  | 'RIDER_SIGNAL_LOST' | 'SLOW_DELIVERY' | 'RUNNING_LATE';

export type DelayInput = {
  status: string;
  payment_status: string;
  has_rider: boolean;
  rider_online: boolean;
  created_at: Date;
  promised_at: Date;
  events: { type: string; created_at: Date }[];
};

export function classifyDelay(o: DelayInput, now = Date.now()) {
  const at = (type: string) => o.events.find((e) => e.type === type)?.created_at.getTime();
  const count = (type: string) => o.events.filter((e) => e.type === type).length;
  const minutesSince = (t?: number) => (t ? Math.floor((now - t) / 60000) : 0);
  const end = at('DELIVERED') ?? now;
  const late_by_minutes = Math.max(0, Math.round((end - o.promised_at.getTime()) / 60000));
  const result = (category: DelayCategory, explanation: string) => ({
    category, explanation, late: o.status !== 'CANCELLED' && late_by_minutes > 0, late_by_minutes,
  });

  if (o.status === 'CANCELLED') return result('ON_TIME', 'The order was cancelled.');
  if (o.status === 'PLACED') {
    if (o.payment_status === 'PENDING' && minutesSince(o.created_at.getTime()) >= 2) {
      return result('PAYMENT_PENDING', 'Payment has not been confirmed yet.');
    }
    if (o.payment_status === 'PAID' && minutesSince(at('PAID')) >= 3) {
      return result('RESTAURANT_NOT_ACCEPTING', 'The restaurant has not accepted the paid order yet.');
    }
  }
  if (o.status === 'ACCEPTED' && minutesSince(at('ACCEPTED')) >= config.prepMinutes) {
    return result('KITCHEN_DELAY', 'Preparation is taking longer than usual at the restaurant.');
  }
  if (o.status === 'READY' && !o.has_rider && minutesSince(at('READY')) >= 1) {
    return count('OFFER_EXPIRED') + count('OFFER_REJECTED') >= 2
      ? result('RIDERS_NOT_ACCEPTING', 'The food is ready, but riders offered this order have not accepted it.')
      : result('NO_RIDER_AVAILABLE', 'The food is ready, but no free rider is available nearby yet.');
  }
  if (o.has_rider && (o.status === 'READY' || o.status === 'PICKED_UP')) {
    if (!o.rider_online) return result('RIDER_SIGNAL_LOST', "We have not received the rider's location recently.");
    if (o.status === 'READY' && minutesSince(at('RIDER_ASSIGNED')) >= 10) {
      return result('RIDER_SLOW_TO_PICKUP', 'The rider is taking long to collect the food.');
    }
    if (o.status === 'PICKED_UP' && late_by_minutes > 0) {
      return result('SLOW_DELIVERY', 'The food is on the way, but the trip is taking longer than estimated.');
    }
  }
  if (late_by_minutes > 0) return result('RUNNING_LATE', 'The order is past its promised time.');
  return result('ON_TIME', 'No delay detected.');
}
