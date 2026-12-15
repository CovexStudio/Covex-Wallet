// sendNote.test.js - the payment note (owner t184u): Covex Wallet writes a short ASCII note into
// the transaction payload so Covex can credit a tier to the address it names. Additive to the
// plain send: with no note the transaction, its fee and its digests are byte identical.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { schnorr } from '@noble/curves/secp256k1';
import {
  buildSendTransaction,
  planSendTransaction,
  signSendTransaction,
  normalizeSendNote,
  sendNotePayloadHex,
  MAX_SEND_NOTE_BYTES,
} from '../sendTx.js';
import { sendFeeSompi } from '../feeMass.js';
import { transactionIdFor } from '../broadcast.js';
import { calcTxSighashHex } from '../../../lib/redeemer/spendSighash.js';
import { mnemonicSeed, deriveKey, entropyMnemonic } from '../derivation.js';
import { createHostedRouter } from '../../hosted/hostedRouter.js';
import { PAGE_MESSAGES, isSendType, interruptedRequestError } from '../../ext/messages.js';
import { createCovexProvider } from '../../ext/providerShape.js';
import { sendWithProvider } from '../../../lib/walletSendAdapters.js';

const FIXTURE_PATH = fileURLToPath(new URL('../../../../../tests/fixtures/wallet-core-send.json', import.meta.url));
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const seed = mnemonicSeed(entropyMnemonic(new Uint8Array(16)));
const sender = deriveKey(seed, 0, 0);
const change = deriveKey(seed, 1, 0);
const TREASURY = 'kaspa:pz5s23pwq579m8g5u74kfpata42da6du6qpkks0ueg407nqa4a0ryr8myctq7';
const NOTE = `covex:tier:v1:BUILDER:${FIXTURE.toAddress}`;

const params = (extra = {}) => ({
  utxos: FIXTURE.utxos.map((u) => ({ txid: u.txid, index: u.index, amountSompi: u.amountSompi })),
  toAddress: FIXTURE.toAddress,
  amountSompi: FIXTURE.amountSompi,
  feeSompi: FIXTURE.feeSompi,
  changeAddress: change.address,
  senderXonlyHex: sender.xonlyHex,
  ...extra,
});

describe('a send with no note is unchanged', () => {
  it('builds the committed fixture byte for byte, with no payload field', () => {
    const built = buildSendTransaction(params());
    expect(built.sighashes).toEqual(FIXTURE.sighashes);
    expect(built.payloadHex).toBeUndefined();
    const { restTransaction } = signSendTransaction(built, sender.privateKey);
    expect('payload' in restTransaction.transaction).toBe(false);
    expect(buildSendTransaction(params({ note: '' })).sighashes).toEqual(FIXTURE.sighashes);
    expect(buildSendTransaction(params({ note: '   ' })).sighashes).toEqual(FIXTURE.sighashes);
  });
  it('keeps the plain send fee', () => {
    expect(sendFeeSompi(1, 2)).toBe(sendFeeSompi(1, 2, null, 0));
  });
});

describe('a send with a note', () => {
  const built = buildSendTransaction(params({ note: NOTE }));
  const hex = Buffer.from(NOTE, 'ascii').toString('hex');

  it('carries the note as the payload and commits to it in every digest', () => {
    expect(built.payloadHex).toBe(hex);
    expect(built.note).toBe(NOTE);
    expect(built.sighashes).not.toEqual(FIXTURE.sighashes);
    built.sighashes.forEach((digest, i) => {
      expect(digest).toBe(calcTxSighashHex({
        version: 0,
        inputs: built.inputs,
        outputs: built.outputs.map((o) => ({ valueSompi: o.valueSompi, scriptVersion: o.version, scriptHex: o.scriptHex })),
        lockTime: 0n,
        payloadHex: hex,
        inputIndex: i,
      }));
    });
  });

  it('signs a transaction whose payload and id include the note', () => {
    const { restTransaction } = signSendTransaction(built, sender.privateKey);
    expect(restTransaction.transaction.payload).toBe(hex);
    const withNote = transactionIdFor(restTransaction);
    const { payload, ...rest } = restTransaction.transaction;
    expect(payload).toBe(hex);
    expect(transactionIdFor({ transaction: rest })).not.toBe(withNote);
    built.sighashes.forEach((digest, i) => {
      const sig = restTransaction.transaction.inputs[i].signatureScript.slice(2, 130);
      expect(schnorr.verify(sig, digest, sender.xonlyHex)).toBe(true);
    });
  });

  it('pays for its bytes in the fee and nothing else', () => {
    const plan = planSendTransaction({ ...params(), feeSompi: undefined, note: NOTE });
    const plain = planSendTransaction({ ...params(), feeSompi: undefined });
    expect(plan.feeSompi).toBeGreaterThanOrEqual(sendFeeSompi(plan.inputs.length, plan.outputs.length, null, hex.length / 2));
    expect(plan.feeSompi).toBeGreaterThan(plain.feeSompi);
    expect(plan.outputs[0].valueSompi).toBe(plain.outputs[0].valueSompi);
  });

  it('accepts only short printable ASCII', () => {
    expect(normalizeSendNote(` ${NOTE} `)).toBe(NOTE);
    expect(sendNotePayloadHex('ab')).toBe('6162');
    expect(() => normalizeSendNote('x'.repeat(MAX_SEND_NOTE_BYTES + 1))).toThrow(/at most/);
    expect(() => normalizeSendNote('caf\u00e9')).toThrow(/ASCII/);
    expect(() => normalizeSendNote('a\nb')).toThrow(/ASCII/);
  });
});

describe('the hosted wallet takes a note only through its own request type', () => {
  function setup() {
    const connected = new Set(['https://covex.studio']);
    const keyring = {
      isConnected: vi.fn(async (o) => connected.has(o)),
      accountsFor: vi.fn(async () => ['kaspa:qtestaddress']),
    };
    const router = createHostedRouter({ keyring, allowedOrigins: ['https://covex.studio'], approvalTimeoutMs: 5000 });
    return router;
  }
  async function parked(router, type, payload) {
    const p = router.handleRequest(type, payload, 'https://covex.studio');
    p.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList().length).toBe(1));
    return router.pendingList()[0];
  }

  it('parks a note send with the note, for the same send approval', async () => {
    const router = setup();
    const item = await parked(router, PAGE_MESSAGES.SEND_KASPA_WITH_NOTE, { toAddress: TREASURY, sompi: '5000000000', note: NOTE });
    expect(item.kind).toBe('send');
    expect(item.payload).toEqual({ toAddress: TREASURY, sompi: '5000000000', note: NOTE });
  });

  it('a plain send never carries a note, whatever the page puts in it', async () => {
    const router = setup();
    const item = await parked(router, PAGE_MESSAGES.SEND_KASPA, { toAddress: TREASURY, sompi: '5000000000', note: NOTE });
    expect(item.payload).toEqual({ toAddress: TREASURY, sompi: '5000000000' });
  });

  it('refuses an empty or invalid note before parking', async () => {
    const router = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.SEND_KASPA_WITH_NOTE, { toAddress: TREASURY, sompi: '1', note: '' }, 'https://covex.studio'))
      .rejects.toThrow(/non-empty note/);
    await expect(router.handleRequest(PAGE_MESSAGES.SEND_KASPA_WITH_NOTE, { toAddress: TREASURY, sompi: '1', note: 'x'.repeat(201) }, 'https://covex.studio'))
      .rejects.toThrow(/at most/);
    expect(router.pendingList()).toEqual([]);
  });

  it('treats a note send as a payment for every outcome rule', () => {
    expect(isSendType(PAGE_MESSAGES.SEND_KASPA_WITH_NOTE)).toBe(true);
    expect(interruptedRequestError(PAGE_MESSAGES.SEND_KASPA_WITH_NOTE, 'x').outcomeUnknown).toBe(true);
  });
});

describe('the site never drops a note', () => {
  it('sends through sendKaspaWithNote with the note', async () => {
    const calls = [];
    const provider = createCovexProvider(async (type, payload) => { calls.push([type, payload]); return 'ab'.repeat(32); });
    const res = await sendWithProvider(provider, 'InApp', TREASURY, 5000000000n, { note: NOTE });
    expect(res).toEqual({ sent: true, txid: 'ab'.repeat(32) });
    expect(calls).toEqual([[PAGE_MESSAGES.SEND_KASPA_WITH_NOTE, { toAddress: TREASURY, sompi: '5000000000', note: NOTE }]]);
  });

  it('refuses, before anything is signed, on a wallet that cannot write a note', async () => {
    const sendKaspa = vi.fn(async () => 'cd'.repeat(32));
    await expect(sendWithProvider({ sendKaspa }, 'KasWare', TREASURY, 5000000000n, { note: NOTE }))
      .rejects.toMatchObject({ noteUnsupported: true });
    expect(sendKaspa).not.toHaveBeenCalled();
  });

  it('a send with no note still uses the plain sendKaspa', async () => {
    const sendKaspa = vi.fn(async () => 'cd'.repeat(32));
    await sendWithProvider({ sendKaspa }, 'KasWare', TREASURY, 5000000000n);
    expect(sendKaspa).toHaveBeenCalledWith(TREASURY, 5000000000);
  });
});
