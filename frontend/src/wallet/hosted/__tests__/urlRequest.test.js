import { describe, it, expect } from 'vitest';
import { buildUrlRequestUrl, readUrlRequest, makeUrlResponse, isUrlResponse, buildUrlReturnTarget, parseUrlReturnHash, isUrlRequestType } from '../returnUrl.js';

const NONCE = 'a'.repeat(32);

describe('signature request carried in the wallet URL', () => {
  it('only signature types travel in the URL', () => {
    expect(isUrlRequestType('covex.page.signPskt')).toBe(true);
    expect(isUrlRequestType('covex.page.signMessage')).toBe(true);
    expect(isUrlRequestType('covex.page.requestAccounts')).toBe(false);
  });

  it('round trips a request with unicode text through the fragment', () => {
    const href = buildUrlRequestUrl('https://wallet.covex.studio/', { mode: 'popup', returnUrl: 'https://covex.studio/studio/w/abc?x=1', nonce: NONCE, id: 'r1', type: 'covex.page.signMessage', payload: { message: 'Sign in æøå ✓' } });
    const u = new URL(href);
    expect(u.origin).toBe('https://wallet.covex.studio');
    expect(readUrlRequest(u.hash)).toEqual({ id: 'r1', type: 'covex.page.signMessage', payload: { message: 'Sign in æøå ✓' } });
  });

  it('refuses a request for a type that may not travel in the URL', () => {
    expect(() => buildUrlRequestUrl('https://wallet.covex.studio/', { mode: 'popup', returnUrl: 'https://covex.studio/', nonce: NONCE, id: 'r', type: 'covex.page.requestAccounts', payload: {} })).toThrow();
    expect(readUrlRequest('#covexq=' + btoa(JSON.stringify({ v: 1, type: 'covex.page.requestAccounts', payload: {} })).replace(/=+$/, ''))).toBeNull();
    expect(readUrlRequest('#covexq=@@')).toBeNull();
    expect(readUrlRequest('')).toBeNull();
  });

  it('marks a declined answer as a quiet cancel and keeps an approved result', () => {
    const no = makeUrlResponse({ nonce: NONCE, id: 'r1', ok: false, error: new Error('User declined') });
    expect(no.cancelled).toBe(true);
    const yes = makeUrlResponse({ nonce: NONCE, id: 'r1', ok: true, result: 'sig' });
    expect(isUrlResponse(yes, NONCE)).toBe(true);
    expect(isUrlResponse(yes, 'b'.repeat(32))).toBe(false);
  });

  it('carries the answer back to the exact page in the fragment', () => {
    const res = makeUrlResponse({ nonce: NONCE, id: 'r1', ok: true, result: { signed: true } });
    const target = new URL(buildUrlReturnTarget('https://covex.studio/studio/w/abc?tab=preview', res));
    expect(target.pathname + target.search).toBe('/studio/w/abc?tab=preview');
    expect(parseUrlReturnHash(target.hash)).toEqual(res);
    expect(parseUrlReturnHash('#covexr=bad')).toBeNull();
  });
});
