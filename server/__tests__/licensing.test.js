// licensing.test.js - the licensing service must mint licenses the WALLET accepts, refuse to issue
// without a key, and reject forged/replayed Stripe webhooks. The service and the wallet verifier
// share entitlement.js, so a green roundtrip here is a real end-to-end proof, not a mock.

import { describe, it, expect, beforeEach } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import { createIssuer } from '../issuer.js';
import { makeHandler } from '../index.js';
import { verifyStripeSignature, signStripePayload, handleStripeEvent } from '../stripe.js';
import { verifyLicense, _internals } from '../../src/core/entitlement.js';

const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
const PRIV = toHex(ed25519.utils.randomPrivateKey());
const PUB = toHex(ed25519.getPublicKey(_internals.hexToBytes(PRIV)));
const ADDR = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';

let storePath;
beforeEach(() => {
  storePath = path.join(os.tmpdir(), `covex-pro-${Date.now()}-${Math.random().toString(36).slice(2)}`, 'lic.json');
});
function issuer(extra = {}) {
  return createIssuer({ signingKeyHex: PRIV, storePath, unlockDays: 30, ...extra });
}

describe('issuer', () => {
  it('mints a license the wallet verifier accepts, bound to the paid address', () => {
    const nowSec = 1_800_000_000;
    const iss = issuer({ now: () => nowSec * 1000 });
    const rec = iss.issueLicense(ADDR, 'card', 'evt_123');
    const v = verifyLicense(rec.token, nowSec, PUB);
    expect(v.ok).toBe(true);
    expect(v.addr).toBe(ADDR);
    expect(v.rail).toBe('card');
    expect(rec.until).toBe(nowSec + 30 * 86400);
  });

  it('is FAIL-CLOSED with no signing key', () => {
    const iss = createIssuer({ signingKeyHex: '', storePath });
    expect(iss.configured()).toBe(false);
    expect(() => iss.issueLicense(ADDR, 'card')).toThrow(/no signing key/i);
  });

  it('refuses a non-kaspa address', () => {
    expect(() => issuer().issueLicense('not-an-address', 'card')).toThrow(/kaspa:/);
  });

  it('stacks time on repeat payment instead of shortening it', () => {
    let t = 1_800_000_000;
    const iss = issuer({ now: () => t * 1000 });
    const first = iss.issueLicense(ADDR, 'card');
    t += 5 * 86400; // 5 days later, pay again
    const second = iss.issueLicense(ADDR, 'card');
    expect(second.until).toBe(first.until + 30 * 86400); // extended from the old expiry, not reset
  });
});

describe('stripe signature', () => {
  const SECRET = 'whsec_test_secret';
  const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });

  it('accepts a correctly-signed, fresh event', () => {
    const nowSec = 1_800_000_000;
    const header = signStripePayload(body, SECRET, nowSec);
    expect(verifyStripeSignature(body, header, SECRET, nowSec).ok).toBe(true);
  });

  it('rejects the wrong secret', () => {
    const nowSec = 1_800_000_000;
    const header = signStripePayload(body, SECRET, nowSec);
    expect(verifyStripeSignature(body, header, 'whsec_wrong', nowSec).ok).toBe(false);
  });

  it('rejects a tampered body', () => {
    const nowSec = 1_800_000_000;
    const header = signStripePayload(body, SECRET, nowSec);
    expect(verifyStripeSignature(body + 'x', header, SECRET, nowSec).ok).toBe(false);
  });

  it('rejects a stale timestamp (replay)', () => {
    const signedAt = 1_800_000_000;
    const header = signStripePayload(body, SECRET, signedAt);
    expect(verifyStripeSignature(body, header, SECRET, signedAt + 3600).ok).toBe(false);
  });

  it('handleStripeEvent needs a covex_address and a granting type', () => {
    const iss = issuer();
    expect(handleStripeEvent({ id: 'e', type: 'checkout.session.completed', data: { object: {} } }, iss).handled).toBe(false);
    expect(handleStripeEvent({ id: 'e', type: 'customer.created', data: { object: { metadata: { covex_address: ADDR } } } }, iss).handled).toBe(false);
    const ok = handleStripeEvent({ id: 'e', type: 'checkout.session.completed', data: { object: { metadata: { covex_address: ADDR } } } }, iss);
    expect(ok.handled).toBe(true);
    expect(ok.address).toBe(ADDR);
  });
});

describe('http service end-to-end', () => {
  let server, base;
  async function listen(deps) {
    server = http.createServer(makeHandler(deps));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }

  it('healthz reports configured', async () => {
    await listen({ issuer: issuer() });
    const r = await fetch(`${base}/api/healthz`);
    expect(r.status).toBe(200);
    expect((await r.json()).configured).toBe(true);
    server.close();
  });

  it('a signed Stripe checkout issues a license the wallet can then fetch and verify', async () => {
    const nowSec = 1_800_000_000;
    const iss = issuer({ now: () => nowSec * 1000 });
    const SECRET = 'whsec_e2e';
    await listen({ issuer: iss, stripeSecret: SECRET, now: () => nowSec * 1000 });

    const body = JSON.stringify({ id: 'evt_e2e', type: 'checkout.session.completed', data: { object: { metadata: { covex_address: ADDR } } } });
    const wh = await fetch(`${base}/api/pro/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': signStripePayload(body, SECRET, nowSec), 'content-type': 'application/json' },
      body,
    });
    expect(wh.status).toBe(200);
    expect((await wh.json()).handled).toBe(true);

    const lr = await fetch(`${base}/api/license?address=${encodeURIComponent(ADDR)}`);
    expect(lr.status).toBe(200);
    const { token } = await lr.json();
    expect(verifyLicense(token, nowSec, PUB).ok).toBe(true);
    server.close();
  });

  it('rejects an unsigned Stripe webhook', async () => {
    await listen({ issuer: issuer(), stripeSecret: 'whsec_x' });
    const body = JSON.stringify({ id: 'e', type: 'checkout.session.completed', data: { object: { metadata: { covex_address: ADDR } } } });
    const r = await fetch(`${base}/api/pro/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(r.status).toBe(400);
    server.close();
  });

  it('internal grant needs the shared secret, then issues (the on-chain rail seam)', async () => {
    const SECRET = 'internal_top_secret';
    await listen({ issuer: issuer(), internalSecret: SECRET });

    const noauth = await fetch(`${base}/api/pro/internal/grant`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: ADDR }),
    });
    expect(noauth.status).toBe(401);

    const ok = await fetch(`${base}/api/pro/internal/grant`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-covex-internal': SECRET },
      body: JSON.stringify({ address: ADDR, reference: 'txid_abc' }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).granted).toBe(true);
    server.close();
  });

  it('unknown address is a 404', async () => {
    await listen({ issuer: issuer() });
    const r = await fetch(`${base}/api/license?address=${encodeURIComponent('kaspa:qqunknown')}`);
    expect(r.status).toBe(404);
    server.close();
  });

  it('healthz reports testMode', async () => {
    await listen({ issuer: issuer(), testMode: true });
    expect((await (await fetch(`${base}/api/healthz`)).json()).testMode).toBe(true);
    server.close();
    await listen({ issuer: issuer() });
    expect((await (await fetch(`${base}/api/healthz`)).json()).testMode).toBe(false);
    server.close();
  });

  it('TEST checkout mints a wallet-valid license when test mode is ON', async () => {
    const nowSec = 1_800_000_000;
    await listen({ issuer: issuer({ now: () => nowSec * 1000 }), testMode: true });
    const r = await fetch(`${base}/api/pro/test/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: ADDR }),
    });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.test).toBe(true);
    expect(verifyLicense(body.token, nowSec, PUB).ok).toBe(true);
    server.close();
  });

  it('TEST checkout does not exist when test mode is OFF (404, no free PRO in production)', async () => {
    await listen({ issuer: issuer() }); // testMode omitted = off
    const r = await fetch(`${base}/api/pro/test/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: ADDR }),
    });
    expect(r.status).toBe(404);
    server.close();
  });
});
