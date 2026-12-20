import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_REQUEST_TIMEOUT_MS } from '../approvalContract.js';
import { PAGE_MESSAGES as T, POPUP_MESSAGES as P, makeRequest, makeResponse } from '../messages.js';
import { createWorkerRouter } from '../workerRouter.js';

const origin = 'https://review.invalid';
const caller = { id: 'isolated', origin, tab: { id: 8 } };
const connect = makeRequest(T.REQUEST_ACCOUNTS, {}, 'original');
const cancel = makeRequest(T.CANCEL_REQUEST, { requestId: connect.id }, 'cancel');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('withdrawal while admitting an extension request', () => {
  it.each([T.REQUEST_ACCOUNTS, T.SIGN_MESSAGE, T.SIGN_PSKT, T.SEND_KASPA])(
    'cancels %s during an account read without ever opening the approval UI', async type => {
      const lookup = Promise.withResolvers();
      const read = vi.fn(() => lookup.promise);
      const openApprovalUi = vi.fn();
      const router = createWorkerRouter({
        runtimeId: caller.id, openApprovalUi,
        keyring: { accountsFor: read, isConnected: read },
      });
      const reply = router.route(makeRequest(type, { message: 'Fixture review', txJsonString: '{}' }, connect.id), caller);
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      const other = { ...caller, origin: 'https://other.invalid' };
      expect((await router.route(cancel, other)).result).toEqual({ cancelled: false });
      expect((await router.route(cancel, caller)).result).toEqual({ cancelled: true });
      lookup.resolve(type === T.REQUEST_ACCOUNTS ? [] : true);
      expect(await reply).toMatchObject({ ok: false, error: expect.stringMatching(/cancel/i) });
      expect(openApprovalUi).not.toHaveBeenCalled();
      expect(router.pendingList()).toEqual([]);
    },
  );

  it('lets cancellation win while the initial trusted storage write is pending', async () => {
    const write = Promise.withResolvers();
    const openApprovalUi = vi.fn();
    const entries = [];
    const router = createWorkerRouter({
      runtimeId: caller.id, openApprovalUi, keyring: { accountsFor: async () => [] },
      approvalStore: {
        load: async () => undefined,
        save: async data => {
          entries.push(data.items.length);
          if (data.items.length > 0) await write.promise;
        },
      },
    });
    const reply = router.route(connect, caller);
    await vi.waitFor(() => expect(entries.at(-1)).toBe(1));
    const withdrawn = router.route(cancel, caller);
    await vi.waitFor(() => expect(router.pendingList()).toEqual([]));
    write.resolve();
    expect((await withdrawn).result).toEqual({ cancelled: true });
    expect((await reply).error).toMatch(/cancel/i);
    expect(entries.at(-1)).toBe(0);
    expect(openApprovalUi).not.toHaveBeenCalled();
  });
});

async function environment(relay = false) {
  const page = Object.assign(new EventTarget(), {
    location: { origin, href: origin + '/chess?round=3#board' },
    document: new EventTarget(), crypto: globalThis.crypto, postMessage: vi.fn(),
  });
  vi.stubGlobal('window', page);
  vi.stubGlobal('self', page);
  const event = data => page.dispatchEvent(Object.assign(new Event('message'), { source: page, origin, data }));
  const posted = () => page.postMessage.mock.calls.map(([envelope]) => envelope.msg);
  const reply = (id, value) => event({ channel: 'covex-relay:ext->page', response: makeResponse(id, value) });
  if (!relay) await import('../../../../../wallet/extension/src/inject.js');
  return { page, posted, reply, event };
}

describe('extension review lifecycle', () => {
  it('rejects a reply that beats the suspended timer after expiry, even without a focus event', async () => {
    vi.useFakeTimers();
    const { page, posted, reply } = await environment();
    const sign = page.covex.signMessage('isolated marker');
    const original = posted()[0];
    vi.setSystemTime(Date.now() + APPROVAL_REQUEST_TIMEOUT_MS);
    reply(original.id, 'late');
    await expect(sign).rejects.toMatchObject({ outcomeUnknown: true, signatureOutcomeUnknown: true });
    expect(posted()[1]).toMatchObject({ type: T.CANCEL_REQUEST, payload: { requestId: original.id } });
    const retry = page.covex.signMessage('isolated marker');
    sign.cancelCovexReview();
    reply(original.id, 'stale');
    reply(posted()[2].id, 'reviewed');
    await expect(retry).resolves.toBe('reviewed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['route', 'timeout', 'pagehide', 'cancel'])('never implies a payment failed on %s', async mode => {
    vi.useFakeTimers();
    const { page, posted, reply } = await environment();
    const payment = page.covex.sendKaspa('isolated', 3);
    const rejected = expect(payment).rejects.toMatchObject({ outcomeUnknown: true });
    if (mode === 'route') {
      page.location.href += '-other';
      reply(posted()[0].id, 'late');
    }
    if (mode === 'timeout') vi.advanceTimersByTime(APPROVAL_REQUEST_TIMEOUT_MS);
    if (mode === 'pagehide') page.dispatchEvent(new Event('pagehide'));
    if (mode === 'cancel') payment.cancelCovexReview();
    await rejected;
    expect(posted().map(msg => msg.type)).toEqual([T.SEND_KASPA, T.CANCEL_REQUEST]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps UNKNOWN when an invalidated relay throws synchronously', async () => {
    const { page, event } = await environment(true);
    vi.stubGlobal('chrome', { runtime: {
      onMessage: { addListener() {} }, sendMessage() { throw new Error('Extension closed'); },
    } });
    await import('../../../../../wallet/extension/src/content.js');
    event({ channel: 'covex-relay:page->ext', msg: makeRequest(T.SEND_KASPA, {}, 'isolated') });
    expect(page.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      response: expect.objectContaining({ id: 'isolated', ok: false, outcomeUnknown: true }),
    }), origin);
  });
});

describe('the last asynchronous wait before using an extension approval', () => {
  const panel = { id: caller.id, url: 'chrome-extension://isolated/popup.html' };
  const pageA = { ...caller, documentId: 'original-frame', frameId: 0 };
  const pageB = { ...caller, tab: { id: 9 }, documentId: 'another-frame', frameId: 0 };
  const payment = { toAddress: 'covenant:' + '11'.repeat(32), sompi: '10' };
  const digests = [{ index: 0, sighashHex: '00'.repeat(32) }];
  const cases = [
    [T.REQUEST_ACCOUNTS, {}, P.APPROVE_CONNECT, { approved: true }],
    [T.SIGN_MESSAGE, { message: 'Check the review' }, P.CONFIRM_MESSAGE, {}],
    [T.SIGN_PSKT, { txJsonString: '{}' }, P.CONFIRM_PSKT, { expectedDigests: digests }],
    [T.SEND_KASPA, payment, P.CONFIRM_PENDING_SEND,
      { params: { ...payment, utxos: [{ txid: '22'.repeat(32), index: 1 }] } }],
  ];

  function setup(pause) {
    let now = Date.now();
    const waiting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let queued = false;
    const wait = async () => { waiting.resolve(); await resume.promise; };
    const acted = vi.fn(() => 'reviewed');
    const keyring = {
      accountsFor: async () => [],
      isConnected: async () => true,
      signMessage: acted, approveConnection: acted, confirmSend: acted,
      signPskt: () => ({ signedJson: acted() }),
      signPsktSummary: () => ({ summary: { feeSompi: 1 }, digests }),
      async withConnectedAccount(_site, _binding, task) {
        if (pause === 'account') await wait();
        return task('fixture');
      },
    };
    const router = createWorkerRouter({
      runtimeId: caller.id, keyring, now: () => now,
      approvalStore: {
        load: async () => undefined,
        save: async data => {
          if (data.items.length) queued = true;
          if (queued && data.items.length === 0 && pause === 'storage') await wait();
        },
      },
      broadcastSignedTransaction: async () => { throw new Error('No broadcasts in this fixture'); },
    });
    return { router, acted, waiting, resume, advance: () => { now += 700000; } };
  }

  for (const phase of ['storage', 'account']) {
    for (const operation of ['cancel', 'expire']) {
      it.each(phase === 'account' ? cases.slice(1) : cases)(
        operation + ' during ' + phase + ' prevents %s',
        async (request, data, decision, args) => {
          const { router, acted, waiting, resume, advance } = setup(phase);
          const reply = router.route(makeRequest(request, data, connect.id), pageA);
          await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
          const [{ id }] = router.pendingList();
          const confirm = router.route(makeRequest(decision, { id, ...args }, 'action'), panel);
          await waiting.promise;
          const withdrawal = operation === 'cancel' ? await router.route(cancel, pageA) : null;
          if (!withdrawal) advance();
          resume.resolve();
          const [original, popup] = await Promise.all([reply, confirm]);
          expect(acted).not.toHaveBeenCalled();
          if (withdrawal) expect(withdrawal.result).toEqual({ cancelled: true });
          for (const res of [original, popup]) {
            expect(res.ok).toBe(false);
            expect(res.error).toMatch(operation === 'cancel' ? /cancel/i : /timed out/i);
          }
          expect(router.pendingList()).toHaveLength(0);
        },
      );
    }
  }

  it('allows a second trusted popup to decline before the final account check completes', async () => {
    const { router, waiting, resume, acted } = setup('account');
    const page = router.route(makeRequest(T.SIGN_MESSAGE, { message: 'Fixture review' }, connect.id), pageA);
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
    const [{ id }] = router.pendingList();
    const confirm = router.route(makeRequest(P.CONFIRM_MESSAGE, { id }, 'first'), panel);
    await waiting.promise;
    const stop = await router.route(makeRequest(P.CANCEL_APPROVAL, { id }, 'cancel'), { ...panel, tab: { id: 33 } });
    expect(stop.ok).toBe(true);
    expect((await page).error).toMatch(/cancel/i);
    resume.resolve();
    expect((await confirm).error).toMatch(/cancel/i);
    expect(acted).not.toHaveBeenCalled();
  });

  it('cancels only the requesting document while a second tab reviews its own request', async () => {
    const { router, acted } = setup();
    const first = router.route(makeRequest(T.SIGN_MESSAGE, { message: 'First review' }, connect.id), pageA);
    const second = router.route(makeRequest(T.SIGN_PSKT, { txJsonString: '{}' }, 'second'), pageB);
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(2));
    const { id } = router.pendingList().find(item => item.kind === 'signPskt');
    for (const other of [pageB, { ...pageA, documentId: 'replacement' }, { ...pageA, frameId: 1 }]) {
      expect((await router.route(cancel, other)).result).toEqual({ cancelled: false });
    }
    expect((await router.route(cancel, pageA)).result).toEqual({ cancelled: true });
    expect((await first).ok).toBe(false);
    expect((await router.route(makeRequest(P.CONFIRM_PSKT, { id, expectedDigests: digests }, 'approve'), panel)).ok).toBe(true);
    expect((await second).result).toBe('reviewed');
    expect(acted).toHaveBeenCalledOnce();
    expect(router.pendingList()).toHaveLength(0);
  });
});
