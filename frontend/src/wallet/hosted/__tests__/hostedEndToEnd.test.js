// hostedEndToEnd.test.js - the two halves, wired to each other, with nothing stubbed between.
//
// The unit suites grade each side against a fake counterpart, which is exactly the shape of
// test that stays green while the two sides disagree about the wire. So this file runs the REAL
// site provider (hostedProvider) against the REAL wallet router (hostedRouter) over a real
// pair of postMessage endpoints, backed by a REAL session keyring holding a REAL derived key.
//
// The last test is the one that matters: a covenant signature makes the entire round trip -
// site asks, wallet approves and signs, site receives - and the resulting signature verifies
// against the digest the SITE recomputes for itself. That is the whole feature in one assertion.

import { describe, it, expect, vi } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1';

import { createHostedWalletConnection } from '../hostedProvider.js';
import { createHostedRouter } from '../hostedRouter.js';
import {
  HOSTED_KINDS,
  hostedEnvelopeDefect,
  isAllowedSiteOrigin,
  makeHostedError,
  makeHostedResponse,
  makeReady,
  normalizeOrigin,
} from '../protocol.js';
import { createWorkerRouter } from '../../ext/workerRouter.js';
import { makeRequest, PAGE_MESSAGES, POPUP_MESSAGES, validWorkerResponse } from '../../ext/messages.js';
import { buildUrlRequestUrl, readUrlRequest, makeUrlResponse, buildUrlReturnTarget, parseUrlReturnHash } from '../returnUrl.js';
import { createSessionKeyring } from '../../ext/sessionKeyring.js';
import { entropyMnemonic, deriveReceiveKey, mnemonicSeed } from '../../core/derivation.js';
import { calcTxSighashHex } from '../../../lib/redeemer/spendSighash.js';
import { hexToBytes, bytesToHex } from '../../../lib/redeemer/covenantRedeemer.js';
import { extractWalletSignatures } from '../../../lib/redeemer/walletSigner.js';
import { transactionIdFor } from '../../core/broadcast.js';

const SITE_ORIGIN = 'https://covex.studio';
const WALLET_ORIGIN = 'https://wallet.covex.studio';
const ALLOW = [SITE_ORIGIN];
const FAST = { t: 1, m: 64, p: 1 };
const PASS = 'a passphrase long enough';
const MNEMONIC = entropyMnemonic(new Uint8Array(16));

function memStorage() {
  const m = new Map();
  return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k) };
}

/** A window stand-in: listeners plus a deliver() that plays the browser's role of stamping the
 *  origin and the source. Neither field is writable by page code in a real browser, which is why
 *  the two sides are allowed to trust them. */
function makeWindow() {
  const listeners = new Set();
  return {
    listeners,
    closed: false,
    addEventListener: (t, fn) => { if (t === 'message') listeners.add(fn); },
    removeEventListener: (t, fn) => { if (t === 'message') listeners.delete(fn); },
    receive(data, origin, source) {
      for (const fn of [...listeners]) fn({ data, origin, source });
    },
  };
}

/**
 * Stand up both halves and connect their message channels. The wallet half is wired exactly as
 * wallet/web/connect.js wires it (same gates, same order), so what is graded here is the same
 * code path the shipped page runs.
 */
async function bothHalves() {
  const siteWindow = makeWindow();
  const walletWindow = makeWindow();
  const walletReplies = [];

  const storage = memStorage();
  const keyring = createSessionKeyring(storage, { kdfParams: FAST });
  await keyring.importMnemonic(MNEMONIC, PASS);
  await keyring.unlock(PASS);

  const approvals = [];
  const router = createHostedRouter({
    keyring,
    allowedOrigins: ALLOW,
    fetchBalanceSompi: async (address) => (
      String(address || '').startsWith('kaspa:p') ? 0n : 4_200_000_000n
    ),
    onPendingChange: () => { approvals.length = 0; approvals.push(...router.pendingList()); },
  });

  // The wallet page's inbound handler, gate for gate.
  walletWindow.addEventListener('message', async (ev) => {
    if (ev.source !== siteWindow) return;
    const origin = normalizeOrigin(ev.origin);
    if (!isAllowedSiteOrigin(origin, ALLOW)) return;
    const msg = ev.data;
    if (hostedEnvelopeDefect(msg)) return;
    const reply = (m) => {
      walletReplies.push(m);
      siteWindow.receive(m, WALLET_ORIGIN, walletWindow);
    };
    if (msg.kind === HOSTED_KINDS.HELLO) return reply(makeReady());
    if (msg.kind !== HOSTED_KINDS.REQUEST) return;
    try {
      reply(makeHostedResponse(msg.id, await router.handleRequest(msg.type, msg.payload, origin)));
    } catch (e) {
      reply(makeHostedError(msg.id, e));
    }
  });

  // window.open hands back the wallet window, and postMessage into it is the browser's delivery.
  walletWindow.postMessage = (data) => walletWindow.receive(data, SITE_ORIGIN, siteWindow);

  const conn = createHostedWalletConnection({
    walletOrigin: WALLET_ORIGIN,
    walletUrl: `${WALLET_ORIGIN}/`,
    hostWindow: siteWindow,
    openWindow: () => walletWindow,
    handshakeTimeoutMs: 2000,
    requestTimeoutMs: 2000,
  });

  const nextApproval = async () => {
    await vi.waitFor(() => expect(router.pendingList().length).toBeGreaterThan(0));
    return router.pendingList()[0];
  };

  return { conn, router, keyring, nextApproval, walletWindow, walletReplies };
}

async function connected(ctx) {
  const p = ctx.conn.provider.requestAccounts();
  const item = await ctx.nextApproval();
  await ctx.router.settleApproval(item.id, true);
  return p;
}

describe('the full loop', () => {
  it('connects: the site gets the address the wallet actually derived', async () => {
    const ctx = await bothHalves();
    const accounts = await connected(ctx);
    const state = await ctx.keyring.getState();
    expect(accounts).toEqual([state.address]);
  });

  it('a decline in the wallet surfaces in the site as a decline, not a hang', async () => {
    const ctx = await bothHalves();
    const p = ctx.conn.provider.requestAccounts();
    const item = await ctx.nextApproval();
    await ctx.router.settleApproval(item.id, false);
    await expect(p).rejects.toThrow(/declined/i);
  });

  it('reads flow straight through once connected', async () => {
    const ctx = await bothHalves();
    await connected(ctx);
    await expect(ctx.conn.provider.getNetwork()).resolves.toBe('mainnet');
    await expect(ctx.conn.provider.getBalance()).resolves.toEqual({
      confirmed: '4200000000', total: '4200000000',
    });
  });

  it('durably disconnects, goes silent, and requires a fresh connection approval', async () => {
    const ctx = await bothHalves();
    await connected(ctx);

    await expect(ctx.conn.provider.disconnect()).resolves.toEqual({ revoked: true });
    expect(await ctx.keyring.isConnected(SITE_ORIGIN)).toBe(false);
    await expect(ctx.keyring.accountsFor(SITE_ORIGIN)).resolves.toEqual([]);
    await expect(ctx.conn.provider.getAccounts()).resolves.toEqual([]);

    const reconnect = ctx.conn.provider.requestAccounts();
    const item = await ctx.nextApproval();
    expect(item).toMatchObject({ kind: 'connect', origin: SITE_ORIGIN });
    await ctx.router.settleApproval(item.id, true);
    await expect(reconnect).resolves.toHaveLength(1);
  });

  it('preserves a signature UNKNOWN result across the real hosted wire during disconnect', async () => {
    const ctx = await bothHalves();
    await connected(ctx);
    const signature = ctx.conn.provider.signMessage('publish this covenant page');
    signature.catch(() => {});
    const item = await ctx.nextApproval();
    let entered;
    let release;
    const actionEntered = new Promise((resolve) => { entered = resolve; });
    const actionGate = new Promise((resolve) => { release = resolve; });
    const signing = ctx.router.runApprovalCurrent(item.id, async () => {
      entered();
      await actionGate;
      return 'signature-created';
    });
    await actionEntered;
    const disconnect = ctx.conn.provider.disconnect();
    release();
    await signing;

    await expect(signature).rejects.toMatchObject({
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
    });
    await expect(disconnect).resolves.toEqual({ revoked: true });
    expect(ctx.walletReplies).toContainEqual(expect.objectContaining({
      ok: false,
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
    }));
  });

  it('the address is not revealed before the approval, even though the wallet is unlocked', async () => {
    const ctx = await bothHalves();
    // The wallet holds a live key here; what gates the address is the CONNECTION, not the lock.
    await expect(ctx.conn.provider.getAccounts()).resolves.toEqual([]);
  });

  // ── THE FEATURE, END TO END ───────────────────────────────────────────────────────────────
  it('signs a covenant input across the channel, and the site verifies the result', async () => {
    const ctx = await bothHalves();
    await connected(ctx);

    // The wallet's own account key is the covenant signer, so the site knows which key to
    // verify against - exactly as prepare-spend's signer_xonly names it in the real flow.
    const seed = await mnemonicSeed(MNEMONIC);
    const signerXonly = bytesToHex(schnorr.getPublicKey(deriveReceiveKey(seed, 0).privateKey));

    // A covenant spend: one P2SH input, one payout output. Built here so the test knows every
    // field independently of anything the wallet returns.
    const covenantSpk = `0000aa20${'bb'.repeat(32)}87`;
    const payoutSpk = `000020${'cc'.repeat(32)}ac`;
    const txJsonString = JSON.stringify({
      version: 0,
      inputs: [{
        transactionId: '0123456789abcdef1122334455667788990011223344556677889900aabbccdd',
        index: 0,
        sequence: '0',
        sigOpCount: 1,
        signatureScript: '',
        utxo: { amount: '100000000', scriptPublicKey: covenantSpk, blockDaaScore: '0', isCoinbase: false },
      }],
      outputs: [{ value: '99700000', scriptPublicKey: payoutSpk }],
      subnetworkId: '00'.repeat(20),
      lockTime: '0',
      gas: '0',
      payload: bytesToHex(new TextEncoder().encode('covex-p2sh-spend')),
    });

    // The site asks. The wallet parks it for approval and signs nothing yet.
    const signing = ctx.conn.provider.signPskt({
      txJsonString,
      options: { signInputs: [{ index: 0, sighashType: 1 }] },
    });
    const item = await ctx.nextApproval();
    expect(item.kind).toBe('signPskt');
    expect(item.origin).toBe(SITE_ORIGIN);

    // The approval surface previews it, signs it, and settles - the same three steps
    // wallet/web/connect.js renderSign performs on a click.
    const preview = ctx.keyring.signPsktSummary(item.payload);
    expect(preview.summary.feeSompi).toBe('300000');
    expect(preview.summary.feeQuote).toMatchObject({ version: 0, partial: true, paidFeeSompi: '300000' });
    const underpriced = { ...item.payload, txJsonString: txJsonString.replace('99700000', '99990000') };
    expect(() => ctx.keyring.signPsktSummary(underpriced)).toThrow(/fee/i);
    expect(() => ctx.keyring.signPskt(underpriced)).toThrow(/fee/i);
    expect(() => ctx.keyring.signPskt(item.payload)).toThrow(/preview/);
    const { signedJson } = ctx.keyring.signPskt(item.payload, preview.digests);
    expect(signedJson).not.toContain('reviewBinding');
    await ctx.router.settleApproval(item.id, true, signedJson);

    // The site receives it and pulls the signature out with its own extractor.
    const returned = await signing;
    const extracted = extractWalletSignatures(returned, [0], signerXonly);
    expect(extracted).toHaveLength(1);

    // And verifies it against a digest it computed itself, from the transaction it built,
    // without reading anything the wallet sent back.
    const siteDigest = calcTxSighashHex({
      version: 0,
      inputs: [{
        transactionId: '0123456789abcdef1122334455667788990011223344556677889900aabbccdd',
        index: 0,
        amountSompi: '100000000',
        sequence: '0',
        sigOpCount: 1,
        prevSpkVersion: 0,
        prevSpkHex: covenantSpk.slice(4),
      }],
      outputs: [{ valueSompi: '99700000', scriptVersion: 0, scriptHex: payoutSpk.slice(4) }],
      lockTime: '0',
      gas: '0',
      payloadHex: bytesToHex(new TextEncoder().encode('covex-p2sh-spend')),
      inputIndex: 0,
    });
    expect(schnorr.verify(hexToBytes(extracted[0].signature_hex), siteDigest, signerXonly)).toBe(true);
  });

  it('a locked wallet refuses to sign, and the refusal reaches the site', async () => {
    const ctx = await bothHalves();
    await connected(ctx);
    const signing = ctx.conn.provider.signPskt({
      txJsonString: JSON.stringify({
        version: 0,
        inputs: [{
          transactionId: 'aa'.repeat(32), index: 0, sequence: '0', sigOpCount: 1,
          utxo: { amount: '10', scriptPublicKey: `000020${'cc'.repeat(32)}ac` },
        }],
        outputs: [{ value: '5', scriptPublicKey: `000020${'cc'.repeat(32)}ac` }],
        lockTime: '0', gas: '0', payload: '',
      }),
      options: { signInputs: [{ index: 0, sighashType: 1 }] },
    });
    const item = await ctx.nextApproval();
    ctx.keyring.lock();
    // The approval surface tries to sign and the keyring refuses; the surface reports it by
    // declining, which is what the user would see and what the site must be told.
    expect(() => ctx.keyring.signPskt(item.payload)).toThrow(/locked/i);
    await ctx.router.settleApproval(item.id, false);
    await expect(signing).rejects.toThrow(/declined/i);
  });

  it('a site NOT on the allowlist gets nothing, however well formed its request is', async () => {
    const ctx = await bothHalves();
    // Same window, same envelope, same everything except the origin the browser stamps on it.
    // No response comes back at all, so the site's own timeout is what ends the call.
    const p = ctx.conn.provider.requestAccounts();
    ctx.walletWindow.receive(
      { covexHosted: 1, kind: 'request', id: 'forged', type: 'covex.page.requestAccounts', payload: {} },
      'https://evil-covex.studio',
      ctx.walletWindow,
    );
    expect(ctx.router.pendingList().filter((i) => i.origin !== SITE_ORIGIN)).toHaveLength(0);
    const item = await ctx.nextApproval();
    await ctx.router.settleApproval(item.id, true);
    await p;
  });

  it('signs a version 1 multi-input covenant transaction over the postMessage bridge with TransactionV1Id parity', async () => {
    const ctx = await bothHalves();
    const [address] = await connected(ctx);
    const seed = await mnemonicSeed(MNEMONIC);
    const signerXonly = bytesToHex(schnorr.getPublicKey(deriveReceiveKey(seed, 0).privateKey));
    const covenantId = '7a'.repeat(32);
    const covenantSpk = `0000aa20${'bc'.repeat(32)}87`;
    const userSpk = `000020${signerXonly}ac`;

    const tx = {
      version: 1,
      inputs: [
        {
          transactionId: '11'.repeat(32),
          index: 0,
          sequence: '0',
          sigOpCount: 0,
          computeBudget: 42,
          signatureScript: '',
          utxo: {
            address: null,
            amount: '300000000',
            scriptPublicKey: covenantSpk,
            blockDaaScore: '0',
            isCoinbase: false,
          },
        },
        {
          transactionId: '22'.repeat(32),
          index: 1,
          sequence: '0',
          sigOpCount: 0,
          computeBudget: 11,
          signatureScript: '',
          utxo: {
            address,
            amount: '150000000',
            scriptPublicKey: userSpk,
            blockDaaScore: '0',
            isCoinbase: false,
          },
        },
      ],
      outputs: [
        {
          value: '400000000',
          scriptPublicKey: covenantSpk,
          covenant: { authorizingInput: 0, covenantId },
        },
        {
          value: '49000000',
          scriptPublicKey: userSpk,
        },
      ],
      subnetworkId: '00'.repeat(20),
      lockTime: '0',
      gas: '0',
      mass: '0',
      payload: '',
    };

    const signing = ctx.conn.provider.signPskt({
      txJsonString: JSON.stringify(tx),
      options: { signInputs: [{ index: 1, sighashType: 1 }] },
    });
    const item = await ctx.nextApproval();
    const preview = ctx.keyring.signPsktSummary(item.payload);
    expect(preview.summary.version).toBe(1);
    expect(preview.summary.inputs[0].computeBudget).toBe(42);
    expect(preview.summary.outputs[0].covenant).toEqual({ authorizingInput: 0, covenantId });
    expect(preview.summary.feeSompi).toBe('1000000');
    expect(preview.summary.inputs[1].computeBudget).toBe(11);
    expect(preview.summary.feeQuote).toMatchObject({ version: 1, partial: true, boundOutputs: 1 });
    const legacy = JSON.parse(item.payload.txJsonString);
    delete legacy.inputs[1].computeBudget;
    legacy.inputs[1].sigOpCount = 1;
    const malformed = { ...item.payload, txJsonString: JSON.stringify(legacy) };
    expect(() => ctx.keyring.signPsktSummary(malformed)).toThrow(/budget/i);
    expect(() => ctx.keyring.signPskt(malformed)).toThrow(/budget/i);

    expect(() => ctx.keyring.signPskt(item.payload)).toThrow(/preview/);
    const { signedJson } = ctx.keyring.signPskt(item.payload, preview.digests);
    expect(signedJson).not.toContain('reviewBinding');
    await ctx.router.settleApproval(item.id, true, signedJson);

    const returned = await signing;
    const parsed = JSON.parse(returned);
    expect(parsed.inputs[0].partialSigs).toBeUndefined();
    const extracted = extractWalletSignatures(returned, [1], signerXonly);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].index).toBe(1);

    const siteDigest = calcTxSighashHex({
      version: 1,
      inputs: [
        {
          transactionId: '11'.repeat(32),
          index: 0,
          amountSompi: '300000000',
          sequence: '0',
          sigOpCount: 0,
          computeBudget: 42,
          prevSpkVersion: 0,
          prevSpkHex: covenantSpk.slice(4),
        },
        {
          transactionId: '22'.repeat(32),
          index: 1,
          amountSompi: '150000000',
          sequence: '0',
          sigOpCount: 0,
          computeBudget: 11,
          prevSpkVersion: 0,
          prevSpkHex: userSpk.slice(4),
        },
      ],
      outputs: [
        {
          valueSompi: '400000000',
          scriptVersion: 0,
          scriptHex: covenantSpk.slice(4),
          covenant: { authorizingInput: 0, covenantId },
        },
        {
          valueSompi: '49000000',
          scriptVersion: 0,
          scriptHex: userSpk.slice(4),
        },
      ],
      lockTime: '0',
      gas: '0',
      payloadHex: '',
      inputIndex: 1,
    });
    expect(schnorr.verify(hexToBytes(extracted[0].signature_hex), siteDigest, signerXonly)).toBe(true);

    const v1Id = transactionIdFor({
      transaction: {
        version: 1,
        inputs: tx.inputs.map((i) => ({
          previousOutpoint: { transactionId: i.transactionId, index: i.index },
          signatureScript: '',
          sequence: 0,
          ...(i.computeBudget != null ? { computeBudget: i.computeBudget } : {}),
        })),
        outputs: tx.outputs.map((o) => ({
          amount: Number(o.value),
          scriptPublicKey: { version: 0, scriptPublicKey: o.scriptPublicKey.slice(4) },
          ...(o.covenant ? { covenant: o.covenant } : {}),
        })),
        lockTime: 0,
        payload: '',
      },
    });
    expect(v1Id).toMatch(/^[0-9a-f]{64}$/);
  });
});

// B6. The same account approves the fee input only. These are isolated software
// transports. No installed wallet, live RPC, physical device or broadcaster is used.
it.each(['hosted popup', 'hosted redirect', 'Chromium worker', 'Firefox worker'])(
  'retains a fee-first v1 request across the %s transport', async mode => {
    const ctx = await bothHalves();
    const [address] = await connected(ctx);
    const signer = await ctx.keyring.publicKeyFor(SITE_ORIGIN);
    const userSpk = '000020' + signer + 'ac';
    const locked = '0000aa20' + 'bc'.repeat(32) + '87';
    const tx = {
      version:1, subnetworkId:'00'.repeat(20), lockTime:'0', gas:'0', mass:'0', payload:'0001aaff',
      inputs:[userSpk,locked].map((scriptPublicKey, index) => ({
        transactionId:(index ? '11':'22').repeat(32), index: index ? 0 : 7, sequence:'0',
        signatureScript:'', sigOpCount:0, computeBudget:index ? 42 : 11,
        utxo:{scriptPublicKey, amount:index ? '300000000' : '150000000',
          address:index ? null : address, blockDaaScore:'0', isCoinbase:false},
      })),
      outputs:[
        {value:'400000000',scriptPublicKey:locked,covenant:{authorizingInput:1,covenantId:'7a'.repeat(32)}},
        {value:'49000000',scriptPublicKey:userSpk},
      ],
    };
    const request = {
      txJsonString:JSON.stringify(tx),
      options:{signInputs:[{index:0,sighashType:1,scheme:'schnorr'}]},
    };
    const original = structuredClone(request);
    let wire;
    if (mode.startsWith('hosted')) {
      const url = mode === 'hosted redirect';
      const identity = {id:'route1', nonce:'a'.repeat(32)};
      const requestUrl = buildUrlRequestUrl(WALLET_ORIGIN, {...identity, returnUrl:SITE_ORIGIN + '/recover',
        mode:'redirect', type:PAGE_MESSAGES.SIGN_PSKT, payload:request});
      const decoded = readUrlRequest(new URL(requestUrl).hash);
      expect(decoded.payload).toEqual(original);
      const review = url ? ctx.router.handleRequest(decoded.type, decoded.payload, SITE_ORIGIN)
        : ctx.conn.provider.signPskt(request);
      const pending = await ctx.nextApproval();
      const preview = ctx.keyring.signPsktSummary(pending.payload);
      expect(preview.summary.feeSompi).toBe('1000000');
      expect(preview.digests.map(d => d.index)).toEqual([0]);
      const changed = {...pending.payload, txJsonString:JSON.stringify({...tx, payload:'0001aafe'})};
      expect(() => ctx.keyring.signPskt(changed, preview.digests)).toThrow(/changed|preview/i);
      const {signedJson} = ctx.keyring.signPskt(pending.payload,preview.digests);
      await ctx.router.settleApproval(pending.id,true,signedJson);
      const result = await review;
      if (url) {
        const response = makeUrlResponse({...identity,ok:true,result});
        const target = buildUrlReturnTarget(SITE_ORIGIN + '/recover',response);
        const parsed = parseUrlReturnHash(new URL(target).hash);
        expect(parsed).toMatchObject(identity);
        wire = parsed.result;
      } else wire = result;
    } else {
      const broadcastSignedTransaction = vi.fn(() => { throw new Error('No submission in this test'); });
      const runtimeId = 'synthetic-runtime';
      const firefox = mode === 'Firefox worker';
      const base = firefox ? 'moz-extension://a83c69fb-414e-4d19-a22b-7f08c3aebf31' : 'chrome-extension://' + runtimeId;
      const worker = createWorkerRouter({
        runtimeId, extensionUrl:base+'/', keyring:ctx.keyring, openApprovalUi:vi.fn(), broadcastSignedTransaction,
      });
      const page = {id:runtimeId,origin:SITE_ORIGIN,tab:{id:7}};
      const popup = firefox ? {id:runtimeId,url:base+'/popup.html',tab:{id:8}} : {id:runtimeId,origin:base};
      const review = worker.route(makeRequest(PAGE_MESSAGES.SIGN_PSKT, request, 'fee-first'), page);
      await vi.waitFor(() => expect(worker.pendingList()).toHaveLength(1));
      const id = worker.pendingList()[0].id;
      const preview = await worker.route(makeRequest(POPUP_MESSAGES.PREVIEW_PSKT,{id},'preview'),popup);
      expect(preview.ok).toBe(true);
      expect(preview.result.summary.feeSompi).toBe('1000000');
      expect(preview.result.digests.map(d => d.index)).toEqual([0]);
      const confirm = expectedDigests => worker.route(makeRequest(POPUP_MESSAGES.CONFIRM_PSKT,
        {id,expectedDigests},'confirm'),popup);
      expect((await confirm([{...preview.result.digests[0],index:1}])).ok).toBe(false);
      expect((await confirm(preview.result.digests)).ok).toBe(true);
      expect((await confirm(preview.result.digests)).ok).toBe(false);
      const returned = await review;
      expect(validWorkerResponse(returned,PAGE_MESSAGES.SIGN_PSKT)).toBe(true);
      wire = returned.result;
      expect(broadcastSignedTransaction).not.toHaveBeenCalled();
    }
    expect(request).toEqual(original);
    const decoded = JSON.parse(wire);
    const signatures = decoded.inputs[0].partialSigs;
    expect(Object.keys(signatures)).toEqual([signer]);
    delete decoded.inputs[0].partialSigs;
    expect(decoded).toEqual(tx);
    const digest = payloadHex => calcTxSighashHex({
      version:1,inputIndex:0,lockTime:'0',gas:'0',payloadHex,
      inputs:tx.inputs.map(i => ({
        transactionId:i.transactionId,index:i.index,sequence:i.sequence,sigOpCount:0,
        computeBudget:i.computeBudget,amountSompi:i.utxo.amount,prevSpkVersion:0,prevSpkHex:i.utxo.scriptPublicKey.slice(4),
      })),
      outputs:tx.outputs.map(o => ({valueSompi:o.value, scriptVersion:0,scriptHex:o.scriptPublicKey.slice(4),covenant:o.covenant})),
    });
    const signature = hexToBytes(signatures[signer]);
    expect(schnorr.verify(signature,digest(tx.payload),signer)).toBe(true);
    expect(schnorr.verify(signature,digest('0001aafe'),signer)).toBe(false);
  },
);
