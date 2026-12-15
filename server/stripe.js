// stripe.js - the card rail seam. Verifies a Stripe webhook and maps a paid event to issueLicense.
//
// Nothing here needs a Stripe ACCOUNT to build or test: Stripe's webhook signature is a documented,
// stable HMAC scheme, so verifyStripeSignature is exercised with locally-generated signatures. When
// you wire Stripe live you set two things (see server/README.md): the webhook secret
// (COVEX_STRIPE_WEBHOOK_SECRET) and a Checkout that carries the buyer's wallet address in
// metadata.covex_address. That is the entire integration surface - the issuer is provider-agnostic.
//
// The wallet address is BOUND to the license, so it MUST be collected at checkout and echoed back
// in the event. No address in the event => no license (fail-closed), never a guess.

import crypto from 'node:crypto';

const DEFAULT_TOLERANCE_SECS = 300; // reject events older than this (replay protection), Stripe's default

/**
 * Verify a Stripe-Signature header over the RAW request body.
 * @returns {{ok:boolean, reason:string, timestamp?:number}}
 */
export function verifyStripeSignature(rawBody, sigHeader, secret, nowSec, tolerance = DEFAULT_TOLERANCE_SECS) {
  if (!secret) return { ok: false, reason: 'no webhook secret configured' };
  if (typeof sigHeader !== 'string' || !sigHeader) return { ok: false, reason: 'missing Stripe-Signature header' };
  const parts = Object.fromEntries(sigHeader.split(',').map((kv) => {
    const i = kv.indexOf('=');
    return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
  }));
  const t = Number(parts.t);
  if (!Number.isFinite(t)) return { ok: false, reason: 'signature has no timestamp' };
  if (Math.abs(Number(nowSec) - t) > tolerance) return { ok: false, reason: 'signature timestamp outside tolerance (replay?)' };

  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  // Stripe may send several v1 signatures; accept if any matches, constant-time.
  const provided = sigHeader.split(',').filter((kv) => kv.trim().startsWith('v1=')).map((kv) => kv.trim().slice(3));
  const good = provided.some((sig) => {
    const a = Buffer.from(sig, 'hex'), b = Buffer.from(expected, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
  return good ? { ok: true, reason: 'ok', timestamp: t } : { ok: false, reason: 'signature mismatch' };
}

/** Test/util helper: produce a header the way Stripe would, for a given secret + timestamp. */
export function signStripePayload(rawBody, secret, t) {
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${sig}`;
}

/** The buyer's wallet address, from the event. metadata.covex_address is the contract; some event
 *  types put it on the object, some on client_reference_id - check both, never invent one. */
export function addressFromEvent(event) {
  const obj = event?.data?.object || {};
  return obj?.metadata?.covex_address || obj?.client_reference_id || null;
}

// Events that mean "PRO is paid for another period": the first checkout, and each recurring invoice.
const GRANTING_EVENTS = new Set(['checkout.session.completed', 'invoice.paid', 'invoice.payment_succeeded']);

/**
 * Handle a VERIFIED Stripe event: if it is a granting event with a wallet address, issue a license.
 * @returns {{handled:boolean, reason:string, address?:string, token?:string}}
 */
export function handleStripeEvent(event, issuer) {
  if (!event || typeof event.type !== 'string') return { handled: false, reason: 'not a Stripe event' };
  if (!GRANTING_EVENTS.has(event.type)) return { handled: false, reason: `ignored event type ${event.type}` };
  const address = addressFromEvent(event);
  if (!address) return { handled: false, reason: 'event carries no covex_address (collect it at checkout)' };
  const rec = issuer.issueLicense(address, 'card', event.id || '');
  return { handled: true, reason: 'ok', address, token: rec.token };
}
