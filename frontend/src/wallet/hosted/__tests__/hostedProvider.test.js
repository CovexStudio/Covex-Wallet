// hostedProvider.test.js - the site side, driven against a fake wallet window.
//
// What is actually being graded here is the set of properties a user would notice if they broke:
// that visiting the site never pops a window at them, that clicking Connect does, that a signing
// request reuses the window already open instead of tripping the popup blocker, and that a
// message from anywhere other than the real wallet window is ignored completely.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHostedWalletConnection } from '../hostedProvider.js';
import { PAGE_MESSAGES, PROVIDER_EVENTS } from '../../ext/messages.js';
import { HOSTED_KINDS, makeHostedError, makeHostedEvent, makeHostedResponse, makeReady } from '../protocol.js';

const WALLET_ORIGIN = 'https://wallet.covex.studio';

/** A host window that records listeners so a test can deliver a message as the browser would,
 *  with an origin and a source the test controls (neither is writable by page code in reality). */
function makeHost() {
  const listeners = new Set();
  const storageListeners = new Set();
  return {
    listeners,
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.add(fn);
      if (type === 'storage') storageListeners.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === 'message') listeners.delete(fn);
      if (type === 'storage') storageListeners.delete(fn);
    },
    deliver: (data, { origin = WALLET_ORIGIN, source } = {}) => {
      for (const fn of [...listeners]) fn({ data, origin, source });
    },
    deliverStorage: (event) => {
      for (const fn of [...storageListeners]) fn(event);
    },
  };
}

/** A stand-in for the opened wallet window. It answers HELLO with READY, and records every
 *  request so the test can reply to it exactly as the wallet page would. */
function makeWalletWindow(host) {
  const win = {
    closed: false,
    requests: [],
    autoReady: true,
    postMessage(msg) {
      if (msg.kind === HOSTED_KINDS.HELLO) {
        if (win.autoReady) host.deliver(makeReady(), { source: win });
        return;
      }
      if (msg.kind === HOSTED_KINDS.REQUEST) win.requests.push(msg);
    },
    focus: vi.fn(),
    close: vi.fn(() => { win.closed = true; }),
  };
  return win;
}

function setup({ blockPopup = false, host: sharedHost = null, store } = {}) {
  // A shared host models what the browser actually shares across a reload: the site tab is the
  // SAME WindowProxy before and after, so the wallet window's postMessage(opener) reaches the
  // reloaded page's listeners. A second setup() with the first one's host IS the reload.
  const host = sharedHost || makeHost();
  const opened = [];
  let win = null;
  // Models the browser: an EMPTY url is a named-window LOOKUP - it returns the existing wallet
  // window when one is alive and null otherwise (no creation in this harness, which is the
  // conservative browser) - while a real url opens a fresh window unless popups are blocked.
  const openWindow = vi.fn((url) => {
    if (url === '') return win && !win.closed ? win : null;
    if (blockPopup) return null;
    win = makeWalletWindow(host);
    opened.push(win);
    return win;
  });
  const realOpens = () => openWindow.mock.calls.filter((c) => c[0] !== '').length;
  const conn = createHostedWalletConnection({
    walletOrigin: WALLET_ORIGIN,
    walletUrl: `${WALLET_ORIGIN}/`,
    hostWindow: host,
    openWindow,
    ...(store ? { store } : {}),
    handshakeTimeoutMs: 1000,
    requestTimeoutMs: 1000,
  });
  return { host, conn, openWindow, opened, realOpens, current: () => win, adoptFrom: (w) => { win = w; } };
}

function setupIframe() {
  const host = makeHost();
  const observers = new Set();
  function element(tagName) {
    const listeners = Object.create(null);
    const node = {
      tagName,
      style: {},
      attributes: {},
      children: [],
      parentNode: null,
      listeners,
      inert: false,
      setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === 'inert') this.inert = true;
      },
      getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
      hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
      removeAttribute(name) {
        delete this.attributes[name];
        if (name === 'inert') this.inert = false;
      },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = new Set();
        listeners[type].add(fn);
      },
      removeEventListener(type, fn) { listeners[type]?.delete(fn); },
      dispatchEvent(event) {
        event.target = this;
        for (const fn of [...(listeners[event.type] || [])]) fn(event);
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        for (const observer of observers) {
          if (observer.target === this) observer.callback([{ addedNodes: [child] }]);
        }
      },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; },
      querySelector(selector) {
        for (const child of this.children) {
          const classNames = String(child.className || '').split(/\s+/);
          if (child.tagName === selector
            || (selector.startsWith('.') && classNames.includes(selector.slice(1)))) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
    };
    node.focus = vi.fn(() => { host.document.activeElement = node; });
    if (tagName === 'iframe') {
      node.contentWindow = makeWalletWindow(host);
      node.contentWindow.focus = vi.fn(() => node.focus());
    }
    return node;
  }
  const body = element('body');
  const appControl = element('button');
  appControl.id = 'page-control';
  body.appendChild(appControl);
  const preInert = element('main');
  preInert.id = 'already-inert';
  preInert.setAttribute('inert', 'inert');
  body.appendChild(preInert);
  const find = (node, id) => {
    if (node.id === id) return node;
    for (const child of node.children) {
      const nested = find(child, id);
      if (nested) return nested;
    }
    return null;
  };
  host.document = {
    body,
    activeElement: body,
    createElement: element,
    getElementById: (id) => find(body, id),
    contains: (node) => {
      let current = node;
      while (current) { if (current === body) return true; current = current.parentNode; }
      return false;
    },
  };
  host.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
    }
    observe(target) {
      this.target = target;
      observers.add(this);
    }
    disconnect() {
      observers.delete(this);
      this.target = null;
    }
  };
  appControl.focus();
  const conn = createHostedWalletConnection({
    walletOrigin: WALLET_ORIGIN,
    walletUrl: `${WALLET_ORIGIN}/`,
    hostWindow: host,
    useIframe: true,
    requestTimeoutMs: 5_000,
    handshakeTimeoutMs: 5_000,
  });
  const overlay = () => host.document.getElementById('covex-wallet-iframe-overlay');
  const wallet = () => overlay()?.querySelector('iframe')?.contentWindow;
  const close = () => overlay().querySelector('button').dispatchEvent({
    type: 'click',
    preventDefault() {},
  });
  const keydown = (key, { shiftKey = false } = {}) => {
    const event = {
      type: 'keydown',
      key,
      shiftKey,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    overlay().dispatchEvent(event);
    return event;
  };
  return { host, conn, overlay, wallet, close, keydown, appControl, preInert, element };
}

/** Answer the Nth request the wallet window received. */
function reply(host, win, index, result) {
  const req = win.requests[index];
  host.deliver(makeHostedResponse(req.id, result), { source: win });
}

beforeEach(() => vi.useRealTimers());

describe('construction', () => {
  it('refuses to build without a wallet origin or url', () => {
    const host = makeHost();
    expect(() => createHostedWalletConnection({ walletUrl: 'x', hostWindow: host })).toThrow(/walletOrigin/);
    expect(() => createHostedWalletConnection({ walletOrigin: WALLET_ORIGIN, hostWindow: host })).toThrow(/walletUrl/);
  });

  it('opens NOTHING on construction', () => {
    const { openWindow } = setup();
    expect(openWindow).not.toHaveBeenCalled();
  });
});

describe('the silent probe never opens a window', () => {
  it('getAccounts answers [] before a connection instead of popping the wallet', async () => {
    const { conn, openWindow } = setup();
    await expect(conn.provider.getAccounts()).resolves.toEqual([]);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('a timer cannot open the wallet: userActivation.isActive false blocks window.open', async () => {
    const host = makeHost();
    host.navigator = { userActivation: { isActive: false } };
    const openWindow = vi.fn(() => makeWalletWindow(host));
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
      openWindow,
    });
    await expect(conn.provider.requestAccounts()).rejects.toThrow(/blocked|not open|pop-up/i);
    await expect(conn.provider.getBalance()).rejects.toThrow(/not open/i);
    expect(openWindow).not.toHaveBeenCalled();
    expect(conn.openNow()).toBe(false);
  });

  it('a mid-session read without a window never calls window.open', async () => {
    // getBalance runs on a 15s timer. An empty-URL named lookup still creates a blank
    // popup when the wallet is closed, which is the auto-open glitch. Refuse instead.
    const { conn, openWindow, realOpens } = setup();
    await expect(conn.provider.getBalance()).rejects.toThrow(/not open/i);
    expect(openWindow).not.toHaveBeenCalled();
    expect(realOpens()).toBe(0);
  });
});

describe('connect', () => {
  it('defaults to a named top-level wallet window instead of an iframe', () => {
    const host = makeHost();
    const wallet = makeWalletWindow(host);
    host.open = vi.fn(() => wallet);
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
    });

    expect(conn.openNow()).toBe(true);
    expect(host.open).toHaveBeenCalledWith(
      `${WALLET_ORIGIN}/`,
      'covex-wallet',
      expect.stringContaining('popup=yes'),
    );
    expect(host.document).toBeUndefined();
  });

  it('opens a featureless named tab on iPhone Safari so the tap is not treated as a blocked popup', () => {
    const host = makeHost();
    const wallet = makeWalletWindow(host);
    host.navigator = {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      platform: 'iPhone',
    };
    host.open = vi.fn(() => wallet);
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
    });
    expect(conn.openNow()).toBe(true);
    expect(host.open).toHaveBeenCalledWith(`${WALLET_ORIGIN}/`, 'covex-wallet', '');
  });

  it('opens a featureless named tab from a downloaded standalone app', () => {
    const host = makeHost();
    const wallet = makeWalletWindow(host);
    host.matchMedia = (query) => ({ matches: String(query).includes('standalone') });
    host.open = vi.fn(() => wallet);
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
    });
    expect(conn.openNow()).toBe(true);
    expect(host.open).toHaveBeenCalledWith(`${WALLET_ORIGIN}/`, 'covex-wallet', '');
  });

  it('opens a featureless named tab on Android Chrome', () => {
    const host = makeHost();
    const wallet = makeWalletWindow(host);
    host.navigator = {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
      maxTouchPoints: 5,
      platform: 'Linux armv8l',
    };
    host.open = vi.fn(() => wallet);
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
    });
    expect(conn.openNow()).toBe(true);
    expect(host.open).toHaveBeenCalledWith(`${WALLET_ORIGIN}/`, 'covex-wallet', '');
  });

  it('sandboxes the embedded wallet to the capabilities its encrypted vault needs', () => {
    const { conn, overlay } = setupIframe();
    expect(conn.openNow()).toBe(true);
    expect(overlay().querySelector('iframe').attributes.sandbox)
      .toBe('allow-scripts allow-forms allow-same-origin');
  });

  it('reserves a safe-area-aware shell header above the wallet document', () => {
    const { host, conn, overlay } = setupIframe();
    expect(conn.openNow()).toBe(true);
    const frame = overlay().querySelector('.covex-wallet-frame');
    const header = overlay().querySelector('.covex-wallet-header');
    const iframe = overlay().querySelector('iframe');
    const styles = host.document.getElementById('covex-wallet-iframe-styles').textContent;

    expect(header.getAttribute('data-covex-wallet-shell-inset')).toBe('top');
    expect(frame.children).toEqual([header, iframe]);
    expect(styles).toContain('flex-direction:column');
    expect(styles).toContain('safe-area-inset-top');
    expect(styles).toContain('safe-area-inset-right');
  });

  it('moves focus to Close, cycles Tab inside the shell, then restores focus on hide', async () => {
    const { host, conn, overlay, wallet, keydown, appControl } = setupIframe();
    expect(conn.openNow()).toBe(true);
    const modal = overlay();
    const closeButton = modal.querySelector('button');
    const iframe = modal.querySelector('iframe');
    expect(host.document.activeElement).toBe(closeButton);

    expect(keydown('Tab').preventDefault).toHaveBeenCalled();
    expect(host.document.activeElement).toBe(iframe);
    keydown('Tab');
    expect(host.document.activeElement).toBe(closeButton);
    keydown('Tab', { shiftKey: true });
    expect(host.document.activeElement).toBe(iframe);

    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(wallet()?.requests).toHaveLength(1));
    reply(host, wallet(), 0, ['kaspa:qtest']);
    await expect(connect).resolves.toEqual(['kaspa:qtest']);
    expect(modal.style.display).toBe('none');
    expect(modal.listeners.keydown.size).toBe(0);
    expect(host.document.activeElement).toBe(appControl);
  });

  it('inerts every background child while visible and restores each prior state on removal', () => {
    const { host, conn, close, appControl, preInert, element } = setupIframe();
    expect(appControl.inert).toBe(false);
    expect(preInert.inert).toBe(true);
    expect(conn.openNow()).toBe(true);
    expect(appControl.inert).toBe(true);
    expect(preInert.inert).toBe(true);

    const lateBackground = element('aside');
    host.document.body.appendChild(lateBackground);
    expect(lateBackground.inert).toBe(true);
    close();

    expect(appControl.inert).toBe(false);
    expect(preInert.inert).toBe(true);
    expect(preInert.getAttribute('inert')).toBe('inert');
    expect(lateBackground.inert).toBe(false);
    expect(host.document.activeElement).toBe(appControl);
  });

  it('Escape cancels immediately, removes the shell, restores the page, and detaches keys', async () => {
    const { host, conn, overlay, wallet, keydown, appControl } = setupIframe();
    const pending = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(wallet()?.requests).toHaveLength(1));
    const modal = overlay();
    const rejection = expect(pending).rejects.toThrow(/cancelled/i);
    const event = keydown('Escape');
    await rejection;

    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(overlay()).toBeNull();
    expect(modal.listeners.keydown.size).toBe(0);
    expect(appControl.inert).toBe(false);
    expect(host.document.activeElement).toBe(appControl);
  });

  it('cancels an iframe connect immediately when the user closes it, then permits a retry', async () => {
    const { host, conn, overlay, wallet, close } = setupIframe();
    const first = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(wallet()?.requests).toHaveLength(1));
    close();
    await expect(first).rejects.toThrow(/cancelled/i);
    expect(overlay()).toBeNull();

    const retry = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(wallet()?.requests).toHaveLength(1));
    reply(host, wallet(), 0, ['kaspa:qtest']);
    await expect(retry).resolves.toEqual(['kaspa:qtest']);
  });

  it('refuses every money or signature approval in explicit iframe mode', async () => {
    const { host, conn, wallet } = setupIframe();
    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(wallet()?.requests).toHaveLength(1));
    reply(host, wallet(), 0, ['kaspa:qtest']);
    await connect;

    await expect(conn.provider.sendKaspa('kaspa:qrecipient', '1000'))
      .rejects.toThrow(/cannot approve payments or signatures inside an embedded frame/i);
    await expect(conn.provider.signMessage('approval'))
      .rejects.toThrow(/top-level wallet window or tab/i);
    await expect(conn.provider.signPskt({ txJsonString: '{"inputs":[]}', options: {} }))
      .rejects.toThrow(/top-level wallet window or tab/i);
    expect(wallet().requests).toHaveLength(1);
  });

  it('reports UNKNOWN when a top-level wallet is closed after a send request was posted', async () => {
    const { host, conn, current } = setup();
    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await connect;

    const pending = conn.provider.sendKaspa('kaspa:qrecipient', '1000');
    await vi.waitFor(() => expect(current().requests).toHaveLength(2));
    conn.close();

    const error = await pending.catch((reason) => reason);
    expect(error).toMatchObject({ outcomeUnknown: true });
    expect(error.message).toMatch(/outcome is UNKNOWN/i);
    expect(error.message).toMatch(/Transaction recovery/i);
  });

  it('cancels a still-loading iframe handshake instead of waiting for its timeout', async () => {
    const { conn, overlay, wallet, close } = setupIframe();
    expect(conn.openNow()).toBe(true);
    wallet().autoReady = false;
    const pending = conn.provider.requestAccounts();
    expect(overlay()).not.toBeNull();
    close();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(overlay()).toBeNull();
  });

  it('opens the window, handshakes, and resolves the address', async () => {
    const { host, conn, realOpens, current } = setup();
    const p = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    expect(realOpens()).toBe(1);
    expect(current().requests[0].type).toBe(PAGE_MESSAGES.REQUEST_ACCOUNTS);
    reply(host, current(), 0, ['kaspa:qtest']);
    await expect(p).resolves.toEqual(['kaspa:qtest']);
  });

  it('says so plainly when the browser blocks the popup', async () => {
    const { conn } = setup({ blockPopup: true });
    await expect(conn.provider.requestAccounts()).rejects.toThrow(/blocked .*Allow pop-ups/i);
  });

  it('after connecting, the silent probe answers from the session without a second window', async () => {
    const { host, conn, realOpens, current } = setup();
    const p = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await p;
    current().closed = true; // the user closed the wallet window
    await expect(conn.provider.getAccounts()).resolves.toEqual(['kaspa:qtest']);
    expect(realOpens()).toBe(1);
  });
});

describe('adoption: a session survives the SITE page reloading', () => {
  it('a signature after a reload finds the existing wallet window by name', async () => {
    // First page context connects normally.
    const first = setup();
    const c = first.conn.provider.requestAccounts();
    await vi.waitFor(() => expect(first.current()?.requests.length).toBe(1));
    reply(first.host, first.current(), 0, ['kaspa:qtest']);
    await c;
    const existingWindow = first.current();

    // The site reloads: a NEW connection with no handle - but the wallet window still exists
    // and the named lookup can find it. The signature must go through with no error and no
    // second wallet window.
    const second = setup({ host: first.host });
    second.adoptFrom(existingWindow);
    existingWindow.requests.length = 0;
    const s = second.conn.provider.signPskt({ txJsonString: '{"inputs":[]}', options: {} });
    await vi.waitFor(() => expect(existingWindow.requests.length).toBe(1));
    expect(existingWindow.requests[0].type).toBe(PAGE_MESSAGES.SIGN_PSKT);
    second.host.deliver(makeHostedResponse(existingWindow.requests[0].id, '{"signed":true}'), { source: existingWindow });
    await expect(s).resolves.toBe('{"signed":true}');
    expect(second.realOpens()).toBe(0);
  });
});

describe('PUBLISHING A PAGE: signMessage is a signature, with a signature privileges', () => {
  // Reported live as "it doesn't let me save the details or deploy the interactive website":
  // the Studio sat on "Saving..." forever. signMessage was added after these two lists were
  // written and never added to EITHER, so the one flow built on it - proving ownership to save
  // or publish a covenant page - could not summon the wallet when it was closed, and never
  // brought it forward when it was open. The approval card existed; it was in a window behind
  // the browser, and the site gave no sign it was waiting on anything.
  // A LOCAL window stub, because the shared one deliberately models a lookup miss as null
  // ("no creation in this harness, which is the conservative browser"). A real browser CREATES
  // a blank window on a miss, and that difference is the entire mechanism under test: adoptWindow
  // navigates that blank window to the wallet when summoning is allowed, and closes it when it
  // is not. Modelling it faithfully here is what makes the assertion mean anything.
  function summonSetup() {
    const host = makeHost();
    const wallet = makeWalletWindow(host);
    wallet.closed = true;                    // the user closed the wallet after connecting
    const blanks = [];
    const openWindow = vi.fn((url) => {
      if (url === '') {
        if (!wallet.closed) return wallet;
        // The browser's miss behaviour: a blank, same-origin window whose href is readable.
        const blank = makeWalletWindow(host);
        blank.location = { href: 'about:blank' };
        blanks.push(blank);
        return blank;
      }
      return makeWalletWindow(host);
    });
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
      openWindow,
      handshakeTimeoutMs: 1000,
      requestTimeoutMs: 1000,
    });
    return { host, conn, blanks, openWindow };
  }

  it('SUMMONS a closed wallet by navigating the blank window, the way signPskt does', async () => {
    const { host, conn, blanks } = summonSetup();
    const s = conn.provider.signMessage('covex-config:abc:nonce-1');
    await vi.waitFor(() => expect(blanks.length).toBe(1));
    // Summoned: the blank window was pointed AT THE WALLET rather than discarded.
    expect(blanks[0].location.href).toBe(`${WALLET_ORIGIN}/`);
    expect(blanks[0].close).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(blanks[0].requests.length).toBe(1));
    expect(blanks[0].requests[0].type).toBe(PAGE_MESSAGES.SIGN_MESSAGE);
    host.deliver(makeHostedResponse(blanks[0].requests[0].id, 'ab'.repeat(64)), { source: blanks[0] });
    await expect(s).resolves.toBe('ab'.repeat(64));
  });

  it('but a plain READ still may not: no blank window is created', async () => {
    // Widening maySummon to signatures must not turn every background balance poll into a popup.
    const { conn, blanks, openWindow } = summonSetup();
    await expect(conn.provider.getBalance()).rejects.toThrow(/not open|Click Connect/i);
    expect(blanks.length).toBe(0);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('shows a KasWare-style approval popup on the site for a signing request', async () => {
    const { host, conn, current } = setup();
    const byId = new Map();
    const element = (tag) => {
      const node = {
        tagName: tag,
        id: '',
        className: '',
        textContent: '',
        style: {},
        children: [],
        parentNode: null,
        setAttribute(name, value) {
          if (name === 'id') {
            this.id = String(value);
            byId.set(this.id, this);
          }
        },
        appendChild(child) {
          this.children.push(child);
          child.parentNode = this;
          if (child.id) byId.set(child.id, child);
          return child;
        },
        removeChild(child) {
          this.children = this.children.filter((item) => item !== child);
          child.parentNode = null;
          if (child.id) byId.delete(child.id);
          return child;
        },
        addEventListener(type, fn) { this[`on${type}`] = fn; },
      };
      return node;
    };
    const body = element('body');
    host.document = {
      body,
      head: element('head'),
      getElementById: (id) => byId.get(id) || null,
      createElement: element,
    };
    const connecting = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await connecting;
    const signing = conn.provider.signPskt({
      txJsonString: '{"inputs":[{"index":0}],"outputs":[{"value":"1"}]}',
      options: { signInputs: [{ index: 0, sighashType: 1 }] },
    });
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    const overlay = host.document.getElementById('covex-wallet-approval-overlay');
    expect(overlay).toBeTruthy();
    const open = overlay.children[0].children.find((child) => child.className === 'covex-wallet-approval-open');
    expect(open.textContent).toBe('Open Covex Wallet');
    // Calm look: a site row, a heading and one short line, no tracked caps label
    // and no footnote; the primary is a tinted outline, never a solid slab.
    const sheet = overlay.children[0];
    const classes = sheet.children.map((child) => child.className);
    expect(classes).toEqual(['covex-wallet-approval-x', 'covex-wallet-approval-site', '', 'covex-wallet-approval-text', 'covex-wallet-approval-open']);
    const css = (host.document.getElementById('covex-wallet-approval-styles') || {}).textContent || '';
    expect(css).not.toMatch(/letter-spacing:\.1\d?em|text-transform:uppercase/);
    expect(css).not.toMatch(/background:#49eacb/);
    expect(sheet.children[2].textContent).toMatch(/^[^.]*\.?$/);
    current().focus.mockClear();
    open.onclick({ preventDefault() {} });
    expect(current().focus).toHaveBeenCalled();
    reply(host, current(), 1, '{"signed":true}');
    await signing;
    expect(host.document.getElementById('covex-wallet-approval-overlay')).toBeNull();
  });

  it('the X on the approval popup cancels the request calmly and closes the popup', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../hostedProvider.js', import.meta.url), 'utf8'));
    expect(src).toContain("closeX.setAttribute('aria-label', 'Close and cancel this request')");
    expect(src).toMatch(/event\.key === 'Escape'/);
    expect(src).toMatch(/width:44px;height:44px/);
    const mod = await import('../hostedProvider.js');
    const e = mod.cancelledError('SEND_KASPA');
    expect(e.cancelled).toBe(true);
    expect(e.code).toBe('USER_CANCELLED');
  });

  it('FOCUSES the wallet window, so the approval card is not left behind the browser', async () => {
    const { host, conn, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;
    current().focus.mockClear();

    const s = conn.provider.signMessage('covex-config:abc:nonce-2');
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    expect(current().focus).toHaveBeenCalled();
    reply(host, current(), 1, 'cd'.repeat(64));
    await expect(s).resolves.toBe('cd'.repeat(64));
  });

  it('a plain read still may NOT spawn a window, so nothing here widened that', async () => {
    const { host, conn, realOpens, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;
    current().closed = true;
    await expect(conn.provider.getBalance()).rejects.toThrow(/Click Connect to open it again/);
    expect(realOpens()).toBe(1);
  });
});

describe('a later signature reuses the open window', () => {
  it('does not call window.open again, which is what would trip the popup blocker', async () => {
    const { host, conn, realOpens, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;

    const s = conn.provider.signPskt({ txJsonString: '{"inputs":[]}', options: {} });
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    expect(realOpens()).toBe(1);
    expect(current().requests[1].type).toBe(PAGE_MESSAGES.SIGN_PSKT);
    reply(host, current(), 1, '{"signed":true}');
    await expect(s).resolves.toBe('{"signed":true}');
  });

  it('a request waiting on a window the user closes is a quiet cancel', async () => {
    const { host, conn, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;

    const s = conn.provider.getBalance();
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    current().closed = true;
    await expect(s).rejects.toMatchObject({ cancelled: true });
  });
});

describe('recovery error metadata', () => {
  it('rehydrates an accepted receipt and validated txid from the hosted wallet', async () => {
    const { host, conn, current } = setup();
    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await connect;

    const payment = conn.provider.sendKaspa('kaspa:qrecipient', '1000');
    await vi.waitFor(() => expect(current().requests).toHaveLength(2));
    const receipt = Object.assign(new Error('saved receipt requires review'), {
      acceptedReceipt: true,
      txid: 'ab'.repeat(32),
    });
    const request = current().requests[1];
    host.deliver(makeHostedError(request.id, receipt), { source: current() });

    await expect(payment).rejects.toMatchObject({
      message: 'saved receipt requires review',
      acceptedReceipt: true,
      txid: 'ab'.repeat(32),
    });
  });
});

describe('inbound messages are trusted on origin AND source, never on content', () => {
  async function connected() {
    const ctx = setup();
    const c = ctx.conn.provider.requestAccounts();
    await vi.waitFor(() => expect(ctx.current()?.requests.length).toBe(1));
    reply(ctx.host, ctx.current(), 0, ['kaspa:qtest']);
    await c;
    return ctx;
  }

  it('ignores a reply from the right window but the WRONG origin', async () => {
    const { host, conn, current } = await connected();
    const p = conn.provider.getBalance();
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    const req = current().requests[1];
    host.deliver(makeHostedResponse(req.id, { confirmed: '1', total: '1' }), {
      origin: 'https://evil-covex.studio',
      source: current(),
    });
    // Still pending: the forged reply was dropped, so the real timeout is what settles it.
    await expect(p).rejects.toThrow(/did not answer in time/);
  });

  it('ignores a reply from the right origin but a DIFFERENT window', async () => {
    const { host, conn, current } = await connected();
    const p = conn.provider.getBalance();
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    const req = current().requests[1];
    host.deliver(makeHostedResponse(req.id, { confirmed: '999', total: '999' }), {
      origin: WALLET_ORIGIN,
      source: { notTheWalletWindow: true },
    });
    await expect(p).rejects.toThrow(/did not answer in time/);
  });

  it('ignores a malformed envelope from the real wallet window', async () => {
    const { host, conn, current } = await connected();
    const p = conn.provider.getBalance();
    await vi.waitFor(() => expect(current().requests.length).toBe(2));
    host.deliver({ id: current().requests[1].id, ok: true, result: 'nope' }, { source: current() });
    await expect(p).rejects.toThrow(/did not answer in time/);
  });
});

describe('events', () => {
  it('re-emits an account change and forgets the cached address when the wallet locks', async () => {
    const { host, conn, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;

    const seen = [];
    conn.provider.on(PROVIDER_EVENTS.ACCOUNTS_CHANGED, (a) => seen.push(a));
    host.deliver(makeHostedEvent(PROVIDER_EVENTS.ACCOUNTS_CHANGED, []), { source: current() });
    expect(seen).toEqual([[]]);

    // The wallet said it has no account for this site, so the silent probe must stop claiming one.
    current().closed = true;
    await expect(conn.provider.getAccounts()).resolves.toEqual([]);
  });
});

describe('disconnect', () => {
  it('waits for a positive revoke acknowledgement before closing or forgetting the session', async () => {
    const { host, conn, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;

    const win = current();
    const disconnect = conn.provider.disconnect();
    await vi.waitFor(() => expect(win.requests).toHaveLength(2));
    expect(win.requests[1]).toMatchObject({ type: PAGE_MESSAGES.DISCONNECT, payload: {} });
    expect(win.close).not.toHaveBeenCalled();
    expect(conn.rememberedAddress()).toBe('kaspa:qtest');

    reply(host, win, 1, { revoked: true });
    await expect(disconnect).resolves.toEqual({ revoked: true });
    expect(win.close).toHaveBeenCalled();
    expect(conn.rememberedAddress()).toBeNull();
    await expect(conn.provider.getAccounts()).resolves.toEqual([]);
  });

  it('keeps the local session visible when revoke fails', async () => {
    const { host, conn, current } = setup();
    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await connect;

    const win = current();
    const disconnect = conn.provider.disconnect();
    const rejected = expect(disconnect).rejects.toThrow(/storage unavailable/);
    await vi.waitFor(() => expect(win.requests).toHaveLength(2));
    host.deliver(makeHostedError(win.requests[1].id, new Error('wallet storage unavailable')), { source: win });
    await rejected;
    expect(win.close).not.toHaveBeenCalled();
    expect(conn.rememberedAddress()).toBe('kaspa:qtest');
  });

  it('shares concurrent disconnect calls and sends one revoke request', async () => {
    const { host, conn, current } = setup();
    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await connect;

    const first = conn.provider.disconnect();
    const second = conn.provider.disconnect();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(2));
    expect(current().requests.filter((request) => request.type === PAGE_MESSAGES.DISCONNECT)).toHaveLength(1);
    reply(host, current(), 1, { revoked: true });
    await expect(Promise.all([first, second])).resolves.toEqual([{ revoked: true }, { revoked: true }]);
  });

  it('keeps posted payment and signature outcomes UNKNOWN when a confirmed disconnect closes transport', async () => {
    const { host, conn, current } = setup();
    const connect = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await connect;

    const payment = conn.provider.sendKaspa('kaspa:qdestination', '1');
    payment.catch(() => {});
    const signature = conn.provider.signMessage('publish this covenant page');
    signature.catch(() => {});
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(3));
    const disconnect = conn.provider.disconnect();
    await vi.waitFor(() => expect(current()?.requests).toHaveLength(4));
    reply(host, current(), 3, { revoked: true });
    await disconnect;

    await expect(payment).rejects.toMatchObject({ outcomeUnknown: true });
    await expect(signature).rejects.toMatchObject({ outcomeUnknown: true, signatureOutcomeUnknown: true });
  });

  it('invalidates a sibling tab remembered account through the storage event', async () => {
    const values = new Map([['covex_hosted_wallet_address', 'kaspa:qshared']]);
    const store = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    };
    const first = setup({ store });
    const second = setup({ store });
    const changed = vi.fn();
    second.conn.provider.on(PROVIDER_EVENTS.ACCOUNTS_CHANGED, changed);
    expect(second.conn.rememberedAddress()).toBe('kaspa:qshared');

    const disconnect = first.conn.provider.disconnect();
    await vi.waitFor(() => expect(first.current()?.requests).toHaveLength(1));
    reply(first.host, first.current(), 0, { revoked: true });
    await disconnect;
    second.host.deliverStorage({
      key: 'covex_hosted_wallet_address',
      oldValue: 'kaspa:qshared',
      newValue: null,
      storageArea: store,
    });

    expect(second.conn.rememberedAddress()).toBeNull();
    await expect(second.conn.provider.getAccounts()).resolves.toEqual([]);
    expect(changed).toHaveBeenCalledWith([]);
  });
});

// ── openNow: the call every money click makes before its first await ─────────────────────────
//
// Pricing's Send, and every other surface that summons the wallet from a click, depends on two
// properties of this one function, and NEITHER was executed by a test before this block existed:
// that it returns FALSE when the browser refuses (the caller's whole fail-closed branch hangs
// off that boolean), and that it does not DESTROY a wallet session that is already open.
//
// The second is the sharper one. ensureWindow navigates the named target to the wallet URL,
// which reloads a live wallet window to its unlock screen and discards the in-memory keyring.
// After a SITE reload this module is fresh, so its handle is null while the user's wallet window
// is still sitting there unlocked - and routing a pay click straight into ensureWindow would
// demand a passphrase to do the thing the call was added to make faster.

/** A connection that starts with a REMEMBERED session, i.e. the state after a site reload. */
function setupRemembered(address, { withLiveWindow = true, blockPopup = false } = {}) {
  const host = makeHost();
  let win = withLiveWindow ? makeWalletWindow(host) : null;
  const openWindow = vi.fn((url) => {
    // The browser: an empty url is a named-window LOOKUP, a real url opens or NAVIGATES.
    if (url === '') return win && !win.closed ? win : null;
    if (blockPopup) return null;
    win = makeWalletWindow(host);
    return win;
  });
  const store = {
    getItem: () => address,
    setItem: () => {},
    removeItem: () => {},
  };
  const conn = createHostedWalletConnection({
    walletOrigin: WALLET_ORIGIN,
    walletUrl: `${WALLET_ORIGIN}/`,
    hostWindow: host,
    openWindow,
    store,
    handshakeTimeoutMs: 1000,
    requestTimeoutMs: 1000,
  });
  const navigations = () => openWindow.mock.calls.filter((c) => c[0] !== '').length;
  const lookups = () => openWindow.mock.calls.filter((c) => c[0] === '').length;
  return { host, conn, openWindow, navigations, lookups, current: () => win };
}

describe('openNow', () => {
  it('returns FALSE when the browser refuses, so the caller can fail closed', () => {
    const { conn, openWindow } = setup({ blockPopup: true });
    expect(conn.openNow()).toBe(false);
    expect(openWindow).toHaveBeenCalled();
  });

  it('raises the window it already has instead of opening a second one', async () => {
    const { host, conn, realOpens, current } = setup();
    const c = conn.provider.requestAccounts();
    await vi.waitFor(() => expect(current()?.requests.length).toBe(1));
    reply(host, current(), 0, ['kaspa:qtest']);
    await c;
    const win = current();
    win.focus.mockClear();

    expect(conn.openNow()).toBe(true);
    // The window was RAISED, not reopened: an already-open wallet that is never focused sits
    // behind the browser, which from the user's side is indistinguishable from nothing at all.
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(realOpens()).toBe(1);
  });

  it('ADOPTS a wallet left open by a previous page context, and never navigates it', () => {
    // THE REGRESSION THIS BLOCK EXISTS FOR. The site reloaded, so the handle is gone; the user's
    // wallet window is still open and still unlocked. A navigation here would send it back to
    // the unlock screen and make them re-enter their passphrase to pay.
    const { conn, navigations, lookups, current } = setupRemembered('kaspa:qtest');
    const win = current();

    expect(conn.openNow()).toBe(true);
    expect(lookups()).toBeGreaterThan(0); // the empty-url named lookup: adoption
    expect(navigations()).toBe(0); // nothing was ever opened at the wallet URL
    expect(win.focus).toHaveBeenCalled();
    //...and the very same window is still the one in play, un-navigated.
    expect(current()).toBe(win);
  });

  it('opens fresh when there is a remembered address but no window left to adopt', () => {
    const { conn, navigations } = setupRemembered('kaspa:qtest', { withLiveWindow: false });
    expect(conn.openNow()).toBe(true);
    expect(navigations()).toBe(1);
  });

  it('still fails closed when adoption finds nothing and the popup is blocked too', () => {
    const { conn } = setupRemembered('kaspa:qtest', { withLiveWindow: false, blockPopup: true });
    expect(conn.openNow()).toBe(false);
  });

  it('shows a site overlay while the page builds a transaction into an already-open wallet', () => {
    const created = [];
    const host = makeHost();
    host.document = {
      getElementById: () => null,
      createElement: (tag) => {
        const node = {
          tagName: tag,
          style: {},
          attributes: {},
          children: [],
          setAttribute(name, value) { node.attributes[name] = value; },
          addEventListener() {},
          appendChild(child) { node.children.push(child); return child; },
        };
        created.push(node);
        return node;
      },
      body: { appendChild(child) { created.push(child); return child; } },
      head: { appendChild(child) { created.push(child); return child; } },
    };
    const conn = createHostedWalletConnection({
      walletOrigin: WALLET_ORIGIN,
      walletUrl: `${WALLET_ORIGIN}/`,
      hostWindow: host,
      openWindow: () => makeWalletWindow(host),
      handshakeTimeoutMs: 1000,
      requestTimeoutMs: 1000,
    });
    expect(typeof conn.signalBusy).toBe('function');
    conn.signalBusy();
    expect(created.some((node) => node.id === 'covex-wallet-approval-overlay' || node.attributes?.id === 'covex-wallet-approval-overlay')).toBe(true);
    conn.clearBusy();
  });

  it('opens fresh for a first-ever connect rather than probing for a window to adopt', () => {
    // No remembered address means no window can exist, and an empty-url probe on a MISS makes
    // the browser create a blank popup - an about:blank flash at every first-time user.
    const { conn, openWindow, realOpens } = setup();
    expect(conn.openNow()).toBe(true);
    expect(realOpens()).toBe(1);
    expect(openWindow.mock.calls.every((c) => c[0] !== '')).toBe(true);
  });
});

describe('A1b · hosted review is bound to the current site and wallet pair',()=>{
  const build={commit:'a'.repeat(40),wallet_commit:'b'.repeat(40),protocol_version:1,release:true,dirty:false};
  const ready={...build,shell_hash:'c'.repeat(12)};
  async function linked(wallet,server,fn,urlRequests) {
    const host=makeHost();
    host.location={href:'https://covex.studio/build',origin:'https://covex.studio'};
    host.fetch=vi.fn(async()=>Response.json(server));
    const win=makeWalletWindow(host);
    const post=win.postMessage;
    win.postMessage=msg=>{
      if(msg.kind===HOSTED_KINDS.HELLO) host.deliver({...makeReady(),build:wallet},{source:win});
      else post(msg);
    };
    vi.stubGlobal('__COVEX_SITE_BUILD__',build);
    const conn=createHostedWalletConnection({walletOrigin:WALLET_ORIGIN,walletUrl:WALLET_ORIGIN+'/',
      hostWindow:host, openWindow:()=>win, urlRequests, requestTimeoutMs:500,handshakeTimeoutMs:500});
    try {
      const first=conn.provider.requestAccounts();
      await vi.waitFor(()=>expect(win.requests).toHaveLength(1));
      reply(host,win,0,['kaspa:qtest']);
      await first;
      await fn(conn.provider,win,host);
    } finally {conn.close(); vi.unstubAllGlobals();}
  }
  it.each([
    ['missing worker identity',undefined,build],
    ['old wallet',{...ready,wallet_commit:'d'.repeat(40)},build],
    ['old site',ready,{...build,commit:'d'.repeat(40)}],
    ['missing shell',{...ready,shell_hash:undefined},build],
    ['wrong protocol',{...ready,protocol_version:2},build],
    ['preview wallet',{...ready,release:false},build],
    ['dirty site',ready,{...build,dirty:true}],
  ])('stops the review before a sensitive post for %s',async(_,wallet,server)=>{
    await linked(wallet,server,async(provider,win)=>{
      await expect(provider.signMessage('synthetic')).rejects.toThrow(/refresh/i);
      await expect(provider.sendKaspa('kaspa:qrecipient','1000')).rejects.toThrow(/refresh/i);
      expect(win.requests).toHaveLength(1);
    });
  });
  it('requires the handshake even if a URL handoff was requested',async()=>{
    await linked(undefined,build,async(provider,win)=>{
      await expect(provider.signMessage('synthetic')).rejects.toThrow(/refresh/i);
      expect(win.requests).toHaveLength(1);
    },'always');
  });
  it('reads current metadata without cookies before each matching review',async()=>{
    await linked(ready,build,async(provider,win,host)=>{
      for(let i=1;i<=2;i++){
        const pending=provider.signMessage('synthetic');
        await vi.waitFor(()=>expect(win.requests).toHaveLength(i+1));
        reply(host,win,i,'synthetic response');
        await pending;
        expect(host.fetch).toHaveBeenCalledTimes(i);
        expect(host.fetch).toHaveBeenCalledWith('/build-info.json',expect.objectContaining({cache:'no-store',credentials:'omit',redirect:'error'}));
      }
    });
  });
});
