import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sign, verifySignature } from '../src/modules/payments/signature.js';
import { isGrounded, templateAnswer } from '../src/modules/support/answer.js';
import { classifyDelay } from '../src/modules/support/delays.js';
import { computeEta } from '../src/modules/tracking/eta.js';

test('webhook signature: valid, forged, tampered, stale', () => {
  const now = 1_800_000_000_000;
  const header = sign('s', now / 1000, '{"a":1}');
  assert.equal(verifySignature(header, '{"a":1}', 's', 300, now).ok, true);
  assert.equal(verifySignature(header, '{"a":2}', 's', 300, now).ok, false);
  assert.equal(verifySignature(header, '{"a":1}', 'wrong', 300, now).ok, false);
  assert.equal(verifySignature(header, '{"a":1}', 's', 300, now + 301_000).ok, false);
  assert.equal(verifySignature(undefined, '{}', 's', 300, now).ok, false);
});

const facts = { order_id: 'x', status: 'ACCEPTED', rider_assigned: false, eta_minutes: 20, payment_status: 'PAID' };
const onTime = { category: 'ON_TIME', explanation: '', late: false, late_by_minutes: 0 };

test('grounding guard blocks invented statuses and times', () => {
  assert.equal(isGrounded('Your order has been delivered.', facts, onTime), false);
  assert.equal(isGrounded('The rider picked up your food.', facts, onTime), false);
  assert.equal(isGrounded('It will arrive in 5 minutes.', facts, onTime), false);
  assert.equal(isGrounded('Your food is being prepared and should arrive in about 20 minutes.', facts, onTime), true);
  assert.equal(isGrounded(templateAnswer(facts, onTime), facts, onTime), true);
});

test('delay classification follows the timeline', () => {
  const now = Date.now();
  const ago = (m: number) => new Date(now - m * 60_000);
  const base = { payment_status: 'PAID', has_rider: false, rider_online: false, created_at: ago(40), promised_at: ago(5) };
  const ready = [{ type: 'READY', created_at: ago(8) }];
  assert.equal(classifyDelay({ ...base, status: 'READY', events: ready }, now).category, 'NO_RIDER_AVAILABLE');
  const expired = [...ready, { type: 'OFFER_EXPIRED', created_at: ago(5) }, { type: 'OFFER_EXPIRED', created_at: ago(4) }];
  assert.equal(classifyDelay({ ...base, status: 'READY', events: expired }, now).category, 'RIDERS_NOT_ACCEPTING');
  const kitchen = classifyDelay({ ...base, status: 'ACCEPTED', events: [{ type: 'ACCEPTED', created_at: ago(30) }] }, now);
  assert.equal(kitchen.category, 'KITCHEN_DELAY');
  assert.equal(kitchen.late_by_minutes, 5);
});

test('ETA shrinks as the rider approaches', () => {
  const drop = { lat: 28.63, lng: 77.22 };
  const pickup = { lat: 28.61, lng: 77.2 };
  const at = (lat: number, lng: number) => computeEta({ status: 'PICKED_UP', pickup, drop, rider: { lat, lng } }).eta_seconds!;
  assert.ok(at(28.62, 77.21) < at(28.61, 77.2));
  assert.equal(computeEta({ status: 'DELIVERED', pickup, drop }).eta_seconds, 0);
});
