// returnUrl.test.js - the one rule behind the wallet's way back to the site: a return URL is only
// believed when its origin is on the exact allowlist, and the answer in the fragment has one shape.
import { describe, it, expect } from 'vitest';
import {
  NONCE_PARAM, REQUEST_MODES, REQUEST_PARAM, RETURN_PARAM,
  buildReturnTarget, buildWalletRequestUrl, isNonce, parseReturnHash, readRequestParams, validateReturnUrl,
} from '../returnUrl.js';

const SITE = 'https://covex.studio';
const ALLOW = [SITE, 'https://www.covex.studio'];
const NONCE = 'a'.repeat(32);
const ADDR = `kaspa:q${'p'.repeat(60)}`;

describe('validateReturnUrl (open redirect guard)', () => {
  it('keeps a page on an allowed origin, path, query and fragment included', () => {
    expect(validateReturnUrl(`${SITE}/c/chess?tab=2#board`, ALLOW)).toBe(`${SITE}/c/chess?tab=2#board`);
    expect(validateReturnUrl('https://WWW.covex.studio/build', ALLOW)).toBe('https://www.covex.studio/build');
  });

  it.each([
    ['another host', 'https://evil.example/'],
    ['a host that ends with the allowed one', 'https://evil-covex.studio/'],
    ['an allowed host as a subdomain prefix', 'https://covex.studio.evil.example/'],
    ['credentials naming the allowed host', 'https://covex.studio@evil.example/'],
    ['a backslash trick', 'https://evil.example\\@covex.studio/'],
    ['a protocol relative url', '//covex.studio/'],
    ['a javascript url', 'javascript:alert(1)'],
    ['a data url', 'data:text/html,hi'],
    ['http for an https only list', 'http://covex.studio/'],
    ['another port', 'https://covex.studio:8443/'],
    ['a tab inside the host', 'https://cov\tex.studio/'],
    ['a newline', `${SITE}/\nhttps://evil.example`],
    ['leading space', ` ${SITE}/`],
    ['a relative path', '/build'],
    ['an empty string', ''],
    ['a non string', 42],
  ])('refuses %s', (_name, value) => {
    expect(validateReturnUrl(value, ALLOW)).toBeNull();
  });

  it('refuses everything when there is no allowlist', () => {
    expect(validateReturnUrl(`${SITE}/`, [])).toBeNull();
    expect(validateReturnUrl(`${SITE}/`, undefined)).toBeNull();
  });

  it('refuses an oversized url', () => {
    expect(validateReturnUrl(`${SITE}/${'a'.repeat(3000)}`, ALLOW)).toBeNull();
  });

  it('only accepts http for a loopback origin that is on the list', () => {
    expect(validateReturnUrl('http://localhost:4173/x', ['http://localhost:4173'])).toBe('http://localhost:4173/x');
    expect(validateReturnUrl('http://localhost:4173/x', ALLOW)).toBeNull();
  });
});

describe('readRequestParams', () => {
  const popup = `?${REQUEST_PARAM}=popup&${RETURN_PARAM}=${encodeURIComponent(`${SITE}/build`)}`;
  it('is null for an ordinary visit to the wallet', () => {
    expect(readRequestParams('', ALLOW)).toBeNull();
    expect(readRequestParams('?x=1', ALLOW)).toBeNull();
    expect(readRequestParams('?covexReq=bogus', ALLOW)).toBeNull();
  });
  it('reads a popup request with its return page', () => {
    expect(readRequestParams(popup, ALLOW)).toEqual({
      mode: 'popup', returnUrl: `${SITE}/build`, nonce: null, siteOrigin: SITE,
    });
  });
  it('drops a bad return url but still serves a popup request', () => {
    const p = readRequestParams(`?${REQUEST_PARAM}=popup&${RETURN_PARAM}=${encodeURIComponent('https://evil.example/')}`, ALLOW);
    expect(p.mode).toBe('popup');
    expect(p.returnUrl).toBeNull();
    expect(p.siteOrigin).toBe('');
  });
  it('needs a valid return url AND a nonce for a redirect request', () => {
    const good = `?${REQUEST_PARAM}=redirect&${RETURN_PARAM}=${encodeURIComponent(`${SITE}/x`)}&${NONCE_PARAM}=${NONCE}`;
    expect(readRequestParams(good, ALLOW).mode).toBe('redirect');
    expect(readRequestParams(good.replace(NONCE, 'short'), ALLOW)).toBeNull();
    expect(readRequestParams(good.replace(encodeURIComponent(`${SITE}/x`), encodeURIComponent('https://evil.example/')), ALLOW)).toBeNull();
    expect(readRequestParams(`?${REQUEST_PARAM}=redirect&${NONCE_PARAM}=${NONCE}`, ALLOW)).toBeNull();
  });
});

describe('buildWalletRequestUrl and the answer fragment', () => {
  it('puts the request parameters on the wallet address', () => {
    const url = new URL(buildWalletRequestUrl('https://wallet.covex.studio/', { mode: REQUEST_MODES.REDIRECT, returnUrl: `${SITE}/a?b=1#c`, nonce: NONCE }));
    expect(url.origin).toBe('https://wallet.covex.studio');
    expect(url.searchParams.get(REQUEST_PARAM)).toBe('redirect');
    expect(url.searchParams.get(RETURN_PARAM)).toBe(`${SITE}/a?b=1#c`);
    expect(url.searchParams.get(NONCE_PARAM)).toBe(NONCE);
  });
  it('adds nothing for an unknown mode', () => {
    expect(buildWalletRequestUrl('https://wallet.covex.studio/', { mode: 'x' })).toBe('https://wallet.covex.studio/');
  });
  it('round trips an approve and a decline through the fragment', () => {
    const ok = buildReturnTarget(`${SITE}/c/chess?tab=2#board`, { status: 'ok', nonce: NONCE, address: ADDR });
    expect(new URL(ok).pathname + new URL(ok).search).toBe('/c/chess?tab=2');
    expect(parseReturnHash(new URL(ok).hash)).toEqual({ status: 'ok', nonce: NONCE, address: ADDR });
    const no = buildReturnTarget(`${SITE}/c/chess`, { status: 'no', nonce: NONCE });
    expect(parseReturnHash(new URL(no).hash)).toEqual({ status: 'no', nonce: NONCE, address: null });
  });
  it('turns an approve with a malformed address into a decline', () => {
    const t = buildReturnTarget(`${SITE}/`, { status: 'ok', nonce: NONCE, address: 'not-an-address' });
    expect(parseReturnHash(new URL(t).hash).status).toBe('no');
  });
  it('parses strictly', () => {
    expect(parseReturnHash('')).toBeNull();
    expect(parseReturnHash('#covexw=ok.short.' + ADDR)).toBeNull();
    expect(parseReturnHash(`#covexw=ok.${NONCE}`)).toBeNull();
    expect(parseReturnHash(`#covexw=no.${NONCE}.${ADDR}`)).toBeNull();
    expect(parseReturnHash(`#covexw=maybe.${NONCE}`)).toBeNull();
    expect(parseReturnHash(`#other=ok.${NONCE}.${ADDR}`)).toBeNull();
    expect(isNonce(NONCE)).toBe(true);
    expect(isNonce(NONCE.toUpperCase())).toBe(false);
  });
});
