import { describe, it, expect, vi } from 'vitest';
import {
  broadcastEndpoints,
  broadcastTransaction,
  carriesPayload,
  NOTE_RELAY_PATH,
  PUBLIC_REST_BROADCAST_URL,
  sameOriginRelayPath,
  transactionIdFor,
} from '../broadcast.js';

// the public indexer drops `payload`, so a note transaction must only go to the
// Covex relay. Plain transactions keep the existing order exactly.
// Independent test payments must not reuse a reserved input.
let nextCoin = 0;
const tx = (payload) => ({
  transaction: {
    version: 0,
    inputs: [{
      previousOutpoint: { transactionId: 'ab'.repeat(32), index: nextCoin++ },
      signatureScript: '41' + '00'.repeat(65),
      sequence: 0,
      sigOpCount: 1,
    }],
    outputs: [{ amount: 1000, scriptPublicKey: { version: 0, scriptPublicKey: '20' + '11'.repeat(32) + 'ac' } }],
    lockTime: 0,
    subnetworkId: '00'.repeat(20),
    ...(payload !== undefined ? { payload } : {}),
  },
  allowOrphan: false,
});

const ok = (id) => ({ ok: true, status: 200, text: async () => JSON.stringify({ transactionId: id }) });
const status = (code, body = 'x') => ({ ok: false, status: code, text: async () => body });

describe('broadcast of a transaction with a note', () => {
  it('detects a payload', () => {
    expect(carriesPayload(tx())).toBe(false);
    expect(carriesPayload(tx(''))).toBe(false);
    expect(carriesPayload(tx('636f766578'))).toBe(true);
  });

  it('keeps the plain order and never sends a note to the public path', () => {
    expect(broadcastEndpoints({ apiBase: '/api' })).toEqual(['/api/broadcast', PUBLIC_REST_BROADCAST_URL]);
    expect(broadcastEndpoints({ apiBase: null })).toEqual([PUBLIC_REST_BROADCAST_URL]);
    expect(broadcastEndpoints({ apiBase: '/api', payload: true })).toEqual(['/api/broadcast']);
    expect(broadcastEndpoints({ apiBase: null, payload: true })).toEqual([]);
    expect(broadcastEndpoints({ endpoints: ['/x', PUBLIC_REST_BROADCAST_URL], payload: true })).toEqual(['/x']);
  });

  it('submits a note transaction to the relay and never to the public indexer', async () => {
    const t = tx('636f766578');
    const id = transactionIdFor(t);
    const fetchImpl = vi.fn(async (url) => (url === `/api${NOTE_RELAY_PATH}` ? ok(id) : status(500)));
    await expect(broadcastTransaction(t, { apiBase: '/api', relayPath: NOTE_RELAY_PATH, fetchImpl })).resolves.toBe(id);
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([`/api${NOTE_RELAY_PATH}`]);
  });

  it('preselects the site relay when running on the site', async () => {
    const t = tx('636f766578');
    const id = transactionIdFor(t);
    const fetchImpl = vi.fn(async (url) => (url === '/api/broadcast' ? ok(id) : status(404)));
    await expect(broadcastTransaction(t, { apiBase: '/api', fetchImpl })).resolves.toBe(id);
    expect(fetchImpl.mock.calls.map((c) => c[0])).not.toContain(PUBLIC_REST_BROADCAST_URL);
  });

  it('distinguishes a missing reply from no relay configured at all', async () => {
    const fetchImpl = vi.fn(async () => status(404));
    await expect(broadcastTransaction(tx('636f766578'), { apiBase: '/api', fetchImpl }))
      .rejects.toMatchObject({outcomeUnknown:true});
    await expect(broadcastTransaction(tx('636f766578'), { apiBase: null, fetchImpl }))
      .rejects.toThrow(/needs the Covex relay/);
    expect(fetchImpl.mock.calls.map((c) => c[0])).not.toContain(PUBLIC_REST_BROADCAST_URL);
  });

  it('can select the public path for a plain payment before submission', async () => {
    const t = tx();
    const id = transactionIdFor(t);
    const fetchImpl = vi.fn(async (url) => (url === PUBLIC_REST_BROADCAST_URL ? ok(id) : status(404)));
    await expect(broadcastTransaction(t, { apiBase: null, fetchImpl })).resolves.toBe(id);
    expect(fetchImpl.mock.calls.map(c=>c[0])).toEqual([PUBLIC_REST_BROADCAST_URL]);
  });

  // wallet.covex.studio has no /api/broadcast (its /api/ is the PRO service),
  // so the first request of a plain send was a 404. On the wallet host the note relay is asked
  // for every transaction without a preliminary failed request.
  it('asks the wallet host relay first, so a plain send never starts with a 404', async () => {
    expect(sameOriginRelayPath('wallet.covex.studio')).toBe(NOTE_RELAY_PATH);
    expect(sameOriginRelayPath('covex.studio')).toBe(null);
    expect(sameOriginRelayPath(undefined)).toBe(null);
    expect(broadcastEndpoints({ apiBase: '/api', relayPath: NOTE_RELAY_PATH })).toEqual([`/api${NOTE_RELAY_PATH}`, PUBLIC_REST_BROADCAST_URL]);
    expect(broadcastEndpoints({ apiBase: '/api', relayPath: NOTE_RELAY_PATH, payload: true })).toEqual([`/api${NOTE_RELAY_PATH}`]);
    const t = tx();
    const id = transactionIdFor(t);
    const fetchImpl = vi.fn(async (url) => (url === `/api${NOTE_RELAY_PATH}` ? ok(id) : status(404)));
    await expect(broadcastTransaction(t, { apiBase: '/api', relayPath: NOTE_RELAY_PATH, fetchImpl })).resolves.toBe(id);
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([`/api${NOTE_RELAY_PATH}`]);
  });

  it('picks the wallet host relay from the page location', () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
    try {
      Object.defineProperty(globalThis, 'location', { value: { protocol: 'https:', hostname: 'wallet.covex.studio' }, configurable: true });
      expect(broadcastEndpoints()).toEqual([`/api${NOTE_RELAY_PATH}`, PUBLIC_REST_BROADCAST_URL]);
      expect(broadcastEndpoints({ payload: true })).toEqual([`/api${NOTE_RELAY_PATH}`]);
      Object.defineProperty(globalThis, 'location', { value: { protocol: 'https:', hostname: 'covex.studio' }, configurable: true });
      expect(broadcastEndpoints()).toEqual(['/api/broadcast', PUBLIC_REST_BROADCAST_URL]);
    } finally {
      if (saved) Object.defineProperty(globalThis, 'location', saved); else delete globalThis.location;
    }
  });
});
