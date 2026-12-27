import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  broadcastTransaction,
  broadcastEndpoints,
  transactionIdFor,
  PUBLIC_REST_BROADCAST_URL,
  SAME_ORIGIN_API_BASE,
} from '../broadcast.js';

// Select the appropriate route before submission. A missing or ambiguous
// reply from the selected route cannot authorize another POST.
const REST_TX = { transaction: { version: 0, inputs: [], outputs: [] }, allowOrphan: false };
const TXID = transactionIdFor(REST_TX);
const SITE = `${SAME_ORIGIN_API_BASE}/broadcast`;

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

function fakeFetch(plan) {
  const calls = [];
  const impl = vi.fn(async (url) => {
    calls.push(String(url));
    const answer = plan[String(url)];
    if (answer === undefined) throw new Error(`unplanned URL ${url}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  impl.calls = calls;
  return impl;
}

let warn;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

describe('broadcastEndpoints', () => {
  it('computes the consensus TransactionID vector before any network call', () => {
    // Empty v0 uses TransactionID (BLAKE2b). The version-1 vector uses TransactionV1Id (keyed BLAKE3).
    expect(TXID).toBe('2c18d5e59ca8fc4c23d9560da3bf738a8f40935c11c162017fbf2c907b7e665c');
    expect(transactionIdFor({ transaction: {
      version: 1,
      inputs: [{
        previousOutpoint: { transactionId: '00'.repeat(32), index: 2 },
        signatureScript: '0102', sequence: 7, sigOpCount: 5,
      }],
      outputs: [{
        amount: '1564', scriptPublicKey: { version: 7, scriptPublicKey: '0102030405' },
      }],
      lockTime: 0,
      subnetworkId: '00'.repeat(20),
      gas: 0,
      payload: '',
    } })).toBe('f7028b6931c851366212950560e1c4471505508dbd6056946f73c7a182ceae0e');
  });
  it('is the site relay then the public endpoint when an API base is given', () => {
    expect(broadcastEndpoints({ apiBase: '/api' })).toEqual([SITE, PUBLIC_REST_BROADCAST_URL]);
    expect(broadcastEndpoints({ apiBase: 'https://api.example.test/' })).toEqual(['https://api.example.test/broadcast', PUBLIC_REST_BROADCAST_URL]);
  });
  it('is the public endpoint alone when the page has no same-origin API (apiBase null)', () => {
    expect(broadcastEndpoints({ apiBase: null })).toEqual([PUBLIC_REST_BROADCAST_URL]);
  });
  it('a pinned list wins', () => {
    expect(broadcastEndpoints({ endpoints: ['x', null, 'y'] })).toEqual(['x', 'y']);
  });
  it('a page that is not http(s) (this node test, or a browser extension) has no same-origin API by default', () => {
    // Under node there is no location at all; the extension has a chrome-extension: one.
    expect(broadcastEndpoints()).toEqual([PUBLIC_REST_BROADCAST_URL]);
  });
});

describe('broadcastTransaction - a single transport', () => {
  const opts = (fetchImpl) => ({ fetchImpl, apiBase: '/api' });

  it('returns the site relay answer and never touches the public endpoint', async () => {
    const fetchImpl = fakeFetch({ [SITE]: res(200, { transactionId: TXID, tx_id: TXID, success: true }) });
    await expect(broadcastTransaction(REST_TX, opts(fetchImpl))).resolves.toBe(TXID);
    expect(fetchImpl.calls).toEqual([SITE]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not send again when the site reports a node disconnect', async () => {
    const fetchImpl = fakeFetch({ [SITE]: res(503, { error: 'the node is not connected' }), [PUBLIC_REST_BROADCAST_URL]: res(200, { transactionId: TXID }) });
    await expect(broadcastTransaction(REST_TX, opts(fetchImpl))).rejects.toMatchObject({ outcomeUnknown:true, txid:TXID });
    expect(fetchImpl.calls).toEqual([SITE]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stops after a transport failure or missing relay', async () => {
    const down = fakeFetch({ [SITE]: new TypeError('Failed to fetch'), [PUBLIC_REST_BROADCAST_URL]: res(200, { transactionId: TXID }) });
    await expect(broadcastTransaction(REST_TX, opts(down))).rejects.toMatchObject({ outcomeUnknown: true });
    expect(down.calls).toEqual([SITE]);
    const noApi = fakeFetch({ [SITE]: res(404, 'not found'), [PUBLIC_REST_BROADCAST_URL]: res(200, { transactionId: TXID }) });
    await expect(broadcastTransaction(REST_TX, opts(noApi))).rejects.toMatchObject({ outcomeUnknown:true, txid:TXID });
    expect(noApi.calls).toEqual([SITE]);
  });

  it('a 400 from the site is the node verdict: final, in its own words, no second submission', async () => {
    const fetchImpl = fakeFetch({ [SITE]: res(400, { error: 'Rejected transaction: fee of 1000 is below the minimum' }), [PUBLIC_REST_BROADCAST_URL]: res(200, { transactionId: TXID }) });
    await expect(broadcastTransaction(REST_TX, opts(fetchImpl))).rejects.toThrow(/rejected the transaction \(HTTP 400\).*fee of 1000/);
    expect(fetchImpl.calls).toEqual([SITE]);
  });

  it('a 504 from the site means the outcome is unknown: final, and says to check an explorer', async () => {
    const fetchImpl = fakeFetch({ [SITE]: res(504, { error: 'timed out after 10s waiting for the node' }), [PUBLIC_REST_BROADCAST_URL]: res(200, { transactionId: TXID }) });
    await expect(broadcastTransaction(REST_TX, opts(fetchImpl))).rejects.toThrow(/outcome is UNKNOWN.*explorer/);
    expect(fetchImpl.calls).toEqual([SITE]);
  });

  it('a public rejection is a final node verdict when no earlier POST lost its response', async () => {
    const rejected = fakeFetch({ [SITE]: res(404, 'no relay here'), [PUBLIC_REST_BROADCAST_URL]: res(400, 'orphan') });
    // A missing input does not establish who moved it or whether a retry is safe.
    await expect(broadcastTransaction(REST_TX, {fetchImpl:rejected,apiBase:null})).rejects.toMatchObject({
      nodeVerdict:true, code:'coin_moved', nodeText:'orphan',
      message:'A coin needed for this transaction may no longer be available. Check your transaction history and refresh your balance before continuing.',
    });
    expect(rejected.calls).toEqual([PUBLIC_REST_BROADCAST_URL]);
    const fee = fakeFetch({ [SITE]: res(404, 'no relay here'), [PUBLIC_REST_BROADCAST_URL]: res(400, 'fee too low') });
    await expect(broadcastTransaction(REST_TX, {fetchImpl:fee,apiBase:null})).rejects.toThrow(/HTTP 400.*fee too low/);
  });

  it('keeps the outcome UNKNOWN when a relay answers 5xx after possibly submitting, with no replay', async () => {
    const fetchImpl = fakeFetch({
      [SITE]: res(503, 'relay lost its node response'),
      [PUBLIC_REST_BROADCAST_URL]: res(400, 'already known or orphan'),
    });
    let error;
    try { await broadcastTransaction(REST_TX, opts(fetchImpl)); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(error.message).toMatch(/HTTP 503.*UNKNOWN/i);
    expect(fetchImpl.calls).toEqual([SITE]);
  });

  it('a final transport failure is UNKNOWN with the deterministic txid and blocks blind retry', async () => {
    const allDown = fakeFetch({ [SITE]: new TypeError('Failed to fetch'), [PUBLIC_REST_BROADCAST_URL]: new TypeError('Failed to fetch') });
    let error;
    try { await broadcastTransaction(REST_TX, opts(allDown)); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(error.message).toMatch(/outcome is UNKNOWN.*kaspa\.stream\/transactions\/[a-f0-9]{64} before doing anything else/i);
    expect(allDown.calls).toEqual([SITE]);
  });

  it('a final public 5xx is no verdict and remains UNKNOWN', async () => {
    const fetchImpl = fakeFetch({
      [SITE]: res(404, 'no site relay'),
      [PUBLIC_REST_BROADCAST_URL]: res(503, 'public node unavailable'),
    });
    let error;
    try { await broadcastTransaction(REST_TX, {fetchImpl,apiBase:null}); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(error.message).toMatch(/UNKNOWN/);
  });

  it('keeps the outcome UNKNOWN when the POST lost its response and does not attempt a replay', async () => {
    const fetchImpl = fakeFetch({
      [SITE]: new TypeError('response lost after POST'),
      [PUBLIC_REST_BROADCAST_URL]: res(400, 'already known or orphan'),
    });
    let error;
    try { await broadcastTransaction(REST_TX, opts(fetchImpl)); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(error.message).toMatch(/endpoint lost its response.*UNKNOWN/i);
    expect(fetchImpl.calls).toEqual([SITE]);
  });

  it('an abort after submission starts is UNKNOWN because the POST may have been accepted', async () => {
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    const fetchImpl = fakeFetch({ [SITE]: aborted, [PUBLIC_REST_BROADCAST_URL]: res(200, { transactionId: TXID }) });
    let error;
    try { await broadcastTransaction(REST_TX, opts(fetchImpl)); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ outcomeUnknown: true, txid: TXID, cause: aborted });
    expect(error.message).toMatch(/interrupted.*UNKNOWN/i);
    expect(fetchImpl.calls).toEqual([SITE]);
  });

  it('bounds a fetch that never settles and reports UNKNOWN with the deterministic txid', async () => {
    let observedSignal;
    const fetchImpl = vi.fn((_url, init) => {
      observedSignal = init.signal;
      return new Promise(() => {});
    });
    const started = Date.now();
    let error;
    try {
      await broadcastTransaction(REST_TX, {
        fetchImpl,
        endpoints: [SITE],
        timeoutMs: 10,
      });
    } catch (caught) {
      error = caught;
    }
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(observedSignal.aborted).toBe(true);
    expect(error).toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(error.message).toMatch(/did not return a verdict within 10 milliseconds.*UNKNOWN/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses an unbounded timeout before any network call', async () => {
    const fetchImpl = vi.fn();
    await expect(broadcastTransaction(REST_TX, { fetchImpl, timeoutMs: Infinity }))
      .rejects.toThrow(/timeout must be an integer/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('still refuses a non-mainnet network and a body with no transaction before asking anyone', async () => {
    const fetchImpl = fakeFetch({});
    await expect(broadcastTransaction(REST_TX, { fetchImpl, network: 'testnet-10' })).rejects.toThrow(/mainnet-only/);
    await expect(broadcastTransaction({}, { fetchImpl })).rejects.toThrow(/Nothing to broadcast/);
    expect(fetchImpl.calls).toEqual([]);
  });
});

it('hashes a version-1 transaction with the 2.1 TransactionV1Id scheme', () => {
  // kaspa-consensus-core 2.1 hashing::tx test #10
  expect(transactionIdFor({ transaction: {
    version: 1,
    inputs: [{
      previousOutpoint: {
        transactionId: '59b3d6dc6cdc660c389c3fdb5704c48c598d279cdf1bab54182db586a4c95dd5',
        index: 2,
      },
      signatureScript: '0102',
      sequence: 7,
      sigOpCount: 5,
    }],
    outputs: [{
      amount: 1564,
      scriptPublicKey: { version: 7, scriptPublicKey: '0102030405' },
    }],
    lockTime: 54,
    subnetworkId: '0200000000000000000000000000000000000000',
    gas: 3,
    payload: '010203',
  } })).toBe('a08a500b21be3e692c080b14e399fcfa2cfa01b25c08f2f8e7414d1c116e8d18');
});

it('includes a version-1 output binding in the transaction id', () => {
  const base = {
    version: 1,
    inputs: [{
      previousOutpoint: { transactionId: '11'.repeat(32), index: 0 },
      signatureScript: '',
      sequence: 0,
      computeBudget: 14,
    }],
    outputs: [{
      amount: 10000000,
      scriptPublicKey: { version: 0, scriptPublicKey: 'aa' },
    }],
    lockTime: 0,
    payload: '',
  };
  const unbound = transactionIdFor({ transaction: base });
  const bound = transactionIdFor({ transaction: {
    ...base,
    outputs: [{
      ...base.outputs[0],
      covenant: { authorizingInput: 0, covenantId: 'ab'.repeat(32) },
    }],
  } });
  expect(unbound).toMatch(/^[0-9a-f]{64}$/);
  expect(bound).toMatch(/^[0-9a-f]{64}$/);
  expect(bound).not.toBe(unbound);
});


describe('one transport and explicit evidence after dispatch', () => {
  it.each([
    [200, {transactionId: TXID, txid: '00'.repeat(32)}],
    [200, '{"transactionId":"wrong","transactionId":"'+TXID+'"}'],
    [200, '{"accepted":false,"acc\\u0065pted":true,"transactionId":"'+TXID+'"}'],
    [200, {transactionId: TXID, isAccepted:false}],
    [200, {transactionId: TXID, checkOnly:true}],
    [400, '{"error":"Fee too low","submitted":true,"submitted":false}'],
    [400, {error:'Fee too low',isAccepted:true}],
    [200, {transactionId: TXID, transactionID:'00'.repeat(32)}],
    [200, {transactionId: TXID, outcome:'unknown'}],
    [200, {transactionId: TXID, message:'rejected'}],
    [200, {transactionId: TXID, outcomeUnknown: true}],
    [200, {transactionId: TXID, ok: false}],
    [200, {transactionId: TXID, accepted: 'false'}],
    [200, {transactionId: TXID, status: 'failed'}],
    [202, {transactionId: TXID}],
    [400, {error: 'Rejected transaction: already in mempool'}],
    [400, {error: 'Already known'}],
    [400, {error: 'Fee too low', submitted: true}],
    [400, {error: 'Fee too low', transactionId: TXID}],
    [404, {accepted: true, transactionId: TXID}],
    [405, 'Bad gateway'],
    [503, {submitted: true, error: 'the node is not connected'}],
  ])('keeps contradictory HTTP %i reply %# unresolved', async (status, data) => {
    const fetchImpl = fakeFetch({[SITE]: res(status, data), [PUBLIC_REST_BROADCAST_URL]: res(200,{transactionId:TXID})});
    await expect(broadcastTransaction(REST_TX, {fetchImpl, apiBase:'/api'}))
      .rejects.toMatchObject({outcomeUnknown:true, txid: TXID});
    expect(fetchImpl.calls).toEqual([SITE]);
  });

  it('prevents redirects from replaying the POST to another destination', async () => {
    const fetchImpl = fakeFetch({[SITE]:res(200,{transactionId:TXID})});
    await expect(broadcastTransaction(REST_TX,{fetchImpl,apiBase:'/api'})).resolves.toBe(TXID);
    expect(fetchImpl.mock.calls[0][1].redirect).toBe('error');
  });
});

describe('a proxy or inconsistent refusal cannot release a payment',()=>{
  it.each([
    '<html><title>fee too low</title></html>',
    'Accepted previously. Fee too low on next request.',
    'Rejected transaction: accepted previously',
    'Rejected transaction: timed out',
    'Rejected transaction: lost connection to node',
    {error:'Fee too low',rejected:false},
    {error:'Fee too low',reason:'already accepted'},
    {error:'Fee too low',message:'outcome uncertain'},
    {error:'Fee too low',outcome:'unknown'},
    {error:'Fee too low',transactionID:TXID},
    {submitted:false,error:{message:'unreadable'}},
    {submitted:false,error:'appeared accepted'},
  ])('keeps response %# inconclusive and sends exactly once',async body=>{
    const fetchImpl=fakeFetch({[PUBLIC_REST_BROADCAST_URL]:res(400,body)});
    await expect(broadcastTransaction(REST_TX,{fetchImpl,apiBase:null}))
      .rejects.toMatchObject({outcomeUnknown:true,txid:TXID});
    expect(fetchImpl.calls).toEqual([PUBLIC_REST_BROADCAST_URL]);
  });
  it.each([
    {error:'Rejected transaction: bad signature',success:false,tx_id:null},
    {error:'Fee too low',rejected:true,accepted:false},
    {error:'No transaction submitted.',submitted:false},
  ])('preserves explicit rejection %#',async body=>{
    const fetchImpl=fakeFetch({[SITE]:res(400,body)});
    await expect(broadcastTransaction(REST_TX,{fetchImpl,apiBase:'/api'})).rejects.toMatchObject({nodeVerdict:true});
    expect(fetchImpl.calls).toEqual([SITE]);
  });
});
