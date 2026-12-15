// protocol.test.js - the wire contract, and specifically its refusals.
//
// The origin allowlist is the whole trust boundary of the hosted wallet, so most of this file
// is about what it must NOT accept. A suffix match instead of an exact one would accept
// 'https://evil-covex.studio'; that case is pinned below and is the reason isAllowedSiteOrigin
// does not use endsWith.

import { describe, it, expect } from 'vitest';
import {
  HOSTED_KINDS,
  HOSTED_MARKER,
  HOSTED_VERSION,
  errorFromHostedResponse,
  hostedEnvelopeDefect,
  isAllowedSiteOrigin,
  makeHello,
  makeHostedError,
  makeHostedEvent,
  makeHostedRequest,
  makeHostedResponse,
  makeReady,
  normalizeOrigin,
  randomRequestId,
} from '../protocol.js';

describe('normalizeOrigin', () => {
  it('lowercases and drops a trailing slash so equal origins compare equal', () => {
    expect(normalizeOrigin('https://Covex.Studio/')).toBe('https://covex.studio');
  });

  it.each([
    ['an opaque origin', 'null'],
    ['empty', ''],
    ['a non-string', 42],
    ['a path, not an origin', 'https://covex.studio/wallet'],
    ['a query, not an origin', 'https://covex.studio?x=1'],
    ['a non-http scheme', 'file:///etc/passwd'],
  ])('returns empty for %s', (_label, input) => {
    expect(normalizeOrigin(input)).toBe('');
  });
});

// The real allowlist lives in wallet/web/connect.js (see the note in protocol.js); these are
// stand-ins with the same SHAPE, because what is graded here is the matching rule, not the list.
const ALLOW = ['https://covex.studio', 'https://www.covex.studio'];

describe('isAllowedSiteOrigin', () => {
  it('accepts the site origins it is given', () => {
    expect(isAllowedSiteOrigin('https://covex.studio', ALLOW)).toBe(true);
    expect(isAllowedSiteOrigin('https://www.covex.studio', ALLOW)).toBe(true);
  });

  // THE CASE A SUFFIX TEST WOULD FAIL.
  it.each([
    'https://evil-covex.studio',
    'https://covex.studio.evil.com',
    'https://notcovex.studio',
    'http://covex.studio',
    'https://sub.covex.studio',
    'null',
    '',
  ])('rejects %s', (origin) => {
    expect(isAllowedSiteOrigin(origin, ALLOW)).toBe(false);
  });

  // There is no default list on purpose, so a caller that forgets to pass one must refuse
  // everything rather than quietly falling back to something permissive.
  it.each([
    ['an empty allowlist', []],
    ['no allowlist at all', undefined],
    ['a non-array', 'https://covex.studio'],
  ])('fails closed given %s', (_label, allow) => {
    expect(isAllowedSiteOrigin('https://covex.studio', allow)).toBe(false);
  });
});

describe('hostedEnvelopeDefect', () => {
  it('accepts each well-formed envelope', () => {
    expect(hostedEnvelopeDefect(makeHello())).toBeNull();
    expect(hostedEnvelopeDefect(makeReady())).toBeNull();
    expect(hostedEnvelopeDefect(makeHostedRequest('t', {}, 'id1'))).toBeNull();
    expect(hostedEnvelopeDefect(makeHostedResponse('id1', 'ok'))).toBeNull();
    expect(hostedEnvelopeDefect(makeHostedError('id1', new Error('no')))).toBeNull();
    expect(hostedEnvelopeDefect(makeHostedEvent('accountsChanged', []))).toBeNull();
  });

  it.each([
    ['a non-object', 'hello'],
    ['null', null],
    ['a foreign message with no marker', { kind: 'request', id: 'x', type: 'y' }],
    ['a different protocol version', { [HOSTED_MARKER]: HOSTED_VERSION + 1, kind: 'hello' }],
    ['an unknown kind', { [HOSTED_MARKER]: HOSTED_VERSION, kind: 'whatever' }],
    ['a request with no id', { [HOSTED_MARKER]: HOSTED_VERSION, kind: 'request', type: 't' }],
    ['a request with no type', { [HOSTED_MARKER]: HOSTED_VERSION, kind: 'request', id: 'i' }],
    ['a response with no ok flag', { [HOSTED_MARKER]: HOSTED_VERSION, kind: 'response', id: 'i' }],
    ['a failed response with no error', { [HOSTED_MARKER]: HOSTED_VERSION, kind: 'response', id: 'i', ok: false }],
    ['an event with no name', { [HOSTED_MARKER]: HOSTED_VERSION, kind: 'event' }],
  ])('rejects %s', (_label, msg) => {
    expect(hostedEnvelopeDefect(msg)).toEqual(expect.any(String));
  });

  it('enforces an expected kind when one is given', () => {
    expect(hostedEnvelopeDefect(makeHello(), { kind: HOSTED_KINDS.READY })).toMatch(/expected kind ready/);
    expect(hostedEnvelopeDefect(makeReady(), { kind: HOSTED_KINDS.READY })).toBeNull();
  });

  it('a page cannot smuggle a non-object payload past the request check', () => {
    const msg = { ...makeHostedRequest('t', {}, 'i'), payload: 'not an object' };
    expect(hostedEnvelopeDefect(msg)).toMatch(/payload must be an object/);
  });

  it('round trips only bounded UNKNOWN recovery metadata', () => {
    const txid = 'ab'.repeat(32);
    const source = Object.assign(new Error('node response lost'), {
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
      txid: txid.toUpperCase(),
      cause: new Error('wallet internal'),
      stack: 'secret stack',
    });
    const response = makeHostedError('unknown-1', source);
    expect(response).toEqual({
      [HOSTED_MARKER]: HOSTED_VERSION,
      kind: HOSTED_KINDS.RESPONSE,
      id: 'unknown-1',
      ok: false,
      error: 'node response lost',
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
      txid,
    });
    expect(hostedEnvelopeDefect(response)).toBeNull();
    expect(errorFromHostedResponse(response)).toMatchObject({
      message: 'node response lost',
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
      txid,
    });
  });

  it('round trips only a literal accepted receipt with a validated transaction id', () => {
    const txid = 'cd'.repeat(32);
    const source = Object.assign(new Error('saved receipt requires review'), {
      acceptedReceipt: true,
      txid: txid.toUpperCase(),
      signedBody: 'must not cross origins',
    });
    const response = makeHostedError('receipt-1', source);
    expect(response).toEqual({
      [HOSTED_MARKER]: HOSTED_VERSION,
      kind: HOSTED_KINDS.RESPONSE,
      id: 'receipt-1',
      ok: false,
      error: 'saved receipt requires review',
      acceptedReceipt: true,
      txid,
    });
    expect(hostedEnvelopeDefect(response)).toBeNull();
    expect(errorFromHostedResponse(response)).toMatchObject({
      message: 'saved receipt requires review',
      acceptedReceipt: true,
      txid,
    });
  });

  it.each([
    ['false UNKNOWN metadata', { outcomeUnknown: false }],
    ['signature UNKNOWN without UNKNOWN', { signatureOutcomeUnknown: true }],
    ['false accepted receipt metadata', { acceptedReceipt: false }],
    ['an accepted receipt without a txid', { acceptedReceipt: true }],
    ['an accepted receipt marked UNKNOWN', { acceptedReceipt: true, outcomeUnknown: true, txid: 'ab'.repeat(32) }],
    ['an invalid txid', { outcomeUnknown: true, txid: 'not-a-txid' }],
    ['failure metadata on success', { outcomeUnknown: true, ok: true, result: 'ok' }],
  ])('rejects %s', (_label, patch) => {
    const base = makeHostedError('invalid-metadata', new Error('failed'));
    expect(hostedEnvelopeDefect({ ...base, ...patch })).toEqual(expect.any(String));
  });
});

describe('randomRequestId', () => {
  it('is unguessable and distinct per call', () => {
    const ids = new Set(Array.from({ length: 200 }, () => randomRequestId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^covexh-[0-9a-f]{32}$/);
  });
});
