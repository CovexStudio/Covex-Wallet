import { describe, expect, it } from 'vitest';
import { makeHostedResponse, makeHostedError, hostedEnvelopeDefect } from '../protocol.js';
import { makeUrlResponse, isUrlResponse, parseUrlReturnHash } from '../returnUrl.js';

const nonce = 'a'.repeat(32);
const id = 'request-1';
const result = 'ab'.repeat(32);
const hosted = makeHostedResponse(id, result);
const url = makeUrlResponse({ nonce, id, ok: true, result });

describe('hosted reply verdicts', () => {
  it.each([
    {error:'declined'}, {success:false}, {network:'testnet'}, {cancelled:true}, {accepted:false},
    {outcomeUnknown:true}, {txid:'cd'.repeat(32)}, {account:'unrelated'}, {recipient:'elsewhere'},
  ])('does not accept an additional claim on a success response %j', patch => {
    expect(hostedEnvelopeDefect({ ...hosted, ...patch })).toEqual(expect.any(String));
    expect(isUrlResponse({ ...url, ...patch }, nonce)).toBe(false);
  });
  it('accepts the exact original envelopes and declines conflicting error results', () => {
    expect(hostedEnvelopeDefect(hosted)).toBeNull();
    expect(isUrlResponse(url, nonce)).toBe(true);
    const error = new Error('Rejected');
    const decline = makeHostedError(id, error);
    const cancel = makeUrlResponse({ nonce, id, ok:false, error });
    expect(hostedEnvelopeDefect(decline)).toBeNull();
    expect(isUrlResponse(cancel, nonce)).toBe(true);
    expect(hostedEnvelopeDefect({ ...decline, result })).toEqual(expect.any(String));
    expect(isUrlResponse({ ...cancel, result }, nonce)).toBe(false);
  });
  it('rejects a repeated verdict in a returned URL even when the last value is successful', () => {
    const conflicting = '{"o\\u006b":false,' + JSON.stringify(url).slice(1);
    const encoded = btoa(conflicting).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    expect(parseUrlReturnHash('#covexr=' + encoded)).toBeNull();
  });
  it('requires an explicit boolean result and a usable response id', () => {
    expect(isUrlResponse({ ...url, id:'' }, nonce)).toBe(false);
    expect(() => makeUrlResponse({nonce,id,ok:'false',result})).toThrow();
  });
});
