/** Template answers (no LLM needed) and the guard that checks LLM answers against the facts. */
export type Facts = {
  order_id: string; status: string; rider_assigned: boolean; eta_minutes: number | null; payment_status: string;
};
export type Delay = { category: string; explanation: string; late: boolean; late_by_minutes: number };

export function templateAnswer(f: Facts, d: Delay) {
  const where: Record<string, string> = {
    PLACED: f.payment_status === 'PENDING' ? 'Your order is placed and waiting for payment.' : 'Your order is placed and waiting for the restaurant to accept it.',
    ACCEPTED: 'The restaurant has accepted your order and is preparing it.',
    READY: f.rider_assigned ? 'Your food is ready and a rider has been assigned to collect it.' : 'Your food is ready and we are finding a rider.',
    PICKED_UP: 'Your rider has picked up the food and is on the way to you.',
    DELIVERED: 'Your order has been delivered.',
    CANCELLED: 'Your order was cancelled.',
  };
  const parts = [where[f.status]];
  if (f.eta_minutes !== null) parts.push(`Estimated arrival in about ${f.eta_minutes} minutes.`);
  if (d.late) parts.push(`It is running about ${d.late_by_minutes} minutes late.`);
  if (d.category !== 'ON_TIME') parts.push(d.explanation);
  else if (!d.late && !['DELIVERED', 'CANCELLED'].includes(f.status)) parts.push('It is currently on schedule.');
  return parts.join(' ');
}

/** Returns false if the text claims something the data does not support. */
export function isGrounded(answer: string, f: Facts, d: Delay) {
  const text = answer.toLowerCase().replace(/[’]/g, "'");
  const claims: [RegExp, string[]][] = [
    [/\b(has been|was|is|got) (successfully )?delivered\b/, ['DELIVERED']],
    [/\b(picked(?: it| your (?:order|food))? up|been picked up|out for delivery|on (its|the) way to you|heading to you)\b/, ['PICKED_UP', 'DELIVERED']],
    [/\b(has been|was|is|got) cancell?ed\b/, ['CANCELLED']],
    [/\b(being prepared|is preparing|is cooking)\b/, ['ACCEPTED']],
    [/\b(restaurant|kitchen) (has )?accepted\b/, ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']],
    [/\b(food|order) is ready\b/, ['READY']],
  ];
  if (claims.some(([pattern, allowed]) => pattern.test(text) && !allowed.includes(f.status))) return false;
  if (!f.rider_assigned && /\b(rider|driver) (has been|is|was) (assigned|on)\b/.test(text)) return false;
  const allowedNumbers = [f.eta_minutes, d.late_by_minutes].filter((n): n is number => n !== null);
  for (const m of text.matchAll(/(\d+)\s*(?:-\s*\d+\s*)?(?:min|minute)/g)) {
    if (!allowedNumbers.some((n) => Math.abs(n - Number(m[1])) <= 1)) return false;
  }
  return true;
}
