// workerRouter.test.js - the privilege boundary is the product.
//
// Every case here is an attack or a consent rule: a page reaching for popup messages, a
// foreign extension, a forged origin in the message body, a page approving itself, a
// self-resolving sign. The happy paths ride along.

import { describe, it, expect, vi } from 'vitest';
import { createWorkerRouter, APPROVAL_KINDS, APPROVAL_TIMEOUT_MS } from '../workerRouter.js';
import { createSessionKeyring } from '../sessionKeyring.js';
import { PAGE_MESSAGES, POPUP_MESSAGES, makeRequest } from '../messages.js';
import { entropyMnemonic } from '../../core/derivation.js';
import { transactionIdFor } from '../../core/broadcast.js';
import { createPendingChain } from '../../core/pendingChain.js';
import {
  approvalStoreEnvelope,
  APPROVAL_CONNECT_DECISION_TIMEOUT_MS,
  SEND_OPERATION_RETENTION_MS,
} from '../approvalContract.js';

const RUNTIME = 'ext-runtime-id';
const FAST = { t: 1, m: 64, p: 1 };
const PASS = 'a passphrase long enough';
const MNEMONIC = entropyMnemonic(new Uint8Array(16));
const MNEMONIC_B = entropyMnemonic(new Uint8Array(16).fill(1));
const ADDR = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';
const RECIPIENT = 'kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf';
const SEND_PARAMS = {
  utxos: [{ txid: '11'.repeat(32), index: 0, amountSompi: '500000000' }],
  toAddress: RECIPIENT,
  amountSompi: '100000000',
  feeSompi: '300000',
};

const POPUP = { id: RUNTIME, origin: `chrome-extension://${RUNTIME}` }; // action popup
const POPUP_IN_TAB = { id: RUNTIME, tab: { id: 3 }, origin: `chrome-extension://${RUNTIME}` };
const FIREFOX_ORIGIN = 'moz-extension://a83c69fb-414e-4d19-a22b-7f08c3aebf31';
const FIREFOX_POPUP_IN_TAB = { id: RUNTIME, tab: { id: 8 }, url: `${FIREFOX_ORIGIN}/popup.html` };
const PAGE = { id: RUNTIME, tab: { id: 7 }, origin: 'https://dapp.example' };
const FOREIGN = { id: 'someone-else', tab: { id: 7 }, origin: 'https://dapp.example' };

function memStorage() {
  const m = new Map();
  return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k) };
}

function sharedLockManager() {
  let tail = Promise.resolve();
  return {
    request: async (_name, _options, task) => {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await task(); } finally { release(); }
    },
  };
}

// Raw fixtures exercise legacy validation before migration to public receipts.
const legacyEnvelope = (items, sendOperations) => ({ ...approvalStoreEnvelope(items), sendOperations });

function memApprovalStore(seed) {
  let value = seed;
  return {
    load: vi.fn(async () => value),
    save: vi.fn(async (next) => { value = structuredClone(next); }),
    value: () => structuredClone(value),
  };
}

function oneShotFaultApprovalStore(match, { commitBeforeThrow = false } = {}) {
  let value;
  let armed = true;
  return {
    load: vi.fn(async () => value),
    save: vi.fn(async (next) => {
      const snapshot = structuredClone(next);
      if (armed && match(snapshot)) {
        armed = false;
        if (commitBeforeThrow) value = snapshot;
        throw new Error('injected approval-store failure');
      }
      value = snapshot;
    }),
    value: () => structuredClone(value),
  };
}

async function fixture({ unlocked = true, routerOptions = {} } = {}) {
  const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
  if (unlocked) await keyring.importMnemonic(MNEMONIC, PASS);
  const openApprovalUi = vi.fn();
  const fetchBalanceSompi = vi.fn(async (address) => (
    String(address || '').startsWith('kaspa:p') ? 0n : 4200000000n
  ));
  const defaultBroadcaster = vi.fn(async (transaction) => transactionIdFor(transaction));
  const router = createWorkerRouter({
    keyring, runtimeId: RUNTIME, openApprovalUi, fetchBalanceSompi,
    broadcastSignedTransaction: defaultBroadcaster,
    ...routerOptions,
  });
  return {
    keyring, router, openApprovalUi, fetchBalanceSompi,
    broadcastSignedTransaction: routerOptions.broadcastSignedTransaction || defaultBroadcaster,
  };
}

describe('the privilege boundary', () => {
  it('a foreign sender gets nothing, whatever it asks', async () => {
    const { router } = await fixture();
    const res = await router.route(makeRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, 1), FOREIGN);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not this extension/);
  });

  it('a PAGE sender is refused every popup message, by name', async () => {
    const { router } = await fixture();
    for (const type of [POPUP_MESSAGES.UNLOCK, POPUP_MESSAGES.CREATE_WALLET, POPUP_MESSAGES.CONFIRM_SEND, POPUP_MESSAGES.APPROVE_CONNECT]) {
      const res = await router.route(makeRequest(type, { passphrase: 'x' }, 2), PAGE);
      expect(res.ok, type).toBe(false);
      expect(res.error, type).toMatch(/privileged message from a page context/);
    }
  });

  it('the origin comes from the SENDER, never the message body', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    // The page lies about its origin in the payload; the router must not care.
    const res = await router.route(
      makeRequest(PAGE_MESSAGES.GET_ACCOUNTS, { origin: 'https://other.example' }, 3),
      PAGE,
    );
    expect(res.ok).toBe(true);
    expect(res.result).toEqual([ADDR]); // resolved for dapp.example, the real sender
  });

  it('a page sender without an http origin is refused', async () => {
    const { router } = await fixture();
    // ANOTHER extension's page: our runtime id but a foreign chrome-extension origin
    // stays a "page" (the privileged branch demands OUR extension origin exactly), and a
    // page without an http(s) origin cannot hold a connection.
    const res = await router.route(
      makeRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, 4),
      { id: RUNTIME, tab: { id: 9 }, origin: 'chrome-extension://evil' },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/no http\(s\) origin/);
  });

  it('the popup opened IN A TAB is still the popup (the e2e regression)', async () => {
    // The first classifier keyed on "has a tab" and refused the wallet its own UI when
    // popup.html was opened as a tab. The origin is the boundary, not the surface.
    const { router } = await fixture();
    const res = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 40), POPUP_IN_TAB);
    expect(res.ok).toBe(true);
    expect(res.result.network).toBe('mainnet');
  });

  it('authorizes only its own Firefox popup tab, despite the generated URL UUID', async () => {
    const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
    const router = createWorkerRouter({
      keyring, runtimeId: RUNTIME, extensionUrl: `${FIREFOX_ORIGIN}/`,
    });
    const request = makeRequest(POPUP_MESSAGES.GET_STATE, {}, 41);
    expect((await router.route(request, FIREFOX_POPUP_IN_TAB)).ok).toBe(true);
    expect((await router.route(request, { ...FIREFOX_POPUP_IN_TAB, origin: 'null' })).ok).toBe(true);
    expect((await router.route(request, { ...FIREFOX_POPUP_IN_TAB, url: 'moz-extension://other/popup.html' })).ok).toBe(false);
    expect((await router.route(request, PAGE)).ok).toBe(false);
    expect((await router.route(request, { id: RUNTIME, tab: { id: 7 }, origin: 'https://dapp.example', url: `${FIREFOX_ORIGIN}/popup.html` })).ok).toBe(false);
  });
});

describe('the consent flow', () => {
  it('requestAccounts parks, summons the popup, and resolves only on popup approval', async () => {
    const { router, openApprovalUi } = await fixture();
    const promise = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 5), PAGE);
    // Parked, popup summoned, nothing granted yet.
    await new Promise((r) => setTimeout(r, 10));
    expect(openApprovalUi).toHaveBeenCalled();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 6), POPUP);
    expect(state.result.pending).toHaveLength(1);
    expect(state.result.pending[0]).toMatchObject({ kind: APPROVAL_KINDS.CONNECT, origin: 'https://dapp.example' });
    // The POPUP approves; the page's promise resolves with the account.
    const approve = await router.route(
      makeRequest(POPUP_MESSAGES.APPROVE_CONNECT, { id: state.result.pending[0].id, approved: true }, 7),
      POPUP,
    );
    expect(approve.ok).toBe(true);
    const res = await promise;
    expect(res.ok).toBe(true);
    expect(res.result).toEqual([ADDR]);
  });

  it('a decline resolves the page with a refusal, not a hang', async () => {
    const { router } = await fixture();
    const promise = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 8), PAGE);
    await new Promise((r) => setTimeout(r, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 9), POPUP);
    await router.route(
      makeRequest(POPUP_MESSAGES.APPROVE_CONNECT, { id: state.result.pending[0].id, approved: false }, 10),
      POPUP,
    );
    const res = await promise;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/declined/);
  });

  it('an already-connected origin gets accounts without a prompt', async () => {
    const { router, keyring, openApprovalUi } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const res = await router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 11), PAGE);
    expect(res.ok).toBe(true);
    expect(res.result).toEqual([ADDR]);
    expect(openApprovalUi).not.toHaveBeenCalled();
  });

  it('rejects unsupported notes without requesting a plain payment', async () => {
    const { router, keyring, openApprovalUi } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const result = await router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA_WITH_NOTE,
      { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi, note: 'Invoice' }, 12), PAGE);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('No payment was submitted') });
    expect(openApprovalUi).not.toHaveBeenCalled();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 14), POPUP);
    expect(state.result.pending).toEqual([]);
  });

  it('signPskt and sendKaspa demand a connection FIRST, then park for approval', async () => {
    const { router, keyring } = await fixture();
    const unconnected = await router.route(
      makeRequest(PAGE_MESSAGES.SIGN_PSKT, { txJsonString: '{}', options: {} }, 12), PAGE);
    expect(unconnected.ok).toBe(false);
    expect(unconnected.error).toMatch(/Not connected/);

    await keyring.approveConnection('https://dapp.example');
    const parked = router.route(
      makeRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi }, 13), PAGE);
    await new Promise((r) => setTimeout(r, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 14), POPUP);
    const item = state.result.pending.find((p) => p.kind === APPROVAL_KINDS.SEND);
    expect(item.payload).toEqual({ toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi });
    const confirmed = await router.route(makeRequest(
      POPUP_MESSAGES.CONFIRM_PENDING_SEND,
      { id: item.id, params: await reviewedSend(router,SEND_PARAMS,item.id) },
      15,
    ), POPUP);
    expect(confirmed).toMatchObject({ ok: true, result: { state: 'accepted' } });
    const res = await parked;
    expect(res.result).toBe(confirmed.result.txid);
  });

  it('journals before network I/O and never mistakes a same-value later request for an idempotent retry', async () => {
    const approvalStore = memApprovalStore();
    let clock = 10_000;
    let snapshotAtBroadcast;
    const broadcaster = vi.fn(async (transaction) => {
      snapshotAtBroadcast = approvalStore.value();
      return transactionIdFor(transaction);
    });
    const { router, keyring, openApprovalUi } = await fixture({
      routerOptions: { approvalStore, broadcastSignedTransaction: broadcaster, now: () => clock },
    });
    await keyring.approveConnection('https://dapp.example');
    const request = router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, {
      toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi,
    }, 'durable-send'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = router.pendingList()[0].id;
    const confirmed = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PENDING_SEND, {
      id, params: await reviewedSend(router,SEND_PARAMS,id),
    }, 'confirm-durable'), POPUP);
    const txid = confirmed.result.txid;
    expect(snapshotAtBroadcast.sendOperations).toEqual([
      expect.objectContaining({ state: 'broadcasting', txid }),
    ]);
    expect(broadcaster.mock.calls[0][0].transaction.inputs[0].signatureScript)
      .toMatch(/^41[0-9a-f]{128}01$/);
    expect(JSON.stringify(snapshotAtBroadcast)).not.toMatch(/restTransaction|signatureScript|privateKey|mnemonic|seed/i);
    await expect(request).resolves.toMatchObject({ ok: true, result: txid });

    const retry = await router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, {
      toAddress: RECIPIENT.toUpperCase(), sompi: SEND_PARAMS.amountSompi,
    }, 'blind-retry'), PAGE);
    expect(retry.ok).toBe(false);
    expect(retry.error).toMatch(new RegExp(`${txid}.*cannot tell whether.*separate payment`, 'i'));
    expect(broadcaster).toHaveBeenCalledTimes(1);
    expect(openApprovalUi).toHaveBeenCalledTimes(1);

    // Elapsed time cannot prove that the page received its successful response. Keep the
    // receipt visible and blocking until the user explicitly acknowledges it.
    clock += SEND_OPERATION_RETENTION_MS + 1;
    const retained = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'retained-dapp-receipt'), POPUP);
    expect(retained.result.walletOperations).toEqual([
      expect.objectContaining({ kind: 'dapp-send', origin: 'https://dapp.example', state: 'accepted', txid }),
    ]);
    expect(approvalStore.value().sendOperations[0].expiresAt).toBeNull();
    const dismissed = await router.route(makeRequest(
      POPUP_MESSAGES.DISMISS_SEND_OPERATION,
      { id: retained.result.walletOperations[0].id },
      'dismiss-dapp-receipt',
    ), POPUP);
    expect(dismissed).toMatchObject({ ok: true, result: { txid } });
    expect(approvalStore.value().sendOperations).toEqual([]);
  });

  it('consumes the approval deadline before signing so an in-flight payment cannot report cancellation', async () => {
    const approvalStore = memApprovalStore();
    let releaseBroadcast;
    const broadcaster = vi.fn((transaction) => new Promise((resolve) => {
      releaseBroadcast = () => resolve(transactionIdFor(transaction));
    }));
    const { router, keyring } = await fixture({
      routerOptions: { approvalStore, broadcastSignedTransaction: broadcaster },
    });
    await keyring.approveConnection('https://dapp.example');
    const request = router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, {
      toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi,
    }, 'page-cancels-after-sign'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = router.pendingList()[0].id;
    const confirmation = router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PENDING_SEND, {
      id, params: await reviewedSend(router,SEND_PARAMS,id),
    }, 'confirm-before-cancel'), POPUP);
    await vi.waitFor(() => expect(router._sendOperations()[0]?.state).toBe('broadcasting'));
    expect(router._pendingSize()).toBe(0);
    const txid = router._sendOperations()[0].txid;
    const cancelled = await router.route(makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, {
      requestId: 'page-cancels-after-sign',
    }, 'late-cancel'), PAGE);
    expect(cancelled).toMatchObject({ ok: true, result: { cancelled: false } });
    releaseBroadcast();
    await expect(confirmation).resolves.toMatchObject({ ok: true, result: { txid } });
    await expect(request).resolves.toMatchObject({ ok: true, result: txid });
    const retry = await router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, {
      toAddress: RECIPIENT.toUpperCase(), sompi: SEND_PARAMS.amountSompi,
    }, 'retry-after-cancel'), PAGE);
    expect(retry.ok).toBe(false);
    expect(retry.error).toMatch(new RegExp(`matching payment receipt.*${txid}`, 'i'));
    expect(broadcaster).toHaveBeenCalledTimes(1);
  });

  it('recovers an in-flight legacy payment as unknown and strips the signed body without replay', async () => {
    let clock = 50_000;
    const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    await keyring.approveConnection('https://dapp.example');
    const { restTransaction } = keyring.confirmSend(SEND_PARAMS);
    const txid = transactionIdFor(restTransaction);
    const createdAt = clock;
    const operation = {
      id: 'send-before-restart', approvalId: 'approval-before-restart', requestId: 'page-before-restart',
      origin: 'https://dapp.example',
      intent: { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi },
      txid, state: 'broadcasting', restTransaction,
      createdAt, updatedAt: createdAt, expiresAt: createdAt + SEND_OPERATION_RETENTION_MS,
      error: null,
    };
    const approvalStore = memApprovalStore(legacyEnvelope([], [operation]));
    const broadcaster = vi.fn();
    const router = createWorkerRouter({
      keyring, runtimeId: RUNTIME, approvalStore, now: () => clock,
      broadcastSignedTransaction: broadcaster,
    });
    await router.ready();
    const retryPromise = router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, {
      toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi,
    }, 'retry-after-restart'), PAGE);
    const retry = await retryPromise;
    expect(retry).toMatchObject({ ok: false, outcomeUnknown: true, txid });
    expect(broadcaster).not.toHaveBeenCalled();
    expect(router._pendingSize()).toBe(0);
    expect(router._sendOperations()[0]).toMatchObject({ state: 'unknown', txid });
    expect(JSON.stringify(approvalStore.value())).not.toMatch(/restTransaction|signatureScript/);
  });

  it('keeps a recovered attempted send UNKNOWN across address case and blocks a fresh payment', async () => {
    const clock = 75_000;
    const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    await keyring.approveConnection('https://dapp.example');
    const { restTransaction } = keyring.confirmSend(SEND_PARAMS);
    const txid = transactionIdFor(restTransaction);
    const operation = {
      id: 'send-ambiguous', approvalId: 'approval-ambiguous', requestId: 'page-ambiguous',
      origin: 'https://dapp.example',
      intent: { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi },
      txid, state: 'broadcasting', restTransaction,
      createdAt: clock, updatedAt: clock, expiresAt: clock + SEND_OPERATION_RETENTION_MS,
      error: null,
    };
    const approvalStore = memApprovalStore(legacyEnvelope([], [operation]));
    const broadcaster = vi.fn(async () => { throw new Error('HTTP 400: already known'); });
    const router = createWorkerRouter({
      keyring, runtimeId: RUNTIME, approvalStore, now: () => clock,
      broadcastSignedTransaction: broadcaster,
    });
    await router.ready();
    const retry = await router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, {
      toAddress: RECIPIENT.toUpperCase(), sompi: SEND_PARAMS.amountSompi,
    }, 'must-not-resign'), PAGE);
    expect(retry.ok).toBe(false);
    expect(retry.error).toMatch(new RegExp(`UNKNOWN.*${txid}.*explorer`, 'i'));
    expect(broadcaster).not.toHaveBeenCalled();
    expect(router._pendingSize()).toBe(0);
    expect(router._sendOperations()[0]).toMatchObject({ state: 'unknown', txid });
  });

  it('SIGN_MESSAGE parks the real message for approval', async () => {
    // This case read its payload from an undefined `p` and had NO test, so the whole branch
    // threw ReferenceError the first time a site asked the extension to sign a message - the
    // exact call that publishing a covenant page makes. eslint's no-undef named it; nothing
    // else could, because nothing exercised it.
    const { router, keyring } = await fixture();
    const MESSAGE = 'covex-config:deadbeef:11111111-2222-3333-4444-555555555555';

    const unconnected = await router.route(
      makeRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: MESSAGE }, 40), PAGE);
    expect(unconnected.ok).toBe(false);
    expect(unconnected.error).toMatch(/Not connected/);

    await keyring.approveConnection('https://dapp.example');
    const parked = router.route(
      makeRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: MESSAGE }, 41), PAGE);
    await new Promise((r) => setTimeout(r, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 42), POPUP);
    const item = state.result.pending.find((x) => x.kind === APPROVAL_KINDS.SIGN_MESSAGE);
    // The message reaches the approval card VERBATIM: a signature the user cannot read is
    // one they cannot refuse.
    expect(item.payload).toEqual({ message: MESSAGE });
    const bypass = await router.route(makeRequest(POPUP_MESSAGES.APPROVE_SIGN, { id: item.id, approved: true, result: 'fake' }, 43), POPUP);
    expect(bypass.ok).toBe(false);
    expect(bypass.error).toMatch(/reviewed transaction or message/);
    const confirmation = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_MESSAGE, { id: item.id }, 44), POPUP);
    expect(confirmation.ok).toBe(true);
    expect((await parked).result).toMatch(/^[0-9a-f]{128}$/i);
  });

  it('previews a queued PSKT and signs only that reviewed transaction once', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const txJsonString = JSON.stringify({
      version: 0,
      inputs: [{ transactionId: '11'.repeat(32), index: 0, sequence: '0', sigOpCount: 1,
        utxo: { amount: '100000000', scriptPublicKey: `000020${'22'.repeat(32)}ac` } }],
      outputs: [{ value: '99700000', scriptPublicKey: `000020${'33'.repeat(32)}ac` }],
      lockTime: '0', gas: '0', payload: '',
    });
    const request = router.route(makeRequest(PAGE_MESSAGES.SIGN_PSKT, {
      txJsonString, options: { signInputs: [{ index: 0, sighashType: 1 }] },
    }, 45), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = router.pendingList()[0].id;
    const preview = await router.route(makeRequest(POPUP_MESSAGES.PREVIEW_PSKT, { id }, 46), POPUP);
    expect(preview.ok).toBe(true);
    expect(preview.result.summary.feeSompi).toBe('300000');
    expect(preview.result.summary.outputs[0].scriptHex).toBe(`20${'33'.repeat(32)}ac`);
    // A worker-side update to a field not committed by the signature must
    // also expire the review. Exercise the real popup digest comparison.
    const queued = router.pendingList()[0].payload;
    const drift = JSON.parse(txJsonString);
    drift.inputs[0].signatureScript = '51'.repeat(67);
    queued.txJsonString = JSON.stringify(drift);
    const changed = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PSKT, {
      id, expectedDigests: preview.result.digests,
    }, 52), POPUP);
    expect(changed.ok).toBe(false);
    expect(changed.error).toMatch(/review|preview/i);
    queued.txJsonString = txJsonString;
    const forged = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PSKT, { id, expectedDigests: [] }, 47), POPUP);
    expect(forged.ok).toBe(false);
    expect(forged.error).toMatch(/changed since the preview/);
    expect(router._pendingSize()).toBe(1);
    const bypass = await router.route(makeRequest(POPUP_MESSAGES.APPROVE_SIGN, { id, approved: true, result: 'fake' }, 48), POPUP);
    expect(bypass.ok).toBe(false);
    const pageAttack = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PSKT, { id, expectedDigests: preview.result.digests }, 49), PAGE);
    expect(pageAttack.ok).toBe(false);
    const confirmed = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PSKT, { id, expectedDigests: preview.result.digests }, 50), POPUP);
    expect(confirmed.ok).toBe(true);
    const signed = JSON.parse((await request).result);
    expect(Object.values(signed.inputs[0].partialSigs)[0]).toMatch(/^[0-9a-f]{128}$/i);
    expect((await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PSKT, { id, expectedDigests: preview.result.digests }, 51), POPUP)).ok).toBe(false);
  });

  it('SIGN_MESSAGE refuses a missing or non-string message instead of signing something surprising', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    for (const payload of [{}, { message: '' }, { message: 42 }, undefined]) {
      const res = await router.route(
        makeRequest(PAGE_MESSAGES.SIGN_MESSAGE, payload, 44), PAGE);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/needs a message string/);
    }
  });

  it('a page cannot settle approvals: only the popup holds APPROVE_*', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const parked = router.route(
      makeRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: ADDR, sompi: '1' }, 16), PAGE);
    await new Promise((r) => setTimeout(r, 10));
    const attack = await router.route(
      makeRequest(POPUP_MESSAGES.APPROVE_SIGN, { id: '1', approved: true, result: 'stolen' }, 17), PAGE);
    expect(attack.ok).toBe(false);
    expect(attack.error).toMatch(/privileged/);
    // Clean up: decline properly so the parked promise settles.
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 18), POPUP);
    await router.route(makeRequest(POPUP_MESSAGES.APPROVE_SIGN, { id: state.result.pending[0].id, approved: false }, 19), POPUP);
    await parked;
  });

  it('settling an unknown or already-settled id refuses', async () => {
    const { router } = await fixture();
    const res = await router.route(
      makeRequest(POPUP_MESSAGES.APPROVE_SIGN, { id: '999', approved: true }, 20), POPUP);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No pending request/);
  });

  it('a CONNECT id cannot be settled through APPROVE_SIGN (kind guard)', async () => {
    const { router } = await fixture();
    router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 24), PAGE);
    await new Promise((r) => setTimeout(r, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 25), POPUP);
    const attack = await router.route(
      makeRequest(POPUP_MESSAGES.APPROVE_SIGN, { id: state.result.pending[0].id, approved: true, result: 'x' }, 26), POPUP);
    expect(attack.ok).toBe(false);
    expect(attack.error).toMatch(/not a signing request/);
  });

  it('a hostile page cannot flood the pending map: same-kind requests dedup, and there is a cap', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    // First send parks; the second identical-kind request from the same origin is refused.
    router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: ADDR, sompi: '1' }, 27), PAGE);
    await new Promise((r) => setTimeout(r, 5));
    const dup = await router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: ADDR, sompi: '2' }, 28), PAGE);
    expect(dup.ok).toBe(false);
    expect(dup.error).toMatch(/already has the same request/);
    expect(router._pendingSize()).toBe(1);
  });

  it('binds explicit cancellation to both the page request id and sender origin', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const request = router.route(
      makeRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: ADDR, sompi: '1' }, 'page-request-a'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const otherOrigin = { ...PAGE, origin: 'https://other.example' };
    const wrong = await router.route(
      makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, { requestId: 'page-request-a' }, 'cancel-wrong'), otherOrigin);
    expect(wrong).toMatchObject({ ok: true, result: { cancelled: false } });
    expect(router._pendingSize()).toBe(1);

    const right = await router.route(
      makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, { requestId: 'page-request-a' }, 'cancel-right'), PAGE);
    expect(right).toMatchObject({ ok: true, result: { cancelled: true } });
    await expect(request).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/cancelled before approval/) });
    expect(router._pendingSize()).toBe(0);
  });

  it('expires from the shared deadline and clears persisted metadata', async () => {
    let clock = 1_000;
    const approvalStore = memApprovalStore();
    const { router } = await fixture({ routerOptions: { approvalStore, now: () => clock } });
    const request = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'expires'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(router.pendingList()[0].expiresAt).toBe(clock + APPROVAL_CONNECT_DECISION_TIMEOUT_MS);
    clock += APPROVAL_CONNECT_DECISION_TIMEOUT_MS + 1;
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'after-expiry'), POPUP);
    expect(state.result.pending).toEqual([]);
    await expect(request).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
    await vi.waitFor(() => expect(approvalStore.value().items).toEqual([]));
  });

  it('rechecks expiry and durably consumes the request before granting a connection', async () => {
    let clock = 2_000;
    const approvalStore = memApprovalStore();
    const { router, keyring } = await fixture({ routerOptions: { approvalStore, now: () => clock } });
    const request = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'connect-expiry-race'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = router.pendingList()[0].id;
    clock += APPROVAL_CONNECT_DECISION_TIMEOUT_MS + 1;
    const approval = await router.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT, { id, approved: true }, 'late-connect-approval',
    ), POPUP);
    expect(approval.ok).toBe(false);
    expect(approval.error).toMatch(/timed out/);
    expect(await keyring.isConnected('https://dapp.example')).toBe(false);
    await expect(request).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
    expect(approvalStore.value().items).toEqual([]);
  });

  it('fails connection approval closed when durable pending consumption cannot be saved', async () => {
    let value;
    let failWrites = false;
    const approvalStore = {
      load: vi.fn(async () => value),
      save: vi.fn(async (next) => {
        if (failWrites) throw new Error('storage write failed');
        value = structuredClone(next);
      }),
    };
    const { router, keyring } = await fixture({ routerOptions: { approvalStore } });
    const request = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'connect-store-fail'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = router.pendingList()[0].id;
    failWrites = true;
    const approval = await router.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT, { id, approved: true }, 'approve-store-fail',
    ), POPUP);
    expect(approval.ok).toBe(false);
    expect(approval.error).toMatch(/could not safely consume/);
    expect(await keyring.isConnected('https://dapp.example')).toBe(false);
    expect(router._pendingSize()).toBe(1);
    failWrites = false;
    await router.route(makeRequest(POPUP_MESSAGES.CANCEL_APPROVAL, { id }, 'cleanup-store-fail'), POPUP);
    await expect(request).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/declined/) });
  });

  it('rolls back a connection adapter that commits and then reports failure', async () => {
    const inner = memStorage();
    let failAfterConnectionWrite = false;
    const storage = {
      ...inner,
      set: vi.fn(async (key, value) => {
        await inner.set(key, value);
        if (key === 'covex.connections.v1' && failAfterConnectionWrite) {
          failAfterConnectionWrite = false;
          throw new Error('adapter failed after write');
        }
      }),
    };
    const base = createSessionKeyring(storage, { kdfParams: FAST });
    await base.importMnemonic(MNEMONIC, PASS);
    const router = createWorkerRouter({
      keyring: base, runtimeId: RUNTIME, approvalStore: memApprovalStore(),
      broadcastSignedTransaction: vi.fn(),
    });
    const request = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'rollback-connect'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = router.pendingList()[0].id;
    failAfterConnectionWrite = true;
    const approval = await router.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT, { id, approved: true }, 'rollback-approve',
    ), POPUP);
    expect(approval.ok).toBe(false);
    expect(approval.error).toMatch(/adapter failed after write/);
    expect(await base.isConnected('https://dapp.example')).toBe(false);
    expect(await storage.get('covex.connections.v1')).toEqual({
      'https://dapp.example': expect.objectContaining({ generation: 1 }),
    });
    await expect(request).resolves.toMatchObject({ ok: false, error: 'adapter failed after write' });
  });

  it('restores metadata after worker suspension as dismiss-only and never restores signing payloads', async () => {
    const approvalStore = memApprovalStore();
    const first = await fixture({ routerOptions: { approvalStore } });
    await first.keyring.approveConnection('https://dapp.example');
    const original = first.router.route(makeRequest(PAGE_MESSAGES.SIGN_MESSAGE, {
      message: 'approve only in the live worker',
    }, 'page-before-restart'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(JSON.stringify(approvalStore.value())).not.toContain('approve only in the live worker');
    const originalId = first.router.pendingList()[0].id;

    // A new router models an MV3 worker waking with no resolver, key material, or
    // request payload from the old JavaScript context.
    const second = createWorkerRouter({
      keyring: first.keyring,
      runtimeId: RUNTIME,
      approvalStore,
      newApprovalId: () => 'approval-after-restart',
    });
    await second.ready();
    const state = await second.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'restored'), POPUP);
    expect(state.result.pending).toEqual([expect.objectContaining({
      id: originalId,
      origin: 'https://dapp.example',
      kind: APPROVAL_KINDS.SIGN_MESSAGE,
      interrupted: true,
    })]);
    expect(state.result.pending[0]).not.toHaveProperty('payload');

    const approve = await second.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_MESSAGE, { id: originalId }, 'stale-approve'), POPUP);
    expect(approve.ok).toBe(false);
    expect(approve.error).toMatch(/background restarted/);
    expect(second._pendingSize()).toBe(1);

    const dismissed = await second.route(
      makeRequest(POPUP_MESSAGES.CANCEL_APPROVAL, { id: originalId }, 'dismiss'), POPUP);
    expect(dismissed).toMatchObject({ ok: true, result: { interrupted: true } });
    expect(approvalStore.value().items).toEqual([]);

    // Settle the modelled old runtime too, so the test proves its page receives an
    // explicit cancellation rather than leaving a dangling promise.
    await first.router.route(makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, {
      requestId: 'page-before-restart',
    }, 'cancel-old-runtime'), PAGE);
    await expect(original).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/) });
  });

  it('does not recover or rewrite a partial map when a later active send record is malformed', async () => {
    const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    const { restTransaction } = keyring.confirmSend(SEND_PARAMS);
    const createdAt = Date.now();
    const operation = (id, txid) => ({
      id, approvalId: `${id}-approval`, requestId: `${id}-request`,
      origin: `chrome-extension://${RUNTIME}`,
      intent: { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi },
      txid, state: 'broadcasting', restTransaction,
      createdAt, updatedAt: createdAt, expiresAt: null, error: null,
    });
    const valid = operation('valid-send', transactionIdFor(restTransaction));
    const invalid = operation('corrupt-send', 'ff'.repeat(32));
    const corrupted = legacyEnvelope([], [valid, invalid]);
    const approvalStore = memApprovalStore(corrupted);
    const broadcaster = vi.fn();
    const router = createWorkerRouter({
      keyring, runtimeId: RUNTIME, approvalStore,
      broadcastSignedTransaction: broadcaster,
    });

    await router.ready();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'corrupt-state'), POPUP);
    const attempted = await router.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, SEND_PARAMS, 'corrupt-retry'), POPUP,
    );
    expect(state.ok).toBe(false);
    expect(attempted.ok).toBe(false);
    expect(attempted.error).toMatch(/recovery storage is unavailable/i);
    expect(broadcaster).not.toHaveBeenCalled();
    expect(approvalStore.save).not.toHaveBeenCalled();
    expect(approvalStore.value()).toEqual(corrupted);
    expect(router._sendOperations()).toEqual([]);
  });

  it.each(['input', 'intent'])('fails closed on restored active records with a duplicate %s key', async (duplicate) => {
    const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    const firstBody = keyring.confirmSend(SEND_PARAMS).restTransaction;
    const secondBody = duplicate === 'input'
      ? firstBody
      : keyring.confirmSend({
        ...SEND_PARAMS,
        utxos: [{ ...SEND_PARAMS.utxos[0], txid: '22'.repeat(32) }],
      }).restTransaction;
    const createdAt = Date.now();
    const operation = (id, intent, restTransaction) => ({
      id,
      approvalId: `${id}-approval`,
      requestId: `${id}-request`,
      origin: `chrome-extension://${RUNTIME}`,
      intent,
      txid: transactionIdFor(restTransaction),
      state: 'broadcasting',
      restTransaction,
      createdAt,
      updatedAt: createdAt,
      expiresAt: null,
      error: null,
    });
    const firstIntent = { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi };
    const secondIntent = duplicate === 'intent'
      ? firstIntent
      : { toAddress: ADDR, sompi: '90000000' };
    const corrupted = legacyEnvelope([], [
      operation('active-one', firstIntent, firstBody),
      operation('active-two', secondIntent, secondBody),
    ]);
    const approvalStore = memApprovalStore(corrupted);
    const broadcaster = vi.fn();
    const router = createWorkerRouter({
      keyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: broadcaster,
    });

    await router.ready();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, `duplicate-${duplicate}`), POPUP);
    expect(state).toMatchObject({ ok: false, error: expect.stringMatching(/recovery storage is unavailable/i) });
    expect(broadcaster).not.toHaveBeenCalled();
    expect(approvalStore.save).not.toHaveBeenCalled();
    expect(router._sendOperations()).toEqual([]);
    expect(approvalStore.value()).toEqual(corrupted);
  });

  it('fails closed when restored active records consume {A} and {A,B}', async () => {
    const keyring = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    const firstBody = keyring.confirmSend(SEND_PARAMS).restTransaction;
    const secondBody = structuredClone(firstBody);
    secondBody.transaction.inputs.push({
      ...structuredClone(secondBody.transaction.inputs[0]),
      previousOutpoint: { transactionId: '22'.repeat(32), index: 9 },
    });
    const createdAt = Date.now();
    const operation = (id, intent, restTransaction) => ({
      id,
      approvalId: `${id}-approval`,
      requestId: `${id}-request`,
      origin: `chrome-extension://${RUNTIME}`,
      intent,
      txid: transactionIdFor(restTransaction),
      state: 'broadcasting',
      restTransaction,
      createdAt,
      updatedAt: createdAt,
      expiresAt: null,
      error: null,
    });
    const corrupted = legacyEnvelope([], [
      operation('active-a', { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi }, firstBody),
      operation('active-ab', { toAddress: ADDR, sompi: '90000000' }, secondBody),
    ]);
    const approvalStore = memApprovalStore(corrupted);
    const broadcaster = vi.fn();
    const router = createWorkerRouter({
      keyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: broadcaster,
    });

    await router.ready();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'overlap-a-ab'), POPUP);
    expect(state).toMatchObject({ ok: false, error: expect.stringMatching(/recovery storage is unavailable/i) });
    expect(broadcaster).not.toHaveBeenCalled();
    expect(approvalStore.save).not.toHaveBeenCalled();
    expect(approvalStore.value()).toEqual(corrupted);
  });

  it('fails approval creation closed when trusted session persistence fails', async () => {
    const approvalStore = {
      load: async () => undefined,
      save: async () => { throw new Error('storage unavailable'); },
    };
    const { router } = await fixture({ routerOptions: { approvalStore } });
    const res = await router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'no-store'), PAGE);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/recovery storage is unavailable|safely remember/);
    expect(router._pendingSize()).toBe(0);
  });
});

describe('durable per-origin disconnect', () => {
  it('revokes the real sender origin, cancels its queued signature, and requires a fresh connect', async () => {
    const { router, keyring } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const signing = router.route(makeRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'must not survive disconnect' },
      'sign-before-disconnect',
    ), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const disconnected = await router.route(makeRequest(
      PAGE_MESSAGES.DISCONNECT,
      { origin: 'https://forged.example' },
      'disconnect-origin',
    ), PAGE);
    expect(disconnected).toMatchObject({ ok: true, result: { revoked: true } });
    expect(await keyring.isConnected('https://dapp.example')).toBe(false);
    expect(await keyring.accountsFor('https://dapp.example')).toEqual([]);
    await expect(signing).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/disconnected this site/i),
    });

    const reconnect = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'fresh-connect'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'fresh-state'), POPUP);
    expect(state.result.pending).toEqual([
      expect.objectContaining({ kind: APPROVAL_KINDS.CONNECT, origin: 'https://dapp.example' }),
    ]);
    await router.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT,
      { id: state.result.pending[0].id, approved: false },
      'fresh-decline',
    ), POPUP);
    await expect(reconnect).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/declined/) });
  });

  it('does not acknowledge when durable pending cleanup fails', async () => {
    let value;
    let failWrites = false;
    const approvalStore = {
      load: vi.fn(async () => value),
      save: vi.fn(async (next) => {
        if (failWrites) throw new Error('storage write failed');
        value = structuredClone(next);
      }),
    };
    const { router, keyring } = await fixture({ routerOptions: { approvalStore } });
    await keyring.approveConnection('https://dapp.example');
    const signing = router.route(makeRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'persisted request' },
      'persisted-sign',
    ), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    failWrites = true;

    const disconnected = await router.route(makeRequest(
      PAGE_MESSAGES.DISCONNECT,
      {},
      'disconnect-store-fail',
    ), PAGE);
    expect(disconnected.ok).toBe(false);
    expect(disconnected.error).toMatch(/could not safely remove/i);
    expect(await keyring.isConnected('https://dapp.example')).toBe(true);

    failWrites = false;
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'after-store-fail'), POPUP);
    expect(state.result.pending).toHaveLength(1);
    await router.route(makeRequest(
      POPUP_MESSAGES.CANCEL_APPROVAL,
      { id: state.result.pending[0].id },
      'cleanup-store-fail',
    ), POPUP);
    await expect(signing).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/declined/) });
  });

  it('finishes an already-started connect approval, then revokes it before acknowledging', async () => {
    const base = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await base.importMnemonic(MNEMONIC, PASS);
    let enterApproval;
    let releaseApproval;
    const approvalEntered = new Promise((resolve) => { enterApproval = resolve; });
    const approvalGate = new Promise((resolve) => { releaseApproval = resolve; });
    const keyring = {
      ...base,
      approveConnection: vi.fn(async (origin) => {
        enterApproval();
        await approvalGate;
        return base.approveConnection(origin);
      }),
    };
    const router = createWorkerRouter({
      keyring,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
    });
    const connect = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'racing-connect'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'racing-state'), POPUP);
    const approving = router.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT,
      { id: state.result.pending[0].id, approved: true },
      'racing-approve',
    ), POPUP);
    await approvalEntered;
    const disconnect = router.route(makeRequest(PAGE_MESSAGES.DISCONNECT, {}, 'racing-disconnect'), PAGE);
    releaseApproval();

    await expect(approving).resolves.toMatchObject({ ok: true });
    await expect(connect).resolves.toMatchObject({ ok: true, result: expect.any(Array) });
    await expect(disconnect).resolves.toMatchObject({ ok: true, result: { revoked: true } });
    expect(await base.isConnected('https://dapp.example')).toBe(false);
    expect(await base.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('does not grant a connect prompt captured for a replaced wallet', async () => {
    const { router, keyring } = await fixture();
    const connect = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'wallet-a-connect'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'wallet-a-connect-state'), POPUP);
    await keyring.replaceMnemonic(MNEMONIC_B, PASS, { confirm: true });

    const approval = await router.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT,
      { id: state.result.pending[0].id, approved: true },
      'wallet-b-connect-approval',
    ), POPUP);
    expect(approval.ok).toBe(false);
    expect(approval.error).toMatch(/wallet changed/i);
    await expect(connect).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/wallet changed/i) });
    expect(await keyring.isConnected('https://dapp.example')).toBe(false);
  });

  it('keeps a fresh cross-tab grant when an older connect prompt is approved later', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    await secondKeyring.unlock(PASS);
    const first = createWorkerRouter({
      keyring: firstKeyring,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
    });
    const second = createWorkerRouter({
      keyring: secondKeyring,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
    });

    const staleConnect = first.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'stale-tab-connect'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const staleState = await first.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'stale-tab-state'), POPUP);
    await second.route(makeRequest(PAGE_MESSAGES.DISCONNECT, {}, 'other-tab-disconnect'), PAGE);

    const freshConnect = second.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'fresh-tab-connect'), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const freshState = await second.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'fresh-tab-state'), POPUP);
    await expect(second.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT,
      { id: freshState.result.pending[0].id, approved: true },
      'fresh-tab-approve',
    ), POPUP)).resolves.toMatchObject({ ok: true });
    await expect(freshConnect).resolves.toMatchObject({ ok: true, result: [ADDR] });

    await expect(first.route(makeRequest(
      POPUP_MESSAGES.APPROVE_CONNECT,
      { id: staleState.result.pending[0].id, approved: true },
      'stale-tab-approve',
    ), POPUP)).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/disconnected while the connection request was waiting/i),
    });
    await expect(staleConnect).resolves.toMatchObject({ ok: false });
    expect(await firstKeyring.accountsFor('https://dapp.example')).toEqual([ADDR]);
  });

  it('rejects cross-tab stale message and payment approvals after revoke and reconnect', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    await secondKeyring.unlock(PASS);
    await firstKeyring.approveConnection('https://dapp.example');
    const broadcast = vi.fn();
    const first = createWorkerRouter({
      keyring: firstKeyring,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
      broadcastSignedTransaction: broadcast,
    });
    const second = createWorkerRouter({
      keyring: secondKeyring,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
    });
    const signSpy = vi.spyOn(firstKeyring, 'signMessage');
    const sendSpy = vi.spyOn(firstKeyring, 'confirmSend');

    const reconnect = async (suffix) => {
      await second.route(makeRequest(PAGE_MESSAGES.DISCONNECT, {}, `disconnect-${suffix}`), PAGE);
      const request = second.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, `connect-${suffix}`), PAGE);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const state = await second.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, `state-${suffix}`), POPUP);
      await second.route(makeRequest(
        POPUP_MESSAGES.APPROVE_CONNECT,
        { id: state.result.pending[0].id, approved: true },
        `approve-${suffix}`,
      ), POPUP);
      await request;
    };

    const message = first.route(makeRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'stale authorization' },
      'stale-message',
    ), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const messageState = await first.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'stale-message-state'), POPUP);
    await reconnect('message');
    const messageApproval = await first.route(makeRequest(
      POPUP_MESSAGES.CONFIRM_MESSAGE,
      { id: messageState.result.pending[0].id },
      'stale-message-confirm',
    ), POPUP);
    expect(messageApproval.ok).toBe(false);
    await expect(message).resolves.toMatchObject({ ok: false });
    expect(signSpy).not.toHaveBeenCalled();

    const payment = first.route(makeRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi },
      'stale-payment',
    ), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const paymentState = await first.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'stale-payment-state'), POPUP);
    await reconnect('payment');
    const paymentApproval = await first.route(makeRequest(
      POPUP_MESSAGES.CONFIRM_PENDING_SEND,
      { id: paymentState.result.pending[0].id, params: SEND_PARAMS },
      'stale-payment-confirm',
    ), POPUP);
    expect(paymentApproval.ok).toBe(false);
    await expect(payment).resolves.toMatchObject({ ok: false });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('does not park a connect request whose account read raced with revoke', async () => {
    const base = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await base.importMnemonic(MNEMONIC, PASS);
    await base.approveConnection('https://dapp.example');
    let enterRead;
    let releaseRead;
    let enterRevoke;
    let firstRead = true;
    const readEntered = new Promise((resolve) => { enterRead = resolve; });
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    const revokeEntered = new Promise((resolve) => { enterRevoke = resolve; });
    const keyring = {
      ...base,
      accountsFor: vi.fn(async (origin) => {
        const snapshot = await base.accountsFor(origin);
        if (firstRead) {
          firstRead = false;
          enterRead();
          await readGate;
        }
        return snapshot;
      }),
      revokeConnection: vi.fn(async (origin) => {
        enterRevoke();
        return base.revokeConnection(origin);
      }),
    };
    const router = createWorkerRouter({ keyring, runtimeId: RUNTIME, approvalStore: memApprovalStore() });
    const stale = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 'stale-admission'), PAGE);
    await readEntered;
    const disconnect = router.route(makeRequest(PAGE_MESSAGES.DISCONNECT, {}, 'admission-disconnect'), PAGE);
    await revokeEntered;
    releaseRead();

    await expect(stale).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/disconnected this site while the request was starting/i),
    });
    await expect(disconnect).resolves.toMatchObject({ ok: true, result: { revoked: true } });
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'admission-state'), POPUP);
    expect(state.result.pending).toEqual([]);
  });

  it('does not park a signature whose permission read raced with revoke', async () => {
    const base = createSessionKeyring(memStorage(), { kdfParams: FAST });
    await base.importMnemonic(MNEMONIC, PASS);
    await base.approveConnection('https://dapp.example');
    let enterRead;
    let releaseRead;
    let enterRevoke;
    let firstRead = true;
    const readEntered = new Promise((resolve) => { enterRead = resolve; });
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    const revokeEntered = new Promise((resolve) => { enterRevoke = resolve; });
    const keyring = {
      ...base,
      isConnected: vi.fn(async (origin) => {
        const snapshot = await base.isConnected(origin);
        if (firstRead) {
          firstRead = false;
          enterRead();
          await readGate;
        }
        return snapshot;
      }),
      revokeConnection: vi.fn(async (origin) => {
        enterRevoke();
        return base.revokeConnection(origin);
      }),
    };
    const router = createWorkerRouter({ keyring, runtimeId: RUNTIME, approvalStore: memApprovalStore() });
    const stale = router.route(makeRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'stale signing request' },
      'stale-sign-admission',
    ), PAGE);
    await readEntered;
    const disconnect = router.route(makeRequest(PAGE_MESSAGES.DISCONNECT, {}, 'sign-admission-disconnect'), PAGE);
    await revokeEntered;
    releaseRead();

    await expect(stale).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/disconnected this site while the request was starting/i),
    });
    await expect(disconnect).resolves.toMatchObject({ ok: true, result: { revoked: true } });
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'sign-admission-state'), POPUP);
    expect(state.result.pending).toEqual([]);
  });

  it('waits for an in-flight payment and retains its UNKNOWN recovery record before revoking', async () => {
    let rejectBroadcast;
    const broadcastStarted = vi.fn();
    const broadcastSignedTransaction = vi.fn(async () => {
      broadcastStarted();
      return new Promise((_, reject) => { rejectBroadcast = reject; });
    });
    const { router, keyring } = await fixture({ routerOptions: { broadcastSignedTransaction } });
    await keyring.approveConnection('https://dapp.example');
    const payment = router.route(makeRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi },
      'payment-before-disconnect',
    ), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'payment-state'), POPUP);
    const confirming = router.route(makeRequest(
      POPUP_MESSAGES.CONFIRM_PENDING_SEND,
      { id: state.result.pending[0].id, params: await reviewedSend(router,SEND_PARAMS,state.result.pending[0].id) },
      'payment-confirm',
    ), POPUP);
    await vi.waitFor(() => expect(broadcastStarted).toHaveBeenCalledTimes(1));

    let disconnectSettled = false;
    const disconnect = router.route(makeRequest(
      PAGE_MESSAGES.DISCONNECT,
      {},
      'payment-disconnect',
    ), PAGE).then((result) => { disconnectSettled = true; return result; });
    await Promise.resolve();
    await Promise.resolve();
    expect(disconnectSettled).toBe(false);

    rejectBroadcast(Object.assign(new Error('node response lost'), { outcomeUnknown: true }));
    await expect(confirming).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/UNKNOWN/),
      outcomeUnknown: true,
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(payment).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/UNKNOWN/),
      outcomeUnknown: true,
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(disconnect).resolves.toMatchObject({ ok: true, result: { revoked: true } });
    const after = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'payment-after'), POPUP);
    expect(after.result.walletOperations).toEqual([
      expect.objectContaining({ state: 'unknown', kind: 'dapp-send' }),
    ]);
  });

  it('refuses to sign a queued wallet-A payment after the vault is replaced with wallet B', async () => {
    const broadcaster = vi.fn();
    const { router, keyring } = await fixture({
      routerOptions: { broadcastSignedTransaction: broadcaster },
    });
    await keyring.approveConnection('https://dapp.example');
    const payment = router.route(makeRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: RECIPIENT, sompi: SEND_PARAMS.amountSompi },
      'wallet-a-payment',
    ), PAGE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'wallet-a-state'), POPUP);
    await keyring.replaceMnemonic(MNEMONIC_B, PASS, { confirm: true });

    const confirmation = await router.route(makeRequest(
      POPUP_MESSAGES.CONFIRM_PENDING_SEND,
      { id: state.result.pending[0].id, params: SEND_PARAMS },
      'wallet-b-confirm',
    ), POPUP);
    expect(confirmation.ok).toBe(false);
    expect(confirmation.error).toMatch(/wallet or connected account changed/i);
    await expect(payment).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/wallet or connected account changed/i),
    });
    expect(broadcaster).not.toHaveBeenCalled();
  });
});

describe('page balance is served, not advertised-and-refused', () => {
  it('a connected page gets its account balance as a string', async () => {
    const { router, keyring, fetchBalanceSompi } = await fixture();
    await keyring.approveConnection('https://dapp.example');
    const res = await router.route(makeRequest(PAGE_MESSAGES.GET_BALANCE, {}, 30), PAGE);
    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ confirmed: '4200000000', total: '4200000000' });
    expect(fetchBalanceSompi).toHaveBeenCalledWith(ADDR);
  });

  it('an unconnected page is refused before any fetch', async () => {
    const { router, fetchBalanceSompi } = await fixture();
    const res = await router.route(makeRequest(PAGE_MESSAGES.GET_BALANCE, {}, 31), PAGE);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Not connected/);
    expect(fetchBalanceSompi).not.toHaveBeenCalled();
  });
});

describe('popup flows ride the same router', () => {
  it('getState carries the pending queue and no secrets', async () => {
    const { router } = await fixture();
    const res = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 21), POPUP);
    expect(res.result).toMatchObject({
      locked: false, network: 'mainnet', address: ADDR, pending: [], walletOperations: [],
    });
    expect(JSON.stringify(res)).not.toContain('abandon');
  });

  it('a locked keyring refuses page accounts silently and popup unlock loudly-wrong', async () => {
    const { router, keyring } = await fixture();
    keyring.lock();
    const page = await router.route(makeRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, 22), PAGE);
    expect(page.result).toEqual([]); // silent by contract
    const popup = await router.route(makeRequest(POPUP_MESSAGES.UNLOCK, { passphrase: 'wrong-wrong' }, 23), POPUP);
    expect(popup.ok).toBe(false);
    expect(popup.error).toMatch(/cannot recover/i);
  });

  it('does not sign a wallet-owned send after another tab replaces the vault', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const staleTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const replacingTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await staleTab.importMnemonic(MNEMONIC, PASS);
    const sign = vi.spyOn(staleTab, 'confirmSend');
    const broadcast = vi.fn();
    const router = createWorkerRouter({
      keyring: staleTab,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
      broadcastSignedTransaction: broadcast,
    });
    await replacingTab.replaceMnemonic(MNEMONIC_B, 'replacement passphrase long enough', { confirm: true });

    const result = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND, SEND_PARAMS, 'stale-own-send'), POPUP);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/locked/i);
    expect(sign).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('does not sign a wallet-owned covenant recovery after another tab forgets the vault', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const staleTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const forgettingTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await staleTab.importMnemonic(MNEMONIC, PASS);
    const sign = vi.spyOn(staleTab, 'covenantRedeem');
    const broadcast = vi.fn();
    const router = createWorkerRouter({
      keyring: staleTab,
      runtimeId: RUNTIME,
      approvalStore: memApprovalStore(),
      broadcastSignedTransaction: broadcast,
    });
    await forgettingTab.forgetWallet({ confirm: true });

    const result = await router.route(makeRequest(
      POPUP_MESSAGES.COVENANT_REDEEM,
      { redeemHex: '00' },
      'stale-own-covenant',
    ), POPUP);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/locked/i);
    expect(sign).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('wallet-owned Send signs, journals, and blocks a same-value payment until its receipt is dismissed', async () => {
    const approvalStore = memApprovalStore();
    const broadcaster = vi.fn(async (transaction) => transactionIdFor(transaction));
    const { router } = await fixture({
      routerOptions: { approvalStore, broadcastSignedTransaction: broadcaster },
    });
    const first = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(router), 'own-send-1'), POPUP);
    const second = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND, SEND_PARAMS, 'own-send-2'), POPUP);
    expect(first).toMatchObject({ ok: true, result: { state: 'accepted', txid: expect.any(String) } });
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(new RegExp(`matching payment receipt.*${first.result.txid}`, 'i'));
    expect(second).toMatchObject({ acceptedReceipt: true, txid: first.result.txid });
    expect(broadcaster).toHaveBeenCalledTimes(1);
    expect(approvalStore.value().sendOperations[0]).toMatchObject({
      state: 'accepted', txid: first.result.txid,
    });
  });

  it('retains an interrupted record when the broadcasting marker fails without a later POST', async () => {
    const walletStorage = memStorage();
    const keyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    await keyring.approveConnection('https://dapp.example');
    const approvalStore = oneShotFaultApprovalStore((snapshot) => (
      snapshot.sendOperations.some((operation) => operation.state === 'broadcasting')
    ));
    const firstBroadcaster = vi.fn();
    const first = createWorkerRouter({
      keyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: firstBroadcaster,
    });
    const pageRequest = first.route(makeRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: SEND_PARAMS.toAddress, sompi: SEND_PARAMS.amountSompi },
      'broadcast-marker-page',
    ), PAGE);
    await vi.waitFor(() => expect(first.pendingList()).toHaveLength(1));
    const approvalId = first.pendingList()[0].id;
    const confirmation = await first.route(makeRequest(
      POPUP_MESSAGES.CONFIRM_PENDING_SEND,
      { id: approvalId, params: await reviewedSend(first,SEND_PARAMS,approvalId) },
      'broadcast-marker-popup',
    ), POPUP);

    expect(confirmation).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(pageRequest).resolves.toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: confirmation.txid,
    });
    expect(firstBroadcaster).not.toHaveBeenCalled();
    expect(approvalStore.value().sendOperations).toEqual([
      expect.objectContaining({ state: 'signed', txid: confirmation.txid }),
    ]);

    const restartedKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    const recoveryBroadcaster = vi.fn(async (transaction) => transactionIdFor(transaction));
    const restarted = createWorkerRouter({
      keyring: restartedKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: recoveryBroadcaster,
    });
    await restarted.ready();
    expect(recoveryBroadcaster).not.toHaveBeenCalled();
    expect(approvalStore.value().sendOperations[0]).toMatchObject({ state: 'interrupted', txid: confirmation.txid });
  });

  it('reports UNKNOWN when the signed write commits and then rejects', async () => {
    const approvalStore = oneShotFaultApprovalStore((snapshot) => (
      snapshot.sendOperations.some((operation) => operation.state === 'signed')
    ), { commitBeforeThrow: true });
    const broadcaster = vi.fn();
    const { router } = await fixture({
      routerOptions: { approvalStore, broadcastSignedTransaction: broadcaster },
    });

    const attempted = await router.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(router), 'signed-commit-then-error'),
      POPUP,
    );
    expect(attempted).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(broadcaster).not.toHaveBeenCalled();
    expect(router._sendOperations()).toEqual([
      expect.objectContaining({ state: 'interrupted', txid: attempted.txid }),
    ]);
    expect(approvalStore.value().sendOperations).toEqual([
      expect.objectContaining({ state: 'signed', txid: attempted.txid }),
    ]);
  });

  it('reports UNKNOWN when a definitive rejection cannot replace the durable broadcasting record', async () => {
    const walletStorage = memStorage();
    const keyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    const approvalStore = oneShotFaultApprovalStore((snapshot) => (
      snapshot.sendOperations.some((operation) => operation.state === 'rejected')
    ));
    const rejectedBroadcaster = vi.fn(async () => { throw Object.assign(new Error('node rejected transaction'), { nodeVerdict: true }); });
    const first = createWorkerRouter({
      keyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: rejectedBroadcaster,
    });
    const attempted = await first.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(first), 'rejected-persist-failure'),
      POPUP,
    );

    expect(attempted).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(approvalStore.value().sendOperations).toEqual([
      expect.objectContaining({ state: 'broadcasting', txid: attempted.txid }),
    ]);

    const restartedKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    const recoveryBroadcaster = vi.fn(async (transaction) => transactionIdFor(transaction));
    const restarted = createWorkerRouter({
      keyring: restartedKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: recoveryBroadcaster,
    });
    await restarted.ready();
    expect(recoveryBroadcaster).not.toHaveBeenCalled();
    expect(approvalStore.value().sendOperations[0]).toMatchObject({ state: 'unknown', txid: attempted.txid });
  });

  it('restores a delayed definitive rejection from its settlement timestamp', async () => {
    const walletStorage = memStorage();
    const approvalStore = memApprovalStore();
    let clock = 10_000;
    const keyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASS);
    const firstBroadcaster = vi.fn(async () => {
      clock += 2 * 24 * 60 * 60 * 1000;
      throw Object.assign(new Error('node definitively rejected transaction'), { nodeVerdict: true });
    });
    const first = createWorkerRouter({
      keyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: firstBroadcaster,
      now: () => clock,
    });

    const attempted = await first.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(first), 'delayed-rejection'),
      POPUP,
    );
    expect(attempted).toMatchObject({
      ok: false,
      error: expect.stringMatching(/definitively rejected/i),
    });
    const [stored] = approvalStore.value().sendOperations;
    expect(stored).toMatchObject({
      state: 'rejected',
      updatedAt: clock,
      expiresAt: clock + SEND_OPERATION_RETENTION_MS,
    });
    expect(stored.updatedAt).toBeGreaterThan(stored.createdAt);

    const restartedKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    const restartBroadcaster = vi.fn();
    const restarted = createWorkerRouter({
      keyring: restartedKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: restartBroadcaster,
      now: () => clock,
    });
    const hidden = await restarted.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'locked'), POPUP);
    expect(hidden.result.walletOperations).toEqual([]);
    await restartedKeyring.unlock(PASS);
    const state = await restarted.route(
      makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'delayed-rejection-restart'),
      POPUP,
    );
    expect(state).toMatchObject({
      ok: true,
      result: {
        walletOperations: [expect.objectContaining({ state: 'rejected', txid: stored.txid })],
      },
    });
    expect(restartBroadcaster).not.toHaveBeenCalled();
  });

  it('restores a wallet-owned accepted receipt after popup and browser restart and blocks a fresh send until dismissal', async () => {
    const walletStorage = memStorage();
    const approvalStore = memApprovalStore();
    const firstKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    const firstBroadcaster = vi.fn(async (transaction) => transactionIdFor(transaction));
    const first = createWorkerRouter({
      keyring: firstKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: firstBroadcaster,
    });
    const sent = await first.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(first), 'own-before-close'), POPUP,
    );
    const txid = sent.result.txid;

    // A new router and keyring model a full mobile browser restart. The keyring is locked,
    // so the public transaction ID is hidden until the originating account returns.
    const secondKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    const secondBroadcaster = vi.fn(async (transaction) => transactionIdFor(transaction));
    const second = createWorkerRouter({
      keyring: secondKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: secondBroadcaster,
    });
    const hidden = await second.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'locked'), POPUP);
    expect(hidden.result.walletOperations).toEqual([]);
    await secondKeyring.unlock(PASS);
    const reopened = await second.route(
      makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'popup-reopened'), POPUP,
    );
    expect(reopened.result.walletOperations).toEqual([
      expect.objectContaining({
        kind: 'send', state: 'accepted', txid,
        explorerUrl: `https://kaspa.stream/transactions/${txid}`,
      }),
    ]);
    const duplicate = await second.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, SEND_PARAMS, 'own-blind-retry'), POPUP,
    );
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error).toMatch(new RegExp(`matching payment receipt.*${txid}`, 'i'));
    expect(firstBroadcaster).toHaveBeenCalledTimes(1);
    expect(secondBroadcaster).not.toHaveBeenCalled();

    const dismissed = await second.route(makeRequest(
      POPUP_MESSAGES.DISMISS_SEND_OPERATION,
      { id: reopened.result.walletOperations[0].id },
      'dismiss-receipt',
    ), POPUP);
    expect(dismissed).toMatchObject({ ok: true, result: { txid } });
    const cleared = await second.route(
      makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'popup-after-dismiss'), POPUP,
    );
    expect(cleared.result.walletOperations).toEqual([]);
    expect(approvalStore.value().sendOperations).toEqual([]);
  });

  it('restores an unknown wallet-owned outcome with txid recovery and refuses a blind retry', async () => {
    const walletStorage = memStorage();
    const approvalStore = memApprovalStore();
    let clock = 500_000;
    const firstKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    const firstBroadcaster = vi.fn(async (transaction) => {
      const error = new Error('The node response was lost.');
      error.outcomeUnknown = true;
      error.txid = transactionIdFor(transaction);
      throw error;
    });
    const first = createWorkerRouter({
      keyring: firstKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: firstBroadcaster,
      now: () => clock,
    });
    const attempted = await first.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(first), 'unknown-before-close'), POPUP,
    );
    expect(attempted.ok).toBe(false);
    const [{ txid }] = approvalStore.value().sendOperations;

    clock += SEND_OPERATION_RETENTION_MS + 1;

    const secondKeyring = createSessionKeyring(walletStorage, { kdfParams: FAST });
    const secondBroadcaster = vi.fn();
    const second = createWorkerRouter({
      keyring: secondKeyring,
      runtimeId: RUNTIME,
      approvalStore,
      broadcastSignedTransaction: secondBroadcaster,
      now: () => clock,
    });
    const hidden = await second.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'locked'), POPUP);
    expect(hidden.result.walletOperations).toEqual([]);
    await secondKeyring.unlock(PASS);
    const reopened = await second.route(
      makeRequest(POPUP_MESSAGES.GET_STATE, {}, 'unknown-reopened'), POPUP,
    );
    expect(reopened.result.walletOperations).toEqual([
      expect.objectContaining({ kind: 'send', state: 'unknown', txid }),
    ]);
    const retry = await second.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, {
        ...SEND_PARAMS,
        toAddress: SEND_PARAMS.toAddress.toUpperCase(),
      }, 'unknown-blind-retry'), POPUP,
    );
    expect(retry.ok).toBe(false);
    expect(retry.error).toMatch(new RegExp(`UNKNOWN.*${txid}.*explorer`, 'i'));
    expect(secondBroadcaster).not.toHaveBeenCalled();
  });

  it('blocks a different payment that reuses inputs retained by an UNKNOWN transaction', async () => {
    const ambiguousBroadcaster = vi.fn(async (transaction) => {
      throw Object.assign(new Error('node response lost'), {
        outcomeUnknown: true,
        txid: transactionIdFor(transaction),
      });
    });
    const approvalStore = memApprovalStore();
    const { router } = await fixture({
      routerOptions: { approvalStore, broadcastSignedTransaction: ambiguousBroadcaster },
    });
    const first = await router.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(router), 'input-owner-a'),
      POPUP,
    );
    expect(first).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    const conflicting = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND, {
      ...SEND_PARAMS,
      toAddress: ADDR,
      amountSompi: '90000000',
    }, 'input-owner-b'), POPUP);
    expect(conflicting).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: first.txid,
      error: expect.stringMatching(/already spends these inputs/i),
    });
    expect(ambiguousBroadcaster).toHaveBeenCalledTimes(1);
    expect(router._sendOperations()).toEqual([
      expect.objectContaining({ state: 'unknown', txid: first.txid }),
    ]);
    expect(approvalStore.value().sendOperations).toHaveLength(1);
  });

  it('blocks {A,B} before signing when UNKNOWN already consumes {A}', async () => {
    const ambiguousBroadcaster = vi.fn(async (transaction) => {
      throw Object.assign(new Error('node response lost'), {
        outcomeUnknown: true,
        txid: transactionIdFor(transaction),
      });
    });
    const { router, keyring } = await fixture({
      routerOptions: {
        approvalStore: memApprovalStore(),
        broadcastSignedTransaction: ambiguousBroadcaster,
      },
    });
    const first = await router.route(
      makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(router), 'input-a'),
      POPUP,
    );
    expect(first).toMatchObject({ ok: false, outcomeUnknown: true });

    const sign = vi.spyOn(keyring, 'confirmSend');
    const conflicting = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND, {
      ...SEND_PARAMS,
      utxos: [
        ...SEND_PARAMS.utxos,
        { txid: '22'.repeat(32), index: 9, amountSompi: '500000000' },
      ],
      toAddress: ADDR,
      amountSompi: '90000000',
    }, 'input-ab'), POPUP);

    expect(conflicting).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      txid: first.txid,
      error: expect.stringMatching(/at least one outpoint overlaps/i),
    });
    expect(sign).not.toHaveBeenCalled();
    expect(ambiguousBroadcaster).toHaveBeenCalledTimes(1);
  });
});


// Audit W-01 (2026-12-16): the extension door uses the hosted scheme rule.
describe('audit W-01: the extension refuses http pages', () => {
  it('refuses an http sender before any approval is parked', async () => {
    const { router, openApprovalUi } = await fixture();
    const res = await router.route(
      makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 901),
      { id: RUNTIME, tab: { id: 7 }, origin: 'http://dapp.example' },
    );
    expect(res.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(openApprovalUi).not.toHaveBeenCalled();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 902), POPUP);
    expect(state.result.pending || []).toHaveLength(0);
  });

  it('refuses http loopback in a shipped build', async () => {
    const { router, openApprovalUi } = await fixture();
    const res = await router.route(
      makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 903),
      { id: RUNTIME, tab: { id: 7 }, url: 'http://localhost:5173/app' },
    );
    expect(res.ok).toBe(false);
    expect(openApprovalUi).not.toHaveBeenCalled();
  });

  it('allows http loopback only with the development flag, and never a remote http host', async () => {
    const dev = await fixture({ routerOptions: { allowDevHttp: true } });
    void dev.router.route(
      makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 904),
      { id: RUNTIME, tab: { id: 7 }, origin: 'http://localhost:5173' },
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(dev.openApprovalUi).toHaveBeenCalled();
    const remote = await fixture({ routerOptions: { allowDevHttp: true } });
    const res = await remote.router.route(
      makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 905),
      { id: RUNTIME, tab: { id: 7 }, origin: 'http://dapp.example' },
    );
    expect(res.ok).toBe(false);
  });

  it('an https page still reaches the popup', async () => {
    const { router, openApprovalUi } = await fixture();
    void router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 906), PAGE);
    await new Promise((r) => setTimeout(r, 10));
    expect(openApprovalUi).toHaveBeenCalled();
    const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 907), POPUP);
    expect(state.result.pending[0]).toMatchObject({ kind: APPROVAL_KINDS.CONNECT, origin: 'https://dapp.example' });
  });
});


describe('audit W-06: extension connect window', () => {
  it('a connect request stays parked past 120 seconds and ends at 10 minutes', async () => {
    const { router } = await fixture();
    vi.useFakeTimers();
    try {
      const pageCall = router.route(makeRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, 951), PAGE);
      pageCall.catch(() => {});
      await vi.advanceTimersByTimeAsync(50);
      const pendingNow = async () => (await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 952), POPUP)).result.pending;
      const first = await pendingNow();
      expect(first).toHaveLength(1);
      expect(first[0].expiresAt - first[0].createdAt).toBe(600_000);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS + 5_000);
      expect(await pendingNow()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(600_000 - APPROVAL_TIMEOUT_MS);
      expect(await pendingNow()).toHaveLength(0);
      const res = await pageCall;
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the signing window is still 120 seconds', () => {
    expect(APPROVAL_TIMEOUT_MS).toBe(120_000);
  });
});

describe('Interrupted payment lookup', () => {
  it('prevents a silent repeat after the worker wakes and never stores spend authority', async () => {
    const approvalStore = memApprovalStore();
    const seen = [];
    const submit = vi.fn(async tx => {
      seen.push(approvalStore.value());
      throw Object.assign(new Error('response lost'),{txid:transactionIdFor(tx), outcomeUnknown:true});
    });
    const {router} = await fixture({routerOptions:{approvalStore,broadcastSignedTransaction:submit}});
    const first = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,await reviewedSend(router),'first'),POPUP);
    expect(first).toMatchObject({ok:false,outcomeUnknown:true});
    expect(seen).toHaveLength(1);
    expect(JSON.stringify([...seen,approvalStore.value()])).not.toContain('signatureScript');
    const before = approvalStore.value().sendOperations[0];
    const lookup = vi.fn(async () => ({transaction_id:first.txid,is_accepted:true,
      inputs:[{previous_outpoint_hash:'11'.repeat(32),previous_outpoint_index:0}]}));
    lookup.mockResolvedValueOnce({transaction_id:first.txid,is_accepted:true,inputs:[]});
    const {router:restart}=await fixture({routerOptions:{approvalStore,broadcastSignedTransaction:submit,lookupTransaction:lookup}});
    await restart.ready();
    expect(lookup).not.toHaveBeenCalled();
    const again = await restart.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,
      {...SEND_PARAMS,utxos:[{...SEND_PARAMS.utxos[0],index:5}]},'again'),POPUP);
    expect(again).toMatchObject({ok:false,outcomeUnknown:true,txid:first.txid});
    const msg = (type,id)=>makeRequest(type,{id:before.id},id);
    expect((await restart.route(msg(POPUP_MESSAGES.DISMISS_SEND_OPERATION,'dismiss'),POPUP)).ok).toBe(false);
    expect((await restart.route(msg(POPUP_MESSAGES.CHECK_SEND_OPERATION,'wrong caller'),PAGE)).ok).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    expect((await restart.route(msg(POPUP_MESSAGES.CHECK_SEND_OPERATION,'mismatch'),POPUP)).ok).toBe(false);
    expect(approvalStore.value().sendOperations[0].state).toBe('unknown');
    expect((await restart.route(msg(POPUP_MESSAGES.CHECK_SEND_OPERATION,'exact'),POPUP)).ok).toBe(true);
    expect(approvalStore.value().sendOperations[0]).toMatchObject({state:'accepted',txid:first.txid});
    expect(submit).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('serializes competing approval clicks even when coin selection changes', async () => {
    const approvalStore=memApprovalStore();
    const {router,broadcastSignedTransaction} = await fixture({routerOptions:{approvalStore}});
    const payments = await Promise.all([0,1].map(index => reviewedSend(router,
      {...SEND_PARAMS,utxos:[{...SEND_PARAMS.utxos[0],index}]})));
    const attempts = await Promise.all(payments.map((params,index) =>
      router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,params,'race-'+index),POPUP)));
    expect(attempts.filter(r=>r.ok)).toHaveLength(1);
    expect(broadcastSignedTransaction).toHaveBeenCalledOnce();
    expect(approvalStore.value().sendOperations).toHaveLength(1);
  });
});

it('binds an extension approval to the original input slots and transaction before asynchronous checks', async () => {
  const {router,keyring} = await fixture();
  await keyring.approveConnection('https://dapp.example');
  const payload = {txJsonString:'{"value":"10"}',options:{signInputs:[{index:0,sighashType:1}]}};
  const original = structuredClone(payload);
  const review = router.route(makeRequest(PAGE_MESSAGES.SIGN_PSKT,payload,'snapshot'), PAGE);
  payload.txJsonString = '{"value":"11"}';
  payload.options.signInputs[0].sighashType = 3;
  await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
  const pending = router.pendingList()[0];
  expect(pending.payload).toEqual(original);
  await router.route(makeRequest(POPUP_MESSAGES.CANCEL_APPROVAL,{id:pending.id},'cancel'),POPUP);
  expect((await review).ok).toBe(false);
});

it('keeps new receipts and recovery actions bound to the unlocked originating wallet', async () => {
  const approvalStore = memApprovalStore();
  const lookup = vi.fn();
  const submit = vi.fn(async tx => {
    throw Object.assign(new Error('response lost'),{txid:transactionIdFor(tx), outcomeUnknown:true});
  });
  const {router,keyring} = await fixture({routerOptions:{
    approvalStore,broadcastSignedTransaction:submit,lookupTransaction:lookup,
  }});
  const read = async () => (await router.route(makeRequest(POPUP_MESSAGES.GET_STATE,{},'state'),POPUP)).result;
  const first = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,await reviewedSend(router),'first'),POPUP);
  const receipt = (await read()).walletOperations[0];
  expect(receipt.txid).toBe(first.txid);
  keyring.lock();
  const locked = await read();
  expect(locked.walletOperations).toEqual([]);
  expect(locked.hasUnresolvedPayment).toBe(true);
  expect(JSON.stringify(locked)).not.toContain(first.txid);
  await keyring.unlock(PASS);
  await keyring.replaceMnemonic(MNEMONIC_B,PASS,{confirm:true});
  const second = await read();
  expect(second.walletOperations).toEqual([]);
  expect(JSON.stringify(second)).not.toContain(first.txid);
  for (const type of [POPUP_MESSAGES.CHECK_SEND_OPERATION,POPUP_MESSAGES.DISMISS_SEND_OPERATION]) {
    const response = await router.route(makeRequest(type,{id:receipt.id},'other'),POPUP);
    expect(response.ok).toBe(false);
    expect(JSON.stringify(response)).not.toContain(first.txid);
  }
  expect(lookup).not.toHaveBeenCalled();
  await keyring.replaceMnemonic(MNEMONIC,PASS,{confirm:true});
  expect((await read()).walletOperations).toMatchObject([{state:'unknown',txid:first.txid}]);
  expect(submit).toHaveBeenCalledOnce();
});

async function reviewedSend(router, params = SEND_PARAMS, approvalId = null) {
  const built = await router.route(makeRequest(POPUP_MESSAGES.BUILD_SEND,
    {...params,approvalId},'build-review'),POPUP);
  expect(built.ok).toBe(true);
  return {...params,reviewId:built.result.reviewId,observedAt:built.result.reviewedAt};
}

describe('exact one-use popup payment review', () => {
  it.each([
    'different ID', 'same ID', 'copied error', 'unrelated attempt', 'failed write',
  ])('reservation conflict with %s protects the correct operation on restart', async (scenario) => {
    const chain = createPendingChain();
    const txid = 'bb'.repeat(32);
    const prior = scenario === 'same ID' ? txid : 'aa'.repeat(32);
    const attempted = scenario === 'unrelated attempt' ? 'cc'.repeat(32) : txid;
    const inputs = SEND_PARAMS.utxos.map(coin => ({ previousOutpoint: { transactionId: coin.txid, index: coin.index } }));
    const transaction = { inputs, outputs: [] };
    chain.accepted(prior, transaction);
    const approvalStore = scenario === 'failed write'
      ? oneShotFaultApprovalStore(snapshot => snapshot.sendOperations.some(op => op.state === 'rejected'))
      : memApprovalStore();
    const transport = vi.fn();
    const open = () => createWorkerRouter({
      runtimeId: RUNTIME, approvalStore,
      keyring: {
        locked: () => false,
        withCurrentWallet: callback => callback(),
        receiveAddress: () => ({ signingAddress: ADDR }),
        buildSend: () => ({ preview: { binding: 'review', inputs } }),
        confirmSend: () => ({ restTransaction: { transaction } }),
      },
      computeTransactionId: () => txid,
      broadcastSignedTransaction: async body => {
        try {
          return await chain.submit(attempted, body.transaction, transport);
        } catch (error) {
          if (scenario === 'copied error') throw Object.assign(new Error(error.message), error);
          throw error;
        }
      },
    });
    const router = open();
    const attempt = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND, await reviewedSend(router), 'stale-input'), POPUP);
    const refused = scenario === 'different ID';
    expect(attempt.ok).toBe(false);
    if (refused) {
      expect(attempt.error).toMatch(/not submitted/i);
      expect(attempt.outcomeUnknown).toBeFalsy();
    } else {
      expect(attempt).toMatchObject({ outcomeUnknown: true, txid });
      if (scenario === 'failed write') expect(attempt.error).toMatch(/stopped locally/i);
    }
    const reopened = open();
    await reopened.ready();
    expect(reopened._sendOperations()).toMatchObject([{ txid, state: refused ? 'rejected' : 'unknown' }]);
    const { id } = reopened._sendOperations()[0];
    const dismissed = await reopened.route(makeRequest(POPUP_MESSAGES.DISMISS_SEND_OPERATION, { id }, 'dismiss-review'), POPUP);
    expect(dismissed.ok).toBe(refused);
    expect(approvalStore.value().sendOperations).toHaveLength(refused ? 0 : 1);
    expect(transport).not.toHaveBeenCalled();
    expect(() => chain.assertAvailable(inputs)).toThrow(prior);
  });

  it('reserves the selected subset and leaves unselected coins available', async () => {
    const {router,broadcastSignedTransaction} = await fixture();
    const params = {...SEND_PARAMS,utxos:[...SEND_PARAMS.utxos,
      {txid:'22'.repeat(32),index:3,amountSompi:'42000000'}]};
    const approved = await reviewedSend(router, params);
    const result = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,approved,'selected'),POPUP);
    expect(result.ok).toBe(true);
    expect(router._sendOperations()[0].inputKey).toBe('11'.repeat(32)+':0');
    expect(broadcastSignedTransaction).toHaveBeenCalledOnce();
  });

  it.each(['missing','changed','expired','clock','wrong request','old observation','missing observation','early observation','future observation'])('rejects %s review before signing', async mode => {
    let time = 5000;
    const {router,keyring,broadcastSignedTransaction} = await fixture({routerOptions:{now:()=>time}});
    const sign = vi.spyOn(keyring,'confirmSend');
    const params = await reviewedSend(router,SEND_PARAMS,mode === 'wrong request' ? 'different-site' : null);
    if (mode === 'missing') delete params.reviewId;
    if (mode === 'missing observation') delete params.observedAt;
    if (mode === 'old observation') time += 10000;
    if (mode === 'early observation') params.observedAt--;
    if (mode === 'future observation') params.observedAt++;
    if (mode === 'changed') params.amountSompi = '100000001';
    if (mode === 'expired') time += APPROVAL_TIMEOUT_MS;
    if (mode === 'clock') time--;
    const result = await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,params,'verify'),POPUP);
    expect(result.ok).toBe(false);
    expect(sign).not.toHaveBeenCalled();
    expect(broadcastSignedTransaction).not.toHaveBeenCalled();
  });

  it('consumes a review even after a definitive refusal', async () => {
    const submit = vi.fn(async () => { throw Object.assign(new Error('Refused'),{nodeVerdict:true}); });
    const {router,keyring} = await fixture({routerOptions:{broadcastSignedTransaction:submit}});
    const params = await reviewedSend(router);
    const sign = vi.spyOn(keyring,'confirmSend');
    for (const id of ['one','two']) await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_SEND,params,id),POPUP);
    expect(sign).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });
});

describe('exact one-use popup covenant review', () => {
  it.each(['missing','changed','expired','clock','wrong input','fee','sender changed'])(
    'rejects %s claim review before invoking the signer', async mode => {
      let time = 5000;
      const {router,keyring,broadcastSignedTransaction} = await fixture({routerOptions:{now:()=>time}});
      const sign = vi.spyOn(keyring,'covenantRedeem');
      const p = { redeemHex:'51',kind:'singlesig',toAddress:ADDR,utxos:SEND_PARAMS.utxos };
      const review = await router.route(makeRequest(POPUP_MESSAGES.COVENANT_PREVIEW,p,'review'),POPUP);
      expect(review.ok).toBe(true);
      p.reviewId = review.result.reviewId;
      p.observedAt = review.result.reviewedAt;
      if (mode === 'missing') delete p.reviewId;
      if (mode === 'changed') p.toAddress = RECIPIENT;
      if (mode === 'fee') p.feeSompi = '1400000';
      if (mode === 'wrong input') p.utxos = [{...p.utxos[0],index:1}];
      if (mode === 'sender changed') {
        await keyring.forgetWallet({confirm:true});
        await keyring.importMnemonic(MNEMONIC_B,PASS);
      }
      if (mode === 'expired') time += APPROVAL_TIMEOUT_MS;
      if (mode === 'clock') time--;
      const result = await router.route(makeRequest(POPUP_MESSAGES.COVENANT_REDEEM,p,'verify'),POPUP);
      expect(result.ok).toBe(false);
      expect(sign).not.toHaveBeenCalled();
      expect(broadcastSignedTransaction).not.toHaveBeenCalled();
    });
  it('allows the exact claim once and never after the worker restarts', async () => {
    const {router,keyring} = await fixture();
    const sign = vi.spyOn(keyring,'covenantRedeem').mockImplementation(() => { throw new Error('test refusal'); });
    const params = { redeemHex:'51',kind:'singlesig',toAddress:ADDR,utxos:SEND_PARAMS.utxos };
    const review = await router.route(makeRequest(POPUP_MESSAGES.COVENANT_PREVIEW,params,'review'),POPUP);
    params.reviewId = review.result.reviewId;
    params.observedAt = review.result.reviewedAt;
    for (const id of ['one','two']) await router.route(makeRequest(POPUP_MESSAGES.COVENANT_REDEEM,params,id),POPUP);
    expect(sign).toHaveBeenCalledOnce();
    const restarted = await fixture();
    const again = vi.spyOn(restarted.keyring,'covenantRedeem');
    await restarted.router.route(makeRequest(POPUP_MESSAGES.COVENANT_REDEEM,params,'after-restart'),POPUP);
    expect(again).not.toHaveBeenCalled();
  });
});

it('duplicate dapp receipt checks never refresh a one-minute idle lock', async () => {
  let clock = 5000;
  const now = () => clock;
  const keyring = createSessionKeyring(memStorage(),{kdfParams:FAST,now});
  await keyring.importMnemonic(MNEMONIC,PASS);
  await keyring.setSettings({autoLockMinutes:1});
  await keyring.approveConnection(PAGE.origin);
  const router = createWorkerRouter({
    keyring, runtimeId:RUNTIME, now, openApprovalUi:vi.fn(),
    broadcastSignedTransaction:async tx=>transactionIdFor(tx),
  });
  const request = id => router.route(makeRequest(PAGE_MESSAGES.SEND_KASPA,
    {toAddress:RECIPIENT,sompi:SEND_PARAMS.amountSompi},id),PAGE);
  const first = request('first');
  await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
  const id = router.pendingList()[0].id;
  await router.route(makeRequest(POPUP_MESSAGES.CONFIRM_PENDING_SEND,{
    id, params:await reviewedSend(router,SEND_PARAMS,id),
  },'consent'),POPUP);
  expect((await first).ok).toBe(true);
  clock += 59000;
  expect((await request('duplicate')).error).toMatch(/payment receipt/);
  clock += 2000;
  expect((await keyring.getState()).locked).toBe(true);
});
