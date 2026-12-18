import { it, expect, vi } from 'vitest';
import { createHostedWalletConnection, URL_RESULT_PREFIX } from '../hostedProvider.js';
import { makeUrlResponse, readUrlRequest, parseUrlReturnHash, NONCE_PARAM, RETURN_PARAM } from '../returnUrl.js';
import { createRequestFlow } from '../../../../../wallet/web/requestMode.js';

function setup() {
  const values = new Map();
  const storage = { getItem: k => values.get(k), setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) };
  const host = Object.assign(new EventTarget(), {
    location: new URL('https://studio.example/chess/7?side=b#play'),
    navigator: { userAgent: 'Mobile Safari' }, document: new EventTarget(),
  });
  const popup = { closed: false, close: vi.fn() };
  const openWindow = vi.fn(() => popup);
  const conn = createHostedWalletConnection({ walletOrigin: 'https://wallet.example',
    walletUrl: 'https://wallet.example/', hostWindow: host, urlStore: storage,
    openWindow, requestTimeoutMs: 2000 });
  const promise = conn.provider.signPskt({ txJsonString: '{}' });
  const url = new URL(openWindow.mock.calls[0][0]);
  const nonce = url.searchParams.get(NONCE_PARAM);
  const id = readUrlRequest(url.hash).id;
  const response = makeUrlResponse({ nonce, id, ok: true, result: 'signed' });
  return { host, popup, conn, promise, url, storage, response };
}

for (const event of ['focus', 'visibilitychange', 'pageshow']) {
  it('resolves a paused phone on ' + event + ' even if storage events were missed', async () => {
    const { host, storage, response, promise, url } = setup();
    expect(url.searchParams.get(RETURN_PARAM)).toBe('https://studio.example/chess/7?side=b');
    const target = event === 'visibilitychange' ? host.document : host;
    const key = URL_RESULT_PREFIX + response.nonce;
    storage.setItem(key, JSON.stringify({ ...response, id: 'another', result: 'wrong' }));
    target.dispatchEvent(new Event(event));
    storage.setItem(key, JSON.stringify(response));
    target.dispatchEvent(new Event(event));
    await expect(promise).resolves.toBe('signed');
    expect(host.location.hash).toBe('#play');
    expect(storage.getItem(key)).toBeUndefined();
  });
}

it('returns a detached tab to the requesting route without dropping the result', async () => {
  const { host, conn, promise, response, url } = setup();
  const win = { location: { search: url.search, replace: vi.fn() }, close: vi.fn(),
    document: { getElementById: () => null, body: { classList: { add() {}, remove() {} } } } };
  const actions = [];
  const flow = createRequestFlow({ win, allowedOrigins: [host.location.origin], schedule: fn => actions.push(fn) });
  flow.finishUrl(response);
  actions.forEach(fn => fn());
  const back = new URL(win.location.replace.mock.calls[0][0]);
  expect(back.origin + back.pathname + back.search).toBe(url.searchParams.get(RETURN_PARAM));
  expect(parseUrlReturnHash(back.hash)).toEqual(response);
  conn.cancelSigning();
  await expect(promise).rejects.toMatchObject({ cancelled: true });
});

it('bounds a lost mobile request, even with no visible popup', async () => {
  vi.useFakeTimers();
  try {
    const { promise } = setup();
    const assertion = expect(promise).rejects.toThrow(/time/i);
    await vi.advanceTimersByTimeAsync(2100);
    await assertion;
  } finally { vi.useRealTimers(); }
});
