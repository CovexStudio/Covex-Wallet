// hostedConnectReturn.test.js - owner t35u, the site side of Connect: a desktop browser opens the
// wallet in a window on the approve screen; a phone (or a blocked window) sends this same tab to
// the wallet and the wallet brings it back. Nothing here may navigate a page away unasked.
import { describe, it, expect, vi } from 'vitest';
import { createHostedWalletConnection } from '../hostedProvider.js';
import { PAGE_MESSAGES } from '../../ext/messages.js';
import { HOSTED_KINDS, makeHostedResponse, makeReady } from '../protocol.js';
import { NONCE_PARAM, REQUEST_PARAM, RETURN_PARAM } from '../returnUrl.js';

const WALLET_ORIGIN = 'https://wallet.covex.studio';
const PAGE = 'https://covex.studio/c/chess?tab=2#board';
const ADDR = `kaspa:q${'p'.repeat(60)}`;

function makeHost({ activation = { isActive: true }, ua = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120' } = {}) {
  const listeners = { message: new Set(), pageshow: new Set(), storage: new Set() };
  return {
    listeners,
    location: { href: PAGE },
    navigator: { userAgent: ua, maxTouchPoints: 0, userActivation: activation },
    addEventListener: (t, fn) => { listeners[t]?.add(fn); },
    removeEventListener: (t, fn) => { listeners[t]?.delete(fn); },
    deliver: (data, source) => { for (const fn of [...listeners.message]) fn({ data, origin: WALLET_ORIGIN, source }); },
    pageshow: (persisted) => { for (const fn of [...listeners.pageshow]) fn({ persisted }); },
    focus: vi.fn(),
  };
}

function makeWallet(host, { answer = [ADDR] } = {}) {
  const win = {
    closed: false,
    postMessage(msg) {
      if (msg.kind === HOSTED_KINDS.HELLO) host.deliver(makeReady(), win);
      if (msg.kind === HOSTED_KINDS.REQUEST) host.deliver(makeHostedResponse(msg.id, answer), win);
    },
    focus: vi.fn(),
    close: vi.fn(() => { win.closed = true; }),
  };
  return win;
}

function setup({ host = makeHost(), blockPopup = false, connectMode, record } = {}) {
  const navigated = [];
  const opened = [];
  const openWindow = vi.fn((url) => {
    if (blockPopup) return null;
    const w = makeWallet(host);
    opened.push({ url, w });
    return w;
  });
  const beginRedirect = vi.fn(() => record === undefined ? ({ nonce: 'c'.repeat(32), returnUrl: PAGE }) : record);
  const conn = createHostedWalletConnection({
    walletOrigin: WALLET_ORIGIN,
    walletUrl: `${WALLET_ORIGIN}/`,
    hostWindow: host,
    openWindow,
    store: null,
    beginRedirect,
    navigate: (u) => navigated.push(u),
    connectMode,
    handshakeTimeoutMs: 500,
    requestTimeoutMs: 500,
  });
  return { host, conn, openWindow, opened, navigated, beginRedirect };
}

describe('desktop: the wallet window opens on the approve screen', () => {
  it('opens the window with the popup request and the exact page to return to', async () => {
    const s = setup();
    const accounts = await Promise.all([s.conn.provider.requestAccounts()]);
    expect(accounts[0]).toEqual([ADDR]);
    expect(s.opened).toHaveLength(1);
    const url = new URL(s.opened[0].url);
    expect(url.origin).toBe(WALLET_ORIGIN);
    expect(url.searchParams.get(REQUEST_PARAM)).toBe('popup');
    expect(url.searchParams.get(RETURN_PARAM)).toBe(PAGE);
    expect(s.navigated).toEqual([]);
  });

  it('the connect click (openNow with purpose connect) opens the same approve address', () => {
    const s = setup();
    expect(s.conn.openNow({ purpose: 'connect' })).toBe(true);
    expect(new URL(s.opened[0].url).searchParams.get(REQUEST_PARAM)).toBe('popup');
  });

  it('a signing or send prepare keeps the plain wallet address, no request mode', () => {
    const s = setup();
    expect(s.conn.openNow()).toBe(true);
    expect(s.opened[0].url).toBe(`${WALLET_ORIGIN}/`);
  });

  it('a wallet window that closes itself after approving does not break the connect', async () => {
    const s = setup();
    const p = s.conn.provider.requestAccounts();
    await p;
    s.opened[0].w.close();
    expect(await s.conn.provider.getAccounts()).toEqual([ADDR]);
  });
});

describe('same tab: phones, installed apps and a blocked window', () => {
  const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

  it('a phone goes to the wallet in this tab with a nonce and the page as the return url', () => {
    const s = setup({ host: makeHost({ ua: phone }) });
    expect(s.conn.openNow({ purpose: 'connect' })).toBe(true);
    expect(s.openWindow).not.toHaveBeenCalled();
    expect(s.navigated).toHaveLength(1);
    const url = new URL(s.navigated[0]);
    expect(url.origin).toBe(WALLET_ORIGIN);
    expect(url.searchParams.get(REQUEST_PARAM)).toBe('redirect');
    expect(url.searchParams.get(RETURN_PARAM)).toBe(PAGE);
    expect(url.searchParams.get(NONCE_PARAM)).toBe('c'.repeat(32));
  });

  it('after the click, the connect call waits for the page to be replaced and opens nothing else', async () => {
    const s = setup({ host: makeHost({ ua: phone }) });
    s.conn.openNow({ purpose: 'connect' });
    let settled = false;
    const p = s.conn.provider.requestAccounts().then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    expect(s.openWindow).not.toHaveBeenCalled();
    expect(s.navigated).toHaveLength(1);
    s.host.pageshow(true); // the person came back with the browser's back button
    await p;
    expect(settled).toBe(true);
  });

  it('a connect with no earlier click on a phone still goes through the wallet in this tab', async () => {
    const s = setup({ host: makeHost({ ua: phone }) });
    s.conn.provider.requestAccounts().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(s.navigated).toHaveLength(1);
    expect(s.openWindow).not.toHaveBeenCalled();
  });

  it('a blocked window on desktop falls back to this tab when the click is live', () => {
    const s = setup({ blockPopup: true });
    expect(s.conn.openNow({ purpose: 'connect' })).toBe(true);
    expect(new URL(s.navigated[0]).searchParams.get(REQUEST_PARAM)).toBe('redirect');
  });

  it('never navigates the page away without a click', async () => {
    const s = setup({ blockPopup: true, host: makeHost({ activation: { isActive: false } }) });
    expect(s.conn.openNow({ purpose: 'connect' })).toBe(false);
    await expect(s.conn.provider.requestAccounts()).rejects.toThrow(/blocked/i);
    expect(s.navigated).toEqual([]);
    const phoneNoClick = setup({ host: makeHost({ ua: phone, activation: { isActive: false } }) });
    expect(phoneNoClick.conn.openNow({ purpose: 'connect' })).toBe(false);
    expect(phoneNoClick.navigated).toEqual([]);
  });

  it('stays on the page when the tab cannot keep a return record', () => {
    const s = setup({ host: makeHost({ ua: phone }), record: null });
    expect(s.conn.openNow({ purpose: 'connect' })).toBe(false);
    expect(s.navigated).toEqual([]);
  });

  it('a forced popup mode never redirects even on a phone', () => {
    const s = setup({ host: makeHost({ ua: phone }), connectMode: 'popup' });
    expect(s.conn.openNow({ purpose: 'connect' })).toBe(true);
    expect(s.navigated).toEqual([]);
    expect(s.opened).toHaveLength(1);
  });
});
