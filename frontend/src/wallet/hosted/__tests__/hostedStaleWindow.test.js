// CS-17: the connect window could not close itself and went back to a page of the site. The
// site still held that window as "the wallet", posted HELLO to the wallet origin (dropped by
// the browser) and every later signature ended in "Covex Wallet did not respond".
import { describe, it, expect, vi } from 'vitest';
import { createHostedWalletConnection, showsSitePage } from '../hostedProvider.js';
import { PAGE_MESSAGES } from '../../ext/messages.js';
import { HOSTED_KINDS, makeHostedResponse, makeReady } from '../protocol.js';

const WALLET_ORIGIN = 'https://wallet.covex.studio';
const SITE_ORIGIN = 'https://covex.studio';

function makeHost() {
  const listeners = new Set();
  return {
    location: { origin: SITE_ORIGIN, href: `${SITE_ORIGIN}/sandbox` },
    addEventListener: (type, fn) => { if (type === 'message') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'message') listeners.delete(fn); },
    deliver: (data, source) => { for (const fn of [...listeners]) fn({ data, origin: WALLET_ORIGIN, source }); },
  };
}

/** One named browser window. While it shows the wallet its location is cross-origin (reading it
 *  throws); after the wallet sends it back to the site it is a readable site page that ignores
 *  wallet-origin messages. Navigating it to the wallet URL makes it the wallet again. */
function makeNamedWindow(host) {
  const win = {
    closed: false,
    onSite: false,
    requests: [],
    hellos: 0,
    focus: vi.fn(),
    close: vi.fn(() => { win.closed = true; }),
    postMessage(msg) {
      if (win.onSite) return; // the browser drops a message whose target origin does not match
      if (msg.kind === HOSTED_KINDS.HELLO) { win.hellos += 1; host.deliver(makeReady(), win); return; }
      if (msg.kind === HOSTED_KINDS.REQUEST) win.requests.push(msg);
    },
  };
  Object.defineProperty(win, 'location', {
    get() {
      if (!win.onSite) throw new Error('cross-origin');
      return {
        get href() { return `${SITE_ORIGIN}/sandbox`; },
        set href(url) { if (String(url).startsWith(WALLET_ORIGIN)) win.onSite = false; },
      };
    },
  });
  return win;
}

function setup() {
  const host = makeHost();
  let win = null;
  const openWindow = vi.fn((url) => {
    if (url === '') return win && !win.closed ? win : null;
    win = makeNamedWindow(host);
    return win;
  });
  const conn = createHostedWalletConnection({
    walletOrigin: WALLET_ORIGIN,
    walletUrl: `${WALLET_ORIGIN}/`,
    hostWindow: host,
    openWindow,
    connectMode: 'popup',
    handshakeTimeoutMs: 400,
    requestTimeoutMs: 1000,
  });
  return { host, conn, openWindow, current: () => win };
}

describe('a wallet window that went back to the site', () => {
  it('showsSitePage: only a readable page of this site counts', () => {
    expect(showsSitePage({ get location() { throw new Error('x'); } }, SITE_ORIGIN)).toBe(false);
    expect(showsSitePage({ location: { href: 'about:blank' } }, SITE_ORIGIN)).toBe(false);
    expect(showsSitePage({ location: { href: `${WALLET_ORIGIN}/` } }, SITE_ORIGIN)).toBe(false);
    expect(showsSitePage({ location: { href: `${SITE_ORIGIN}/sandbox` } }, SITE_ORIGIN)).toBe(true);
    expect(showsSitePage({ location: { href: `${SITE_ORIGIN}/sandbox` } }, '')).toBe(false);
  });

  it('a signature sends that window back to the wallet instead of timing out', async () => {
    const { host, conn, openWindow, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    host.deliver(makeHostedResponse(current().requests[0].id, ['kaspa:qtest']), current());
    await expect(c).resolves.toEqual(['kaspa:qtest']);

    const win = current();
    win.onSite = true; // the wallet could not close itself and went back to the site
    win.requests.length = 0;
    const s = conn.provider.signMessage('hello');
    await vi.waitFor(() => expect(win.requests.length).toBe(1), { timeout: 300 });
    expect(win.requests[0].type).toBe(PAGE_MESSAGES.SIGN_MESSAGE);
    host.deliver(makeHostedResponse(win.requests[0].id, 'sig'), win);
    await expect(s).resolves.toBe('sig');
    expect(openWindow.mock.calls.filter((call) => call[0] !== '').length).toBe(1);
  });
});
