// hostedProvider.js - the SITE side of the hosted wallet. Builds the same window.covex-shaped
// provider the extension injects, but its transport uses wallet.covex.studio in a named,
// top-level wallet window or mobile tab instead of a content-script relay to a service worker.
//
// THE POINT: providerShape.js already takes a transport(type, payload) -> Promise and returns
// the finished provider, and the whole app (roster detection, walletSigner, the send adapters,
// the balance poll) speaks exactly that object. So a second transport is the entire cost of
// supporting a wallet with no extension on desktop and in ordinary mobile Chrome, Safari, and
// Firefox tabs. Nothing downstream of this file knows which transport it got.
//
// WINDOW DISCIPLINE, and why it is not "open a popup per request". Popup blockers only allow
// window.open during a user gesture. A signature request happens AFTER the site has built a
// transaction (async), so the gesture is long gone and a per-request popup would be blocked.
// Instead the window opened by the connect click is KEPT for the session: later requests post
// into the window that is already there, which needs no gesture at all. If the user closes it,
// we do not silently fail - we reject with copy that tells them to reconnect, and the next
// connect click is itself a fresh gesture.
//
// NOTHING HERE OPENS A WINDOW UNBIDDEN. getAccounts, getBalance, getNetwork, and getPublicKey
// are silent reads: before a connection exists they answer from memory or refuse, without
// touching window.open. A named-window lookup with an empty URL still CREATES a blank popup
// when the wallet is closed, which is the auto-open glitch visitors saw on a timer. Only
// requestAccounts (Connect) and a user-gesture signing/send may open a window.

import { blake2b } from '@noble/hashes/blake2b';
import { createCovexProvider } from '../ext/providerShape.js';
import { PAGE_MESSAGES, PROVIDER_EVENTS, isSendType } from '../ext/messages.js';
import { HOSTED_CONNECT_APPROVAL_TIMEOUT_MS } from './hostedRouter.js';
import {
  HOSTED_KINDS, HOSTED_VERSION,
  errorFromHostedResponse,
  hostedEnvelopeDefect,
  makeHello,
  makeHostedRequest,
  normalizeOrigin,
  randomRequestId,
} from './protocol.js';
import { REQUEST_MODES, buildWalletRequestUrl, buildUrlRequestUrl, isUrlRequestType, isUrlResponse, parseUrlReturnHash } from './returnUrl.js';
import { beginWalletRedirect, cancelWalletRedirect } from '../../lib/walletReturn.js';

// Long enough for a human to unlock and read a signature/payment request, and just past the
// wallet page's own approval timeout so its specific refusal can reach the site first.
export const HOSTED_REQUEST_TIMEOUT_MS = 130_000;
export const HOSTED_CONNECT_REQUEST_TIMEOUT_MS = HOSTED_CONNECT_APPROVAL_TIMEOUT_MS + 10_000;
// The handshake is machine-to-machine (page load + listener attach), so it gets a short budget.
export const HOSTED_HANDSHAKE_TIMEOUT_MS = 20_000;
// The site-level connect timer must cover both the machine handshake and the wallet's human
// approval budget, with a small scheduling margin. Extension connects keep their own 30s cap.
export const HOSTED_CONNECT_TIMEOUT_MS = HOSTED_HANDSHAKE_TIMEOUT_MS + HOSTED_CONNECT_REQUEST_TIMEOUT_MS + 5_000;
const HELLO_INTERVAL_MS = 150;

// The one call a user gesture is always behind (the Connect click), and therefore the only one
// allowed to open a window. Read from the shared constants so renaming a message cannot
// silently desynchronise the gesture rule from the call it classifies.
const OPENING_TYPE = PAGE_MESSAGES.REQUEST_ACCOUNTS;
const DISCONNECT_TYPE = PAGE_MESSAGES.DISCONNECT;
// Reads the site runs on a timer (balance poll, network check, restore). Never window.open.
const SILENT_READ_TYPES = new Set([
  PAGE_MESSAGES.GET_ACCOUNTS,
  PAGE_MESSAGES.GET_BALANCE,
  PAGE_MESSAGES.GET_NETWORK,
  PAGE_MESSAGES.GET_PUBLIC_KEY,
  PAGE_MESSAGES.GET_RECEIVE_ADDRESS,
]);
const SENSITIVE_TYPES = new Set([
  PAGE_MESSAGES.SEND_KASPA,
  PAGE_MESSAGES.SEND_KASPA_WITH_NOTE,
  PAGE_MESSAGES.SIGN_PSKT,
  PAGE_MESSAGES.SIGN_MESSAGE,
]);
const SIGNING_TYPES = new Set([
  PAGE_MESSAGES.SIGN_PSKT,
  PAGE_MESSAGES.SIGN_MESSAGE,
]);
const EMBEDDED_APPROVAL_BLOCKED_MESSAGE =
  'Covex Wallet cannot approve payments or signatures inside an embedded frame. Open it in its top-level wallet window or tab, then retry.';

// Small, wallet-shaped window on desktop. Phone browsers (Safari on iOS especially) treat a
// sized `popup=yes` window as a pop-up and block it even from a tap. Those browsers get a
// featureless named tab, which is the window.open they actually allow.
const POPUP_FEATURES = 'popup=yes,width=440,height=860';

export function hostedWalletUsesFullTab(hostWindow) {
  try {
    const nav = hostWindow && hostWindow.navigator;
    const ua = String((nav && nav.userAgent) || '');
    const touch = Number((nav && nav.maxTouchPoints) || 0) > 0;
    const iOS = /iPad|iPhone|iPod/.test(ua) || ((nav && nav.platform) === 'MacIntel' && touch);
    const android = /Android/i.test(ua);
    if (iOS || android || /Mobile/i.test(ua)) return true;
    if (nav && nav.standalone === true) return true;
    const mm = hostWindow && hostWindow.matchMedia;
    if (typeof mm === 'function') {
      if (mm.call(hostWindow, '(display-mode: standalone)').matches) return true;
      if (mm.call(hostWindow, '(display-mode: fullscreen)').matches) return true;
    }
    if (hostWindow.document && hostWindow.document.fullscreenElement) return true;
  } catch { /* tests and workers have no navigator */ }
  return false;
}

export function hostedWalletWindowFeatures(hostWindow) {
  if (hostedWalletUsesFullTab(hostWindow)) return '';
  try {
    const w = 440;
    const h = 860;
    const sx = Number.isFinite(hostWindow?.screenX) ? hostWindow.screenX : (Number.isFinite(hostWindow?.screenLeft) ? hostWindow.screenLeft : 0);
    const sy = Number.isFinite(hostWindow?.screenY) ? hostWindow.screenY : (Number.isFinite(hostWindow?.screenTop) ? hostWindow.screenTop : 0);
    const ow = Number.isFinite(hostWindow?.outerWidth) && hostWindow.outerWidth > 0 ? hostWindow.outerWidth : 1280;
    const oh = Number.isFinite(hostWindow?.outerHeight) && hostWindow.outerHeight > 0 ? hostWindow.outerHeight : 900;
    const left = Math.max(0, Math.round(sx + Math.max(0, ow - w - 32)));
    const top = Math.max(0, Math.round(sy + Math.max(0, Math.round((oh - h) / 2))));
    return `${POPUP_FEATURES},left=${left},top=${top},resizable=yes,scrollbars=yes`;
  } catch {
    return POPUP_FEATURES;
  }
}
// ONE name for the wallet window, everywhere. The name is what makes the window findable again
// after the SITE page reloads: window.open with an empty URL and an existing name returns the
// live window without navigating it, which is how a session survives a refresh.
const WINDOW_NAME = 'covex-wallet';

/** True when a window handle shows a page of the site itself (siteOrigin), which the
 * cross-origin wallet never is. about:blank is a wallet window still loading, not a site page,
 *  and an unreadable location is the real wallet. */
export function showsSitePage(win, siteOrigin) {
  if (!siteOrigin) return false;
  let href;
  try { href = win && win.location ? String(win.location.href) : ''; } catch { return false; }
  if (!href || href === 'about:blank') return false;
  try { return new URL(href).origin === siteOrigin; } catch { return false; }
}
const IFRAME_OVERLAY_ID = 'covex-wallet-iframe-overlay';
const IFRAME_STYLE_ID = 'covex-wallet-iframe-styles';
export const APPROVAL_PROMPT_ID = 'covex-wallet-approval-overlay';
const APPROVAL_PROMPT_STYLE_ID = 'covex-wallet-approval-styles';

const NO_WINDOW_MESSAGE =
  'Covex Wallet is not open. Click Connect to open it again, then retry.';
export const HOSTED_SEND_OUTCOME_UNKNOWN_MESSAGE =
  'The wallet closed after the payment request was submitted. Its outcome is UNKNOWN. Reopen Covex Wallet and check Transaction recovery before sending again.';

export function cancelledError(type) {
  const send = isSendType(type);
  const message = send ? 'Payment cancelled.' : type === PAGE_MESSAGES.SIGN_MESSAGE ? 'Signature cancelled.' : type === PAGE_MESSAGES.REQUEST_ACCOUNTS || type === 'PREPARE' ? 'Connection cancelled.' : 'Request cancelled.';
  const error = new Error(message);
  error.cancelled = true;
  error.code = 'USER_CANCELLED';
  return error;
}

function sendOutcomeUnknownError() {
  const error = new Error(HOSTED_SEND_OUTCOME_UNKNOWN_MESSAGE);
  error.outcomeUnknown = true;
  return error;
}

function signatureOutcomeUnknownError() {
  const error = new Error(
    'The wallet closed after the signature request was submitted. Its outcome is UNKNOWN. Reconnect and review the request before retrying.',
  );
  error.outcomeUnknown = true;
  error.signatureOutcomeUnknown = true;
  return error;
}

export const URL_PENDING_PREFIX = 'covex_wreq_';
export const URL_RESULT_PREFIX = 'covex_wres_';
export const URL_ACK_PREFIX = 'covex_wack_';
export const URL_REPLAY_KEY = 'covex_wreplay';
const URL_CLOSE_GRACE_MS = 1500;
const URL_REPLAY_MAX_AGE_MS = 10 * 60 * 1000;

function randomNonceHex(host) {
  const bytes = new Uint8Array(16);
  ((host && host.crypto) || globalThis.crypto).getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function urlPayloadKey(type, payload) {
  // A replay compares the exact request. Never duplicate its unsigned PSKT
  // or message in localStorage. Non-serializable requests cannot be replayed.
  const bytes = new TextEncoder().encode(JSON.stringify([type, payload ?? {}]));
  return Array.from(blake2b(bytes, { dkLen: 32 }), b => b.toString(16).padStart(2, '0')).join('');
}

function browserStorage(host, name) {
  // Safari and embedded browsers can throw even on the property getter.
  try { return host?.[name] ?? null; } catch { return null; }
}

function safeStore(store) {
  return {
    get(k) { try { return store ? store.getItem(k) : null; } catch { return null; } },
    set(k, v) { try { if (store) store.setItem(k, v); } catch { /* storage full or private mode */ } },
    del(k) { try { if (store) store.removeItem(k); } catch { /* gone */ } },
  };
}

function readReplay(session) {
  try {
    const list = JSON.parse(session.get(URL_REPLAY_KEY) || '[]');
    return Array.isArray(list) ? list.filter((r) => r && Number.isFinite(r.t) && r.t <= Date.now() && Date.now() - r.t < URL_REPLAY_MAX_AGE_MS && /^[a-f0-9]{64}$/.test(r.key)) : [];
  } catch { return []; }
}

/** Run once when the page loads. A signature answered in Covex Wallet comes back in the address
 *  fragment when the wallet could not hand it to the tab that asked. The answer is believed only
 *  when this browser holds the nonce of the request. When the tab that asked is still open it
 *  hears the answer through storage and this tab closes itself; otherwise the answer is kept for
 *  this tab, so the same request made again here gets it at once. */
export function consumeUrlReturn(host = typeof window !== 'undefined' ? window : null) {
  if (!host || !host.location) return null;
  let hash;
  try { hash = String(host.location.hash || ''); } catch { return null; }
  const res = parseUrlReturnHash(hash);
  if (!res) return null;
  const local = safeStore(browserStorage(host, 'localStorage'));
  const session = safeStore(browserStorage(host, 'sessionStorage'));
  let pend = null;
  try { pend = JSON.parse(local.get(URL_PENDING_PREFIX + res.nonce) || 'null'); } catch { pend = null; }
  const matches = pend && pend.id === res.id && Number.isFinite(pend.t) &&
    Date.now() - pend.t <= HOSTED_REQUEST_TIMEOUT_MS && Date.now() >= pend.t &&
    pend.base === host.location.origin + host.location.pathname + host.location.search;
  const ownHash = matches && typeof pend.hash === 'string' && pend.hash.startsWith('#') && !pend.hash.startsWith('#covex') ? pend.hash : '';
  try { host.history.replaceState(host.history.state, '', host.location.pathname + host.location.search + ownHash); } catch { /* harmless */ }
  if (!matches) return null;
  local.del(URL_PENDING_PREFIX + res.nonce);
  local.set(URL_RESULT_PREFIX + res.nonce, JSON.stringify(res));
  const keep = () => {
    if (local.get(URL_ACK_PREFIX + res.nonce)) {
      local.del(URL_ACK_PREFIX + res.nonce);
      try { host.close(); } catch { /* the page simply stays */ }
      return;
    }
    local.del(URL_RESULT_PREFIX + res.nonce);
    const list = readReplay(session).filter((r) => r.key !== pend.key);
    list.push({ key: pend.key, t: Date.now(), res });
    session.set(URL_REPLAY_KEY, JSON.stringify(list.slice(-4)));
    try { host.dispatchEvent(new CustomEvent('covex:wallet-result-restored', { detail: { type: pend.type, ok: res.ok, cancelled: !!res.cancelled } })); } catch { /* no CustomEvent */ }
  };
  if (pend.redirect) keep();
  else setTimeout(keep, 900);
  return { type: pend.type, ok: res.ok };
}

/**
 * @param {object} cfg
 * @param {string} cfg.walletUrl    - absolute URL of the wallet's connect page
 * @param {string} cfg.walletOrigin - the wallet origin; the ONLY origin whose messages are read
 * @param {Window} [cfg.hostWindow] - the site window (injected for tests)
 * @param {(url:string, name:string, features:string) => Window|null} [cfg.openWindow]
 */
export function createHostedWalletConnection(cfg) {
  const walletOrigin = normalizeOrigin(cfg && cfg.walletOrigin);
  if (!walletOrigin) throw new Error('createHostedWalletConnection needs a walletOrigin');
  const walletUrl = String((cfg && cfg.walletUrl) || '');
  if (!walletUrl) throw new Error('createHostedWalletConnection needs a walletUrl');

  const host = cfg.hostWindow || (typeof window !== 'undefined' ? window : null);
  if (!host) throw new Error('createHostedWalletConnection needs a host window');
  // This site's own origin, so a wallet window that was sent back to a site page is recognised.
  let siteOrigin = '';
  try { siteOrigin = host.location && host.location.origin ? String(host.location.origin) : ''; } catch { siteOrigin = ''; }
  if (siteOrigin === 'null' || siteOrigin === walletOrigin) siteOrigin = '';
  const openWindow = cfg.openWindow || ((url, name, features) => host.open(url, name, features));
  const requestTimeoutMs = cfg.requestTimeoutMs ?? HOSTED_REQUEST_TIMEOUT_MS;
  const connectRequestTimeoutMs = cfg.connectRequestTimeoutMs ?? cfg.requestTimeoutMs ?? HOSTED_CONNECT_REQUEST_TIMEOUT_MS;
  const handshakeTimeoutMs = cfg.handshakeTimeoutMs ?? HOSTED_HANDSHAKE_TIMEOUT_MS;
  // A parent page controls an iframe's clipping and everything drawn around it, so an embedded
  // frame cannot be an independent approval boundary for money or signatures. Production uses
  // the named top-level window/tab. The iframe shell is explicit opt-in for non-sensitive UI.
  const useIframe = cfg.useIframe === true;
  // How a CONNECT leaves the page. 'auto' opens the wallet in a window on a desktop browser and
  // sends this same tab to the wallet on a phone or an installed app, where a second window is
  // the thing browsers block or lose. The wallet brings the person back to this exact page
  // either way (wallet/web/requestMode.js on the wallet side, lib/walletReturn.js here).
  const connectMode = cfg.connectMode || 'auto';
  let redirecting = false;
  const redirectWaiters = new Set();

  let walletWindow = null;
  let iframeEl = null;
  let overlayEl = null;
  let readyPromise = null; // in-flight handshake, shared by concurrent callers
  let cancelHandshake = null;
  let handshakeDeadline = 0;
  let reviewSupported = false;
  let readyBuild = null;
  // Vite supplies this literal for every site build, including previews.
  // The standalone provider harness does not have a site build.
  /* global __COVEX_SITE_BUILD__ */
  const siteBuild = typeof __COVEX_SITE_BUILD__ === 'undefined' ? null : __COVEX_SITE_BUILD__;
  const staleBuild = () => new Error('Cannot verify this release. Refresh Covex and reopen the wallet before requesting approval.');
  function sameBuild(value) {
    return value?.release === true && value.dirty === false && value.protocol_version === HOSTED_VERSION &&
      ['commit','wallet_commit'].every(key => typeof value[key] === 'string' &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value[key]) && value[key] === siteBuild[key]);
  }
  async function checkCurrentBuild() {
    if (!sameBuild(siteBuild)) throw staleBuild();
    const ctrl = new AbortController();
    const timer = setTimeout(()=>ctrl.abort(), 8000);
    try {
      const response = await host.fetch('/build-info.json', {
        cache:'no-store', credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', signal:ctrl.signal,
      });
      if (!response.ok || !sameBuild(await response.json())) throw staleBuild();
      ctrl.signal.throwIfAborted();
    } catch { throw staleBuild(); }
    finally { clearTimeout(timer); }
  }
  let awaitingGesture = null;
  let resuming = null;
  let priorBodyOverflow = null;
  let priorFocusedElement = null;
  let closeButtonEl = null;
  let overlayKeydownHandler = null;
  let closeButtonClickHandler = null;
  let backgroundObserver = null;
  let modalStateActive = false;
  let disconnectPromise = null;
  const priorInertStates = new Map();
  const inflight = new Map(); // id -> { resolve, reject, timer, type, posted }

  // ── the remembered account ────────────────────────────────────────────────────────────────
  // The window does not survive a page reload, so without this the site would show "not
  // connected" every time the user refreshed, even though nothing about the authorization
  // changed. Only the ADDRESS is remembered, which is public and already on screen; it is not
  // an authorization to sign, because every signature still opens the wallet and waits for a
  // human there. Clearing it is the disconnect.
  const STORE_KEY = 'covex_hosted_wallet_address';
  const store = cfg.store !== undefined ? cfg.store
    : browserStorage(globalThis, 'localStorage');
  const readStored = () => {
    try { return store ? store.getItem(STORE_KEY) : null; } catch { return null; }
  };
  const writeStored = (v) => {
    try {
      if (!store) return;
      if (v) store.setItem(STORE_KEY, v);
      else store.removeItem(STORE_KEY);
    } catch { /* private mode: the session simply does not survive a reload */ }
  };
  let sessionAddress = readStored();
  const setSessionAddress = (v) => { sessionAddress = v || null; writeStored(sessionAddress); };
  const syncSessionAddress = (v) => {
    const next = v || null;
    if (next === sessionAddress) return;
    sessionAddress = next;
    reconcile();
    provider._emit(PROVIDER_EVENTS.ACCOUNTS_CHANGED, next ? [next] : []);
  };
  host.addEventListener('storage', (event) => {
    if (!event || (event.key !== STORE_KEY && event.key !== null)) return;
    if (event.storageArea && store && event.storageArea !== store) return;
    syncSessionAddress(typeof event.newValue === 'string' ? event.newValue : null);
  });

  const iframeAlive = () => {
    if (!useIframe || !iframeEl) return false;
    const doc = host.document;
    if (!doc || !doc.contains(iframeEl)) return false;
    walletWindow = iframeEl.contentWindow;
    return !!walletWindow;
  };
  // (2026-12-07): open is not enough. When the wallet cannot close its own connect window
  // it sends that window back to the site (requestMode.js), so the named wallet window can end
  // up showing a page of THIS site. HELLO posted to the wallet origin is then dropped by the
  // browser and every later signature waited 20 s for "Covex Wallet did not respond". The real
  // wallet is cross-origin, so its location cannot be read; a readable, non-blank location
  // means the window no longer shows the wallet.
  const popupAlive = () => !!walletWindow && !walletWindow.closed && !showsSitePage(walletWindow, siteOrigin);
  const alive = () => (useIframe ? iframeAlive() : popupAlive());

  const isInsideOverlay = (node) => {
    let current = node;
    while (current) {
      if (current === overlayEl) return true;
      current = current.parentNode;
    }
    return false;
  };

  function rememberAndInertBackground() {
    const doc = host.document;
    const body = doc && doc.body;
    if (!body) return;
    priorFocusedElement = isInsideOverlay(doc.activeElement) ? null : doc.activeElement;

    const inertNode = (node) => {
      if (!node || node === overlayEl || priorInertStates.has(node)) return;
      const hasAttribute = typeof node.hasAttribute === 'function' && node.hasAttribute('inert');
      priorInertStates.set(node, {
        inert: Boolean(node.inert),
        hasAttribute,
        attributeValue: hasAttribute && typeof node.getAttribute === 'function'
          ? node.getAttribute('inert')
          : null,
      });
      node.inert = true;
    };

    for (const child of Array.from(body.children || [])) inertNode(child);
    const Observer = host.MutationObserver;
    if (typeof Observer === 'function') {
      backgroundObserver = new Observer((records) => {
        for (const record of records) {
          for (const node of Array.from(record.addedNodes || [])) inertNode(node);
        }
      });
      backgroundObserver.observe(body, { childList: true });
    }
  }

  function restoreBackgroundAndFocus() {
    if (backgroundObserver) backgroundObserver.disconnect();
    backgroundObserver = null;
    for (const [node, state] of priorInertStates) {
      try {
        node.inert = state.inert;
        if (state.hasAttribute && typeof node.setAttribute === 'function') {
          node.setAttribute('inert', state.attributeValue ?? '');
        } else if (!state.hasAttribute && typeof node.removeAttribute === 'function') {
          node.removeAttribute('inert');
        }
      } catch { /* a page may remove a background node while the wallet is open */ }
    }
    priorInertStates.clear();

    const target = priorFocusedElement;
    priorFocusedElement = null;
    const doc = host.document;
    if (target && typeof target.focus === 'function'
      && (!doc || typeof doc.contains !== 'function' || doc.contains(target))) {
      try { target.focus(); } catch { /* the prior control may no longer be focusable */ }
    }
  }

  function activateModalState() {
    if (modalStateActive || !overlayEl) return;
    modalStateActive = true;
    rememberAndInertBackground();
    overlayKeydownHandler = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation?.();
        removeIframeOverlay();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = [closeButtonEl, iframeEl].filter((node) => node && typeof node.focus === 'function');
      if (focusable.length === 0) return;
      const active = host.document && host.document.activeElement;
      const index = focusable.indexOf(active);
      const nextIndex = event.shiftKey
        ? (index <= 0 ? focusable.length - 1 : index - 1)
        : (index < 0 || index === focusable.length - 1 ? 0 : index + 1);
      event.preventDefault();
      focusable[nextIndex].focus();
    };
    overlayEl.addEventListener('keydown', overlayKeydownHandler);
    try { closeButtonEl?.focus(); } catch { /* a detached or disabled close button cannot focus */ }
  }

  function deactivateModalState() {
    if (!modalStateActive) return;
    modalStateActive = false;
    if (overlayEl && overlayKeydownHandler) {
      overlayEl.removeEventListener('keydown', overlayKeydownHandler);
    }
    overlayKeydownHandler = null;
    restoreBackgroundAndFocus();
  }

  function showIframeOverlay() {
    if (!overlayEl) return;
    overlayEl.style.display = 'flex';
    const body = host.document && host.document.body;
    if (body && priorBodyOverflow === null) {
      priorBodyOverflow = body.style.overflow || '';
      body.style.overflow = 'hidden';
    }
    activateModalState();
  }
  function hideIframeOverlay() {
    if (overlayEl) overlayEl.style.display = 'none';
    const body = host.document && host.document.body;
    if (body && priorBodyOverflow !== null) body.style.overflow = priorBodyOverflow;
    priorBodyOverflow = null;
    deactivateModalState();
  }

  function removeIframeOverlay() {
    if (cancelHandshake) cancelHandshake('The Covex Wallet request was cancelled.');
    rejectAllInflight('The Covex Wallet request was cancelled.');
    if (overlayEl && overlayEl.parentNode) {
      try { overlayEl.parentNode.removeChild(overlayEl); } catch { /* already gone */ }
    }
    const body = host.document && host.document.body;
    if (body && priorBodyOverflow !== null) body.style.overflow = priorBodyOverflow;
    priorBodyOverflow = null;
    deactivateModalState();
    if (closeButtonEl && closeButtonClickHandler) {
      closeButtonEl.removeEventListener('click', closeButtonClickHandler);
    }
    closeButtonClickHandler = null;
    closeButtonEl = null;
    overlayEl = null;
    iframeEl = null;
    walletWindow = null;
    readyPromise = null;
  }

  function ensureIframe() {
    const doc = host.document;
    if (!doc || !doc.body) return false;
    if (iframeAlive()) {
      showIframeOverlay();
      return true;
    }
    let overlay = doc.getElementById(IFRAME_OVERLAY_ID);
    if (!overlay) {
      // A class-based shell gives the wallet a real responsive mode. On a phone it becomes a
      // full-screen browser surface with safe-area padding; on a larger screen it remains the
      // focused wallet card. Keeping this CSS on the SITE origin also means the wallet origin
      // stays isolated and cannot style or inspect its parent.
      if (!doc.getElementById(IFRAME_STYLE_ID)) {
        const style = doc.createElement('style');
        style.id = IFRAME_STYLE_ID;
        style.textContent = `
#${IFRAME_OVERLAY_ID}{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(2,6,8,.78);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
#${IFRAME_OVERLAY_ID} .covex-wallet-frame{position:relative;display:flex;flex-direction:column;width:min(460px,100%);height:min(780px,calc(100vh - 40px));height:min(780px,calc(100dvh - 40px));background:#070a0b;border:1px solid rgba(73,234,203,.32);border-radius:24px;overflow:hidden;box-shadow:0 32px 100px rgba(0,0,0,.72),0 0 0 1px rgba(255,255,255,.04)}
#${IFRAME_OVERLAY_ID} .covex-wallet-header{position:relative;z-index:2;display:flex;flex:0 0 auto;align-items:center;justify-content:flex-end;min-height:60px;padding:12px 12px 8px;background:#070a0b;border-bottom:1px solid rgba(255,255,255,.08)}
#${IFRAME_OVERLAY_ID} .covex-wallet-close{position:relative;min-width:44px;height:44px;padding:0 15px;border-radius:999px;border:1px solid rgba(255,255,255,.13);background:rgba(18,24,25,.96);color:#fff;font:650 12px/1 system-ui,sans-serif;letter-spacing:.01em;cursor:pointer;box-shadow:0 6px 24px rgba(0,0,0,.32);-webkit-tap-highlight-color:transparent}
#${IFRAME_OVERLAY_ID} .covex-wallet-close:focus-visible{outline:2px solid #49eacb;outline-offset:2px}
#${IFRAME_OVERLAY_ID} .covex-wallet-iframe{display:block;flex:1 1 auto;width:100%;min-height:0;border:0;background:#070a0b}
@media(max-width:640px){#${IFRAME_OVERLAY_ID}{align-items:stretch;justify-content:stretch;padding:0;background:#070a0b}#${IFRAME_OVERLAY_ID} .covex-wallet-frame{width:100%;height:100vh;height:100dvh;max-width:none;max-height:none;border:0;border-radius:0;box-shadow:none}#${IFRAME_OVERLAY_ID} .covex-wallet-header{min-height:calc(58px + env(safe-area-inset-top));padding:max(10px,env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) 8px max(10px,env(safe-area-inset-left))}#${IFRAME_OVERLAY_ID} .covex-wallet-close{height:44px;padding:0 16px}}
@media(prefers-reduced-motion:no-preference){#${IFRAME_OVERLAY_ID}{animation:covexWalletFade .18s ease-out}#${IFRAME_OVERLAY_ID} .covex-wallet-frame{animation:covexWalletRise .24s cubic-bezier(.22,1,.36,1)}@keyframes covexWalletFade{from{opacity:0}to{opacity:1}}@keyframes covexWalletRise{from{opacity:0;transform:translateY(12px) scale(.985)}to{opacity:1;transform:none}}}`;
        (doc.head || doc.body).appendChild(style);
      }
      overlay = doc.createElement('div');
      overlay.id = IFRAME_OVERLAY_ID;
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', 'Covex Wallet');
      overlay.style.display = 'flex';
      const frame = doc.createElement('div');
      frame.className = 'covex-wallet-frame';
      const header = doc.createElement('div');
      header.className = 'covex-wallet-header';
      header.setAttribute('data-covex-wallet-shell-inset', 'top');
      const close = doc.createElement('button');
      close.type = 'button';
      close.className = 'covex-wallet-close';
      close.setAttribute('aria-label', 'Close wallet');
      close.textContent = 'Close';
      const iframe = doc.createElement('iframe');
      iframe.title = 'Covex Wallet';
      iframe.className = 'covex-wallet-iframe';
      // Keep the cross-origin wallet functional while denying top navigation, popup creation,
      // and every capability it does not need. allow-same-origin preserves the wallet origin's
      // encrypted local vault; it does not expose that origin to this different-origin parent.
      iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
      iframe.setAttribute('allow', 'clipboard-write');
      iframe.src = walletUrl;
      header.appendChild(close);
      frame.appendChild(header);
      frame.appendChild(iframe);
      overlay.appendChild(frame);
      doc.body.appendChild(overlay);
      closeButtonClickHandler = (e) => {
        e.preventDefault();
        // Hiding the iframe left a connect/sign request pending until its 130s timeout.
        // Closing it cancels the request immediately while preserving the remembered public
        // address, so the next explicit wallet action can reopen and unlock the vault.
        removeIframeOverlay();
      };
      close.addEventListener('click', closeButtonClickHandler);
      overlayEl = overlay;
      iframeEl = iframe;
      closeButtonEl = close;
    } else {
      overlayEl = overlay;
      iframeEl = overlay.querySelector('iframe');
      closeButtonEl = overlay.querySelector('button');
      if (closeButtonEl) {
        closeButtonClickHandler = (e) => {
          e.preventDefault();
          removeIframeOverlay();
        };
        closeButtonEl.addEventListener('click', closeButtonClickHandler);
      }
      if (iframeEl && !iframeEl.src) iframeEl.src = walletUrl;
    }
    if (!iframeEl) return false;
    walletWindow = iframeEl.contentWindow;
    showIframeOverlay();
    readyPromise = null;
    return !!walletWindow;
  }

  // KasWare puts a confirmation popup on the dApp page. Covex Wallet signs in its own
  // window, which is often behind this tab, so Buy looks like it did nothing. This sheet
  // is the site-side popup: it cannot sign, and Open Covex Wallet is a fresh click that
  // the browser will allow to raise the real Approve card.
  let promptEl = null;
  let promptTitleEl = null;
  let promptTextEl = null;
  let promptAddrEl = null;
  let promptType = null;
  let prepareCancelledAt = 0;
  let promptKeyHandler = null;
  let promptOpenOverride = null;
  let urlCancel = null;

  function cancelFromPrompt() {
    if (urlCancel) { urlCancel(); return; }
    if (awaitingGesture) { awaitingGesture.cancel(); return; }
    if (resuming) { resuming.finish(null); return; }
    const type = promptType;
    if (type === 'PREPARE') prepareCancelledAt = Date.now();
    hideApprovalPrompt();
    const scoped = [...inflight.values()].some(slot => slot.review);
    for (const [id, slot] of [...inflight.entries()]) {
      if (scoped && !slot.review) continue;
      settle(id, 'reject', slot.posted && isSendType(slot.type) ? sendOutcomeUnknownError() : cancelledError(slot.type || type));
    }
    // A named wallet may also be reviewing a request from a different tab.
    if (scoped) {
      try { host.dispatchEvent(new CustomEvent('covex:wallet-request-cancelled', { detail: { type } })); } catch { /* no CustomEvent */ }
      return;
    }
    if (cancelHandshake) cancelHandshake(cancelledError(type).message);
    readyPromise = null;
    if (alive()) {
      try { walletWindow.close(); } catch { /* already gone */ }
    }
    walletWindow = null;
    try { host.dispatchEvent(new CustomEvent('covex:wallet-request-cancelled', { detail: { type } })); } catch { /* no CustomEvent */ }
  }

  function approvalPromptCopy(type) {
    if (type === PAGE_MESSAGES.REQUEST_ACCOUNTS) {
      return { title: 'Connect to Covex', text: 'Approve in Covex Wallet to share your address.' };
    }
    if (isSendType(type)) {
      return { title: 'Payment request', text: 'Review and approve the payment in Covex Wallet.' };
    }
    if (type === PAGE_MESSAGES.SIGN_MESSAGE) {
      return { title: 'Message signature', text: 'Approve in Covex Wallet. No funds move.' };
    }
    if (type === 'PREPARE') {
      return { title: 'Getting ready', text: 'Keep Covex Wallet open. The request appears there shortly.' };
    }
    return { title: 'Transaction request', text: 'Review the outputs and fee in Covex Wallet, then approve.' };
  }

  // The site this request comes from, shown the way the wallet shows it: its icon (or a
  // letter) and its host, plus a shortened preview of the remembered address when there is one.
  function approvalSiteName() {
    try {
      const h = host.location && host.location.hostname;
      if (h) return String(h);
    } catch { /* a host without a location */ }
    return 'Covex';
  }

  function approvalSiteIconHref() {
    try {
      const doc = host.document;
      if (!doc || typeof doc.querySelector !== 'function') return '';
      const link = doc.querySelector('link[rel~="icon"][type="image/svg+xml"], link[rel~="icon"][type="image/png"], link[rel~="icon"]');
      const href = link && link.getAttribute && link.getAttribute('href');
      if (!href) return '';
      return new URL(href, host.location.href).href;
    } catch { return ''; }
  }

  function shortAddress(address) {
    const a = String(address || '');
    return a.length > 22 ? `${a.slice(0, 11)}\u2026${a.slice(-6)}` : a;
  }

  function raiseWalletFromPrompt() {
    if (useIframe) {
      showIframeOverlay();
      return;
    }
    if (!alive()) {
      if (sessionAddress) adoptWindow(true);
      if (!alive()) ensureWindow();
    }
    if (alive()) {
      try { walletWindow.focus(); } catch { /* not focusable */ }
    }
  }

  function hideApprovalPrompt() {
    if (promptKeyHandler && host.document) {
      try { if (typeof host.document.removeEventListener === 'function') host.document.removeEventListener('keydown', promptKeyHandler, true); } catch { /* gone */ }
    }
    promptKeyHandler = null;
    promptType = null;
    promptOpenOverride = null;
    if (!promptEl) return;
    if (promptEl.parentNode) {
      try { promptEl.parentNode.removeChild(promptEl); } catch { /* already gone */ }
    }
    promptEl = null;
    promptTitleEl = null;
    promptTextEl = null;
    promptAddrEl = null;
  }

  function showApprovalPrompt(type) {
    if (useIframe) return;
    const doc = host.document;
    if (!doc || !doc.body) return;
    const copy = approvalPromptCopy(type);
    if (!doc.getElementById(APPROVAL_PROMPT_STYLE_ID)) {
      const style = doc.createElement('style');
      style.setAttribute('id', APPROVAL_PROMPT_STYLE_ID);
      style.id = APPROVAL_PROMPT_STYLE_ID;
      const P = `#${APPROVAL_PROMPT_ID}`;
      style.textContent = `
${P}{position:fixed;inset:0;z-index:2147482500;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(4,7,10,.56);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
${P} .covex-wallet-approval-sheet{position:relative;display:flex;flex-direction:column;gap:12px;width:min(380px,100%);box-sizing:border-box;padding:16px;overflow:hidden;background:rgba(13,16,22,.96);border:1px solid rgba(255,255,255,.09);border-radius:20px;box-shadow:0 24px 70px -20px rgba(0,0,0,.8)}
${P} .covex-wallet-approval-sheet::before{content:"";position:absolute;inset:0 0 auto 0;height:2px;background:linear-gradient(90deg,transparent,rgba(73,234,203,.6),transparent) -40% 0/40% 100% no-repeat;animation:covexWalletApprovalSlide 2s ease-in-out infinite}
@keyframes covexWalletApprovalSlide{to{background-position:140% 0}}
${P} .covex-wallet-approval-site{display:flex;align-items:center;gap:10px;min-width:0;padding:9px 10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.06);border-radius:14px}
${P} .covex-wallet-approval-icon{flex:0 0 auto;display:grid;place-items:center;width:32px;height:32px;overflow:hidden;color:#a8f3e4;background:rgba(73,234,203,.09);border-radius:10px;font-size:14px;font-weight:600;line-height:1}
${P} .covex-wallet-approval-icon img{display:block;width:20px;height:20px;object-fit:contain}
${P} .covex-wallet-approval-who{min-width:0;display:flex;flex-direction:column;gap:2px}
${P} .covex-wallet-approval-host{margin:0;overflow:hidden;color:#f2f4f7;font-size:14px;font-weight:600;line-height:1.25;text-overflow:ellipsis;white-space:nowrap}
${P} .covex-wallet-approval-addr{margin:0;overflow:hidden;color:rgba(245,247,250,.5);font:12px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}
${P} .covex-wallet-approval-sheet h2{margin:4px 0 0;color:#f5f7fa;font-size:17px;font-weight:600;line-height:1.25;letter-spacing:-.01em}
${P} .covex-wallet-approval-sheet p.covex-wallet-approval-text{margin:-4px 0 2px;color:rgba(245,247,250,.62);font-size:14px;line-height:1.45}
${P} .covex-wallet-approval-x{position:absolute;top:6px;right:6px;z-index:1;display:grid;place-items:center;width:44px;height:44px;padding:0;margin:0;color:rgba(245,247,250,.62);background:transparent;border:0;border-radius:12px;cursor:pointer;font-family:inherit}
${P} .covex-wallet-approval-x:hover{color:#f5f7fa;background:rgba(255,255,255,.06)}
${P} .covex-wallet-approval-x:focus-visible{outline:2px solid rgba(73,234,203,.7);outline-offset:-2px}
${P} .covex-wallet-approval-x svg{width:18px;height:18px;display:block}
${P} .covex-wallet-approval-site{margin-right:40px}
${P} .covex-wallet-approval-open{box-sizing:border-box;width:100%;min-height:44px;padding:0 16px;color:#a8f3e4;background:rgba(73,234,203,.09);border:1px solid rgba(73,234,203,.34);border-radius:12px;font-size:14.5px;font-weight:600;line-height:1;font-family:inherit;cursor:pointer;transition:background-color .16s,border-color .16s,transform .16s}
${P} .covex-wallet-approval-open:hover{background:rgba(73,234,203,.15);border-color:rgba(73,234,203,.5)}
${P} .covex-wallet-approval-open:active{transform:scale(.99)}
${P} .covex-wallet-approval-open:focus-visible{outline:2px solid rgba(73,234,203,.7);outline-offset:2px}
@media(prefers-reduced-motion:reduce){${P} .covex-wallet-approval-sheet::before{animation:none;background:rgba(73,234,203,.25)}${P} .covex-wallet-approval-open{transition:none}}
@media(max-width:640px){${P}{align-items:flex-end;padding:8px 8px max(8px,env(safe-area-inset-bottom))}${P} .covex-wallet-approval-sheet{width:100%}}`;
      (doc.head || doc.body).appendChild(style);
    }
    if (!promptEl) {
      const overlay = doc.createElement('div');
      overlay.id = APPROVAL_PROMPT_ID;
      overlay.setAttribute('id', APPROVAL_PROMPT_ID);
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('data-covex', 'hosted-approval-popup');
      const sheet = doc.createElement('div');
      sheet.className = 'covex-wallet-approval-sheet';

      const site = doc.createElement('div');
      site.className = 'covex-wallet-approval-site';
      const icon = doc.createElement('span');
      icon.className = 'covex-wallet-approval-icon';
      icon.setAttribute('aria-hidden', 'true');
      const name = approvalSiteName();
      const letter = name.replace(/^www\./, '').charAt(0).toUpperCase() || 'C';
      icon.textContent = letter;
      const iconHref = approvalSiteIconHref();
      if (iconHref) {
        const img = doc.createElement('img');
        img.setAttribute('alt', '');
        img.setAttribute('width', '20');
        img.setAttribute('height', '20');
        img.addEventListener('load', () => { icon.textContent = ''; icon.appendChild(img); });
        img.addEventListener('error', () => { /* the letter stays */ });
        img.setAttribute('src', iconHref);
      }
      const who = doc.createElement('div');
      who.className = 'covex-wallet-approval-who';
      const hostLine = doc.createElement('p');
      hostLine.className = 'covex-wallet-approval-host';
      hostLine.textContent = name;
      const addr = doc.createElement('p');
      addr.className = 'covex-wallet-approval-addr';
      who.appendChild(hostLine);
      who.appendChild(addr);
      site.appendChild(icon);
      site.appendChild(who);

      const title = doc.createElement('h2');
      const text = doc.createElement('p');
      text.className = 'covex-wallet-approval-text';
      const open = doc.createElement('button');
      open.type = 'button';
      open.className = 'covex-wallet-approval-open';
      open.textContent = 'Open Covex Wallet';
      open.addEventListener('click', (event) => {
        event.preventDefault();
        if (promptOpenOverride) promptOpenOverride();
        else raiseWalletFromPrompt();
      });
      const closeX = doc.createElement('button');
      closeX.type = 'button';
      closeX.className = 'covex-wallet-approval-x';
      closeX.setAttribute('aria-label', 'Close and cancel this request');
      closeX.setAttribute('data-covex', 'hosted-approval-close');
      closeX.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      closeX.addEventListener('click', (event) => {
        event.preventDefault();
        cancelFromPrompt();
      });
      sheet.appendChild(closeX);
      sheet.appendChild(site);
      sheet.appendChild(title);
      sheet.appendChild(text);
      sheet.appendChild(open);
      overlay.appendChild(sheet);
      doc.body.appendChild(overlay);
      promptEl = overlay;
      promptTitleEl = title;
      promptTextEl = text;
      promptAddrEl = addr;
    }
    promptType = type;
    if (!promptKeyHandler) {
      promptKeyHandler = (event) => {
        if (event.key === 'Escape' || event.key === 'Esc') {
          event.preventDefault();
          event.stopPropagation();
          cancelFromPrompt();
        }
      };
      if (typeof doc.addEventListener === 'function') doc.addEventListener('keydown', promptKeyHandler, true);
    }
    promptEl.setAttribute('aria-label', copy.title);
    promptTitleEl.textContent = copy.title;
    promptTextEl.textContent = copy.text;
    if (promptAddrEl) {
      const preview = sessionAddress ? shortAddress(sessionAddress) : '';
      promptAddrEl.textContent = preview;
      if (promptAddrEl.style) promptAddrEl.style.display = preview ? '' : 'none';
    }
  }

  function settle(id, how, arg) {
    const slot = inflight.get(id);
    if (!slot) return;
    clearTimeout(slot.timer);
    inflight.delete(id);
    if (slot.review) {
      if (how !== 'resolve') control(slot, 'cancel');
      const marker = savedReview();
      if (marker?.id === id) sessionStore.del(REVIEW_KEY);
    }
    if (how === 'resolve') slot.resolve(arg);
    else slot.reject(arg);
  }

  function rejectAllInflight(message) {
    for (const [id, slot] of [...inflight.entries()]) {
      const error = isSendType(slot.type) && slot.posted
        ? sendOutcomeUnknownError()
        : SIGNING_TYPES.has(slot.type) && slot.posted
          ? signatureOutcomeUnknownError()
        : new Error(message);
      settle(id, 'reject', error);
    }
  }

  // THE ONLY PLACE INBOUND DATA IS TRUSTED. Two independent gates, both set by the browser and
  // neither writable by a page: the origin the message really came from, and the window handle
  // it really came from. A message failing either is not an error to report - other scripts on
  // this page use postMessage for their own reasons - it is simply not ours.
  host.addEventListener('message', (ev) => {
    if (normalizeOrigin(ev.origin) !== walletOrigin) return;
    const msg = ev.data;
    if (hostedEnvelopeDefect(msg)) return;
    if (msg.kind === HOSTED_KINDS.EVENT && msg.event === 'covexReviewWaiting') {
      // Only a live, locally requested resume may acquire a handle. The id
      // is tab-local and the wallet independently checks the original sender.
      if (resuming && ev.source && msg.payload?.id === resuming.id) resuming.finish(ev.source);
      return;
    }
    if (!walletWindow || ev.source !== walletWindow) return;

    if (msg.kind === HOSTED_KINDS.RESPONSE) {
      const slot = inflight.get(msg.id);
      if (!slot || !current(slot)) return;
      if (msg.ok) settle(msg.id, 'resolve', msg.result);
      else settle(msg.id, 'reject', errorFromHostedResponse(msg));
      return;
    }
    if (msg.kind === HOSTED_KINDS.EVENT) {
      if (msg.event === 'covexReview') {
        const slot = inflight.get(msg.payload?.id);
        if (slot?.review && current(slot) && typeof msg.payload.challenge === 'string') {
          control(slot, 'confirm', msg.payload.challenge);
        }
        return;
      }
      if (msg.event === PROVIDER_EVENTS.NETWORK_CHANGED && msg.payload !== 'mainnet') {
        for (const [id, slot] of inflight) if (slot.review) settle(id, 'reject', new Error('Network changed. Reconnect and review again.'));
      }
      // Keep the cached address honest when the wallet says the account changed or it locked,
      // so a later silent getAccounts() cannot answer with an account the wallet has dropped.
      if (msg.event === PROVIDER_EVENTS.ACCOUNTS_CHANGED) {
        const list = Array.isArray(msg.payload) ? msg.payload : [];
        setSessionAddress(list.length > 0 ? list[0] : null);
        reconcile();
      }
      provider._emit(msg.event, msg.payload);
    }
  });

  /** Adopt the wallet window a PREVIOUS page context opened, or - when `create` allows it -
   *  open one into the same named target.
   *
   * WHY THIS EXISTS: the popup handle lives in page JS, so a reload of the SITE (or landing on
   *  /sandbox directly) forgets it while the wallet window sits right there, open and unlocked.
   *  Without adoption every request after a reload failed with "the wallet window is not open"
   *  - to a user looking at the open wallet window. window.open with an EMPTY url and the shared
   * window NAME is a lookup: an existing window comes back un-navigated (session intact); only
   *  when none exists does the browser create a blank one, which is either navigated to the
   * wallet (create: true, for requests where summoning the wallet is the point) or closed
   * again (create: false, so a background probe can never spawn a stray popup).
   */
  function gestureAllowsOpen() {
    try {
      const activation = host.navigator && host.navigator.userActivation;
      if (activation && activation.isActive === false) return false;
    } catch { /* a host without the API still opens from the click that called us */ }
    return true;
  }

  function openHostedWindow(url, name, features) {
    if (!gestureAllowsOpen()) return null;
    try {
      const opened = openWindow(url, name, features);
      if (opened && typeof opened.focus === 'function') {
        try { opened.focus(); } catch { /* ignore */ }
      }
      return opened;
    } catch { return null; }
  }

  function adoptWindow(create) {
    if (!useIframe && walletWindow && !walletWindow.closed && showsSitePage(walletWindow, siteOrigin)) {
      // Our own wallet window, now showing a site page. Send it back to the wallet when a click
      // asked for the wallet; a background read leaves it alone.
      if (!create) return false;
      try { walletWindow.location.href = walletUrl; } catch { return false; }
      readyPromise = null;
      return true;
    }
    if (useIframe) {
      if (iframeAlive()) {
        showIframeOverlay();
        return true;
      }
      return create ? ensureIframe() : false;
    }
    if (alive()) return true;
    // A background read must never call window.open. An empty-URL named lookup still
    // creates a blank popup when the wallet is closed, which is the auto-open glitch.
    if (!create) return false;
    let w;
    w = openHostedWindow('', WINDOW_NAME, hostedWalletWindowFeatures(host));
    if (!w) return false;
    // A freshly created blank window is same-origin, so its href is readable; the REAL wallet
    // window is cross-origin and the read throws, which is exactly the signal wanted.
    let isBlank;
    try { isBlank = !!w.location && w.location.href === 'about:blank'; } catch { isBlank = false; }
    if (!isBlank && showsSitePage(w, siteOrigin)) {
      // The named wallet window exists but shows a site page (see popupAlive). Reuse it.
      try { w.location.href = walletUrl; } catch { return false; }
      readyPromise = null;
      walletWindow = w;
      return true;
    }
    if (isBlank) {
      if (!create) {
        try { w.close(); } catch { /* nothing to close */ }
        return false;
      }
      try { w.location.href = walletUrl; } catch { return false; }
    }
    if (walletWindow !== w) readyPromise = null;
    walletWindow = w;
    return true;
  }

  /** Open the wallet window if it is not already there. MUST be reached synchronously from a
   *  user gesture the first time, or the browser blocks it.
   *
   * NO adoption probe here, deliberately: on a lookup MISS the browser CREATES a blank window,
   * so probing on the connect click flashed an about:blank popup at every first-time user.
   *  Opening the wallet URL straight into the named target does the right thing in both cases -
   *  fresh window when none exists, and a navigation of the existing one when it does (which
   *  reloads it to the unlock screen; for the explicit Connect entry point that is honest).
   *  Mid-session calls are where a reload would be wrong, and they adopt instead (below). */
  function wantsRedirect() {
    if (useIframe) return false;
    if (connectMode === 'redirect') return true;
    return connectMode === 'auto' && hostedWalletUsesFullTab(host);
  }

  /** A fresh click, as far as the browser says. Stricter than gestureAllowsOpen: a missing API
   *  is NOT treated as a click, because this guards leaving the page. */
  function hasLiveActivation() {
    try {
      const activation = host.navigator && host.navigator.userActivation;
      return !!activation && activation.isActive === true;
    } catch { return false; }
  }

  /** Send THIS tab to the wallet's approve screen. The answer comes back in the address of the
   * page the person was on (lib/walletReturn.js). Only from a click: a page that navigates
   *  somebody away unasked is worse than a blocked popup. */
  function startRedirect() {
    if (useIframe) return false;
    if (redirecting) return true;
    if (!gestureAllowsOpen()) return false;
    const record = (cfg.beginRedirect || (() => beginWalletRedirect(host)))();
    if (!record) return false;
    let target;
    try {
      target = buildWalletRequestUrl(walletUrl, {
        mode: REQUEST_MODES.REDIRECT,
        returnUrl: record.returnUrl,
        nonce: record.nonce,
      });
    } catch { return false; }
    redirecting = true;
    try {
      (cfg.navigate || ((url) => host.location.assign(url)))(target);
    } catch {
      redirecting = false;
      return false;
    }
    return true;
  }

  /** The connect promise of a page that is on its way out. It expires if the
   *  browser blocks navigation. Coming back from the browser's back-forward cache rejects
   *  it, so a person who backs out of the wallet is not left on a spinner. */
  function pendingForRedirect() {
    return new Promise((_resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timer);
        redirectWaiters.delete(finish);
        reject(error);
      };
      const timer = setTimeout(() => {
        redirecting = false;
        cancelWalletRedirect(host);
        finish(new Error('Wallet connection timed out. Connect again.'));
      }, connectRequestTimeoutMs);
      redirectWaiters.add(finish);
    });
  }
  host.addEventListener('pageshow', (event) => {
    if (!redirecting || !event || event.persisted !== true) return;
    redirecting = false;
    cancelWalletRedirect(host);
    const waiters = [...redirectWaiters];
    redirectWaiters.clear();
    for (const reject of waiters) reject(new Error('The wallet connection was cancelled.'));
  });

  function connectWindowUrl() {
    let returnUrl = '';
    try { returnUrl = String(host.location && host.location.href || ''); } catch { /* no location */ }
    try {
      return buildWalletRequestUrl(walletUrl, { mode: REQUEST_MODES.POPUP, returnUrl });
    } catch { return walletUrl; }
  }

  /** `purpose` 'connect' opens the wallet on its approve screen (request parameters in the
   *  address) and, on a phone or after a blocked window, goes there in this tab instead. */
  function ensureWindow(purpose) {
    if (useIframe) return ensureIframe();
    if (alive()) return true;
    walletWindow = null;
    readyPromise = null;
    if (purpose !== 'connect') {
      const plain = openHostedWindow(walletUrl, WINDOW_NAME, hostedWalletWindowFeatures(host));
      if (!plain) return false;
      walletWindow = plain;
      return true;
    }
    if (wantsRedirect()) return startRedirect();
    const w = openHostedWindow(connectWindowUrl(), WINDOW_NAME, hostedWalletWindowFeatures(host));
    if (!w) return hasLiveActivation() ? startRedirect() : false;
    walletWindow = w;
    return true;
  }

  /** Poll HELLO until the wallet answers READY. Resolves once per opened window. */
  function handshake() {
    if (readyPromise) return readyPromise;
    reviewSupported = false;
    readyBuild = null;
    handshakeDeadline = Date.now() + handshakeTimeoutMs;
    readyPromise = new Promise((resolve, reject) => {
      let timer = null;
      let poll = null;
      const stop = () => {
        clearInterval(poll);
        clearTimeout(timer);
        host.removeEventListener('message', onReady);
        cancelHandshake = null;
      };
      cancelHandshake = (message) => {
        stop();
        readyPromise = null;
        reject(new Error(message));
      };
      const onReady = (ev) => {
        if (normalizeOrigin(ev.origin) !== walletOrigin) return;
        if (!walletWindow || ev.source !== walletWindow) return;
        if (hostedEnvelopeDefect(ev.data, { kind: HOSTED_KINDS.READY })) return;
        if (Date.now() >= handshakeDeadline) { cancelHandshake?.('Wallet handshake timed out. Connect again.'); return; }
        reviewSupported = ev.data.reviewVersion === 1;
        readyBuild = ev.data.build;
        stop();
        resolve(true);
      };
      host.addEventListener('message', onReady);
      const ping = () => {
        if (!alive()) {
          stop();
          readyPromise = null;
          reject(new Error(NO_WINDOW_MESSAGE));
          return;
        }
        try { walletWindow.postMessage(makeHello(), walletOrigin); } catch { cancelHandshake?.(NO_WINDOW_MESSAGE); }
      };
      poll = setInterval(ping, HELLO_INTERVAL_MS);
      timer = setTimeout(() => {
        stop();
        readyPromise = null;
        reject(new Error('Covex Wallet did not respond. Make sure it finished loading, then try again.'));
      }, handshakeTimeoutMs);
      ping();
    });
    return readyPromise;
  }

  // The only persistent marker is a request id, digest and deadline. It cannot
  // approve anything. A reload must ask explicitly for exactly the same bytes,
  // on the same route, account, wallet and network, before the original expiry.
  const REVIEW_KEY = 'covex.review.v1';
  function savedReview() {
    try {
      const marker = JSON.parse(sessionStore.get(REVIEW_KEY));
      if (marker && /^covexh-[a-f0-9]{32}$/.test(marker.id) && Number.isSafeInteger(marker.deadline)
          && Date.now() < marker.deadline && marker.deadline - Date.now() <= requestTimeoutMs) return marker;
    } catch { /* denied storage cannot restore */ }
    sessionStore.del(REVIEW_KEY);
    return null;
  }

  function control(slot, action, challenge) {
    try {
      walletWindow?.postMessage({ ...makeHello(), control: {
        id: slot.id, digest: slot.review.digest, action, challenge,
      } }, walletOrigin);
    } catch { /* the request still has a hard deadline */ }
  }

  function current(slot, timedOut = false) {
    if (timedOut || Date.now() >= slot.deadline || Date.now() < slot.createdAt) {
      settle(slot.id, 'reject', isSendType(slot.type) && slot.posted ? sendOutcomeUnknownError()
        : SIGNING_TYPES.has(slot.type) && slot.posted ? signatureOutcomeUnknownError()
          : new Error('Covex Wallet did not answer in time. Open it and try again.'));
      return false;
    }
    if (slot.review && (slot.route !== host.location?.href || slot.review.account !== sessionAddress
        || slot.review.network !== provider.network)) {
      settle(slot.id, 'reject', new Error('The active page, account or network changed. Review again.'));
      return false;
    }
    return true;
  }

  function reconcile() {
    if (cancelHandshake && Date.now() >= handshakeDeadline) cancelHandshake('Wallet handshake timed out. Connect again.');
    if (resuming && Date.now() >= resuming.deadline) resuming.finish(null);
    if (awaitingGesture && Date.now() >= awaitingGesture.deadline) awaitingGesture.expire();
    for (const slot of inflight.values()) {
      if (current(slot) && slot.review && slot.posted && alive()) control(slot, 'status');
    }
    if (inflight.size && !alive()) rejectClosedWindow();
  }
  for (const name of ['focus', 'pageshow', 'popstate', 'hashchange']) host.addEventListener(name, reconcile);
  host.document?.addEventListener?.('visibilitychange', reconcile);

  function send(type, payload, expectedResume) {
    return new Promise((resolve, reject) => {
      const createdAt = Date.now();
      let deadline = createdAt + (type === OPENING_TYPE ? connectRequestTimeoutMs : requestTimeoutMs);
      let id = randomRequestId();
      const route = host.location?.href;
      if (expectedResume && (!reviewSupported || expectedResume !== savedReview()?.id)) {
        throw new Error('Review expired or changed. Check the original wallet request before trying again.');
      }
      let review = null;
      let resume = false;
      if (SIGNING_TYPES.has(type) && reviewSupported) {
        const account = sessionAddress;
        const network = provider.network;
        if (network !== 'mainnet') throw new Error('Connect to Kaspa mainnet and review again.');
        const digest = urlPayloadKey(type, [route, walletOrigin, account, network, payload]);
        const saved = savedReview();
        if (expectedResume && saved?.digest !== digest) throw new Error('Request changed. Start a new review.');
        if (saved && account && saved.digest === digest) {
          id = saved.id;
          deadline = saved.deadline;
          resume = true;
        }
        review = { digest, deadline, account, network };
        if (account) sessionStore.set(REVIEW_KEY, JSON.stringify({ id, digest, deadline }));
      }
      const timer = setTimeout(() => {
        const slot = inflight.get(id);
        if (slot) current(slot, true);
      }, Math.max(0, deadline - createdAt));
      const slot = { id, resolve, reject, timer, type, posted: false, route, createdAt, deadline, review };
      inflight.set(id, slot);
      try {
        if (resume) control(slot, 'resume');
        else {
          const message = makeHostedRequest(type, payload, id);
          if (review) message.review = review;
          walletWindow.postMessage(message, walletOrigin);
        }
        if (inflight.get(id) === slot) slot.posted = true;
      } catch (e) {
        settle(id, 'reject', e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  // A closed window can never answer, so anything still waiting is resolved as an honest
  // failure instead of hanging until the request timeout. Cheap poll; no waiters, no work.
  const watchdog = setInterval(() => {
    if (!inflight.size) return;
    if (!alive()) { rejectClosedWindow(); return; }
    for (const slot of inflight.values()) current(slot);
  }, 500);
  function rejectClosedWindow() {
    for (const [id, slot] of [...inflight.entries()]) {
      settle(id, 'reject', isSendType(slot.type) && slot.posted ? sendOutcomeUnknownError() : cancelledError(slot.type));
    }
  }
  if (watchdog && typeof watchdog === 'object' && typeof watchdog.unref === 'function') watchdog.unref();

  // Legacy fragment handoff is opt-in only. Normal mobile and installed
  // clients send the request to a top-level wallet over postMessage.
  // URL handoffs cannot attest to the current wallet window. A release must handshake.
  const urlRequestsMode = siteBuild ? 'never' : cfg.urlRequests || 'never';
  function wantsUrlRequest(type) {
    if (useIframe || !isUrlRequestType(type) || urlRequestsMode === 'never') return false;
    return urlRequestsMode === 'always' || hostedWalletUsesFullTab(host);
  }
  const localStore = safeStore(cfg.urlStore !== undefined ? cfg.urlStore : browserStorage(globalThis, 'localStorage'));
  const sessionStore = safeStore(cfg.replayStore !== undefined ? cfg.replayStore : browserStorage(globalThis, 'sessionStorage'));

  function takeReplay(key) {
    const list = readReplay(sessionStore);
    const hit = list.find((r) => r.key === key);
    if (!hit) return null;
    sessionStore.set(URL_REPLAY_KEY, JSON.stringify(list.filter((r) => r !== hit)));
    return hit.res;
  }

  /** One signature request carried whole in the wallet's address. On a phone the tab that asks
   *  may be paused while the wallet tab is in front, so nothing here depends on this tab talking
   * to the wallet first: the wallet reads the request from its own address, shows the approve
   *  card, hands the answer to this tab and closes itself. When no window can open, this tab goes
   *  to the wallet and comes back to the same address with the answer. */
  function urlRequest(type, payload) {
    if (urlCancel) return Promise.reject(new Error('A wallet request is already open. Complete or cancel it first.'));
    let key;
    try {
      key = urlPayloadKey(type, [host.location?.href || '', readStored(), payload]);
    } catch { return Promise.reject(new Error('Cannot prepare this request. Rebuild the transaction and try again.')); }
    const replay = takeReplay(key);
    if (replay) {
      if (replay.ok) return Promise.resolve(replay.result);
      return Promise.reject(replay.cancelled ? cancelledError(type) : new Error(replay.error || 'Covex Wallet refused the request.'));
    }
    const nonce = randomNonceHex(host);
    const id = randomRequestId();
    let href;
    try { href = String(host.location.href || ''); } catch { href = ''; }
    const cut = href.indexOf('#');
    const base = cut >= 0 ? href.slice(0, cut) : href;
    const ownHash = cut >= 0 ? href.slice(cut) : '';
    let popupUrl;
    try {
      popupUrl = buildUrlRequestUrl(walletUrl, { mode: REQUEST_MODES.POPUP, returnUrl: base, nonce, id, type, payload });
    } catch {
      return Promise.reject(new Error('Covex Wallet could not take this request. Try again.'));
    }
    const pendKey = URL_PENDING_PREFIX + nonce;
    localStore.set(pendKey, JSON.stringify({ id, type, key, base, hash: ownHash, t: Date.now() }));
    return new Promise((resolve, reject) => {
      let done = false;
      let win = null;
      let closedAt = 0;
      const finish = (res) => {
        if (done) return;
        done = true;
        host.removeEventListener('message', onMessage);
        host.removeEventListener('storage', onStorage);
        host.removeEventListener('focus', resume);
        host.removeEventListener('pageshow', resume);
        host.document?.removeEventListener?.('visibilitychange', resume);
        clearTimeout(timer);
        clearInterval(poll);
        urlCancel = null;
        hideApprovalPrompt();
        localStore.del(pendKey);
        localStore.del(URL_RESULT_PREFIX + nonce);
        localStore.set(URL_ACK_PREFIX + nonce, '1');
        setTimeout(() => localStore.del(URL_ACK_PREFIX + nonce), 5000);
        if (res.ok) resolve(res.result);
        else reject(res.cancelled ? cancelledError(type) : new Error(String(res.error || 'Covex Wallet refused the request.')));
      };
      const onMessage = (ev) => {
        if (Date.now() >= deadline) { resume(); return; }
        if (!win || ev.source !== win || normalizeOrigin(ev.origin) !== walletOrigin) return;
        if (!isUrlResponse(ev.data, nonce) || ev.data.id !== id) return;
        finish(ev.data);
      };
      const onStorage = (ev) => {
        if (Date.now() >= deadline) { finish({ ok: false, error: 'Wallet request timed out. Retry signing.' }); return; }
        if (!ev || ev.key !== URL_RESULT_PREFIX + nonce || !ev.newValue) return;
        let r;
        try { r = JSON.parse(ev.newValue); } catch { return; }
        if (isUrlResponse(r, nonce) && r.id === id) finish(r);
      };
      host.addEventListener('message', onMessage);
      const deadline = Date.now() + requestTimeoutMs;
      const resume = () => {
        if (done) return;
        if (Date.now() >= deadline) {
          finish({ ok: false, error: 'Wallet request timed out. Retry signing.' });
          return;
        }
        const key = URL_RESULT_PREFIX + nonce;
        onStorage({ key, newValue: localStore.get(key) });
      };
      host.addEventListener('storage', onStorage);
      host.addEventListener('focus', resume);
      host.addEventListener('pageshow', resume);
      host.document?.addEventListener?.('visibilitychange', resume);
      const timer = setTimeout(() => finish({ ok: false, error: 'Covex Wallet did not answer in time. Open it and try again.' }), requestTimeoutMs);
      const poll = setInterval(() => {
        resume();
        if (done || !win) return;
        let closed;
        try { closed = win.closed; } catch { closed = true; }
        if (!closed) { closedAt = 0; return; }
        if (!closedAt) { closedAt = Date.now(); return; }
        if (Date.now() - closedAt < URL_CLOSE_GRACE_MS) return;
        finish({ ok: false, cancelled: true });
      }, 250);
      const openTab = () => {
        const w = openHostedWindow(popupUrl, WINDOW_NAME, hostedWalletWindowFeatures(host));
        if (!w) return false;
        win = w;
        closedAt = 0;
        if (walletWindow !== w) readyPromise = null;
        walletWindow = w;
        return true;
      };
      const goHere = () => {
        let target;
        try { target = buildUrlRequestUrl(walletUrl, { mode: REQUEST_MODES.REDIRECT, returnUrl: base, nonce, id, type, payload }); } catch { return false; }
        localStore.set(pendKey, JSON.stringify({ id, type, key, base, hash: ownHash, t: Date.now(), redirect: true }));
        try { if (host.scrollY > 0) host.sessionStorage.setItem('covex.connectReturn.scroll', String(Math.round(host.scrollY))); } catch { /* scroll is a nicety */ }
        // Keep the deadline alive if navigation is suppressed or the page is restored.
        if (!localStore.get(pendKey)) return false;
        try { (cfg.navigate || ((url) => host.location.assign(url)))(target); } catch { return false; }
        return true;
      };
      urlCancel = () => {
        if (win) { try { win.close(); } catch { /* the browser decides */ } }
        finish({ ok: false, cancelled: true });
      };
      showApprovalPrompt(type);
      promptOpenOverride = () => {
        let alreadyOpen;
        try { alreadyOpen = !!win && !win.closed; } catch { alreadyOpen = false; }
        if (alreadyOpen) { try { win.focus(); } catch { /* not focusable */ } return; }
        if (!openTab() && !goHere()) finish({ ok: false, error: 'Cannot open Covex Wallet. Allow browser storage and pop-ups, then retry.' });
      };
      openTab();
    });
  }

  function recoverWindow(saved) {
    return new Promise((resolve, reject) => {
      const finish = source => {
        if (resuming?.id !== saved.id) return;
        clearTimeout(timer);
        resuming = null;
        if (source && Date.now() < saved.deadline) {
          walletWindow = source;
          readyPromise = null;
          resolve();
        } else {
          sessionStore.del(REVIEW_KEY);
          reject(new Error('The previous review is unavailable. Check the wallet, then start a new review.'));
        }
      };
      const deadline = Math.min(saved.deadline, Date.now() + 3500);
      const timer = setTimeout(() => finish(null), Math.max(0, deadline - Date.now()));
      resuming = { id: saved.id, finish, deadline };
    });
  }

  function waitForGesture(type) {
    if (!host.document?.body || awaitingGesture) return Promise.reject(new Error(NO_WINDOW_MESSAGE));
    showApprovalPrompt(type);
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + handshakeTimeoutMs;
      const finish = error => {
        clearTimeout(timer);
        awaitingGesture = null;
        hideApprovalPrompt();
        if (error) reject(error);
        else resolve();
      };
      const expire = () => finish(new Error('Open Covex Wallet from a fresh click and retry.'));
      const timer = setTimeout(expire, handshakeTimeoutMs);
      awaitingGesture = { cancel: () => finish(cancelledError(type)), expire, deadline };
      promptOpenOverride = () => {
        if (Date.now() >= deadline) { expire(); return; }
        if (adoptWindow(true)) finish();
        else finish(new Error('Allow pop-ups to review this request in Covex Wallet.'));
      };
    });
  }

  /** The transport providerShape.js consumes. */
  async function transportOnce(type, payload) {
    if (useIframe && SENSITIVE_TYPES.has(type)) {
      throw new Error(EMBEDDED_APPROVAL_BLOCKED_MESSAGE);
    }
    if (prepareCancelledAt && SENSITIVE_TYPES.has(type)) {
      const recent = Date.now() - prepareCancelledAt < 120000;
      prepareCancelledAt = 0;
      if (recent) throw cancelledError(type);
    }
    const route = host.location?.href;
    const account = sessionAddress;
    const requirePair = SENSITIVE_TYPES.has(type) && siteBuild !== null;
    if (requirePair) {
      payload = structuredClone(payload);
      await checkCurrentBuild();
      if (route !== host.location?.href || account !== sessionAddress) {
        throw new Error('The page or wallet changed. Start a new review.');
      }
    }
    if (wantsUrlRequest(type)) return urlRequest(type, payload);
    let expectedResume;
    if (!alive() && SIGNING_TYPES.has(type) && account) {
      const saved = savedReview();
      if (saved && saved.digest === urlPayloadKey(type, [route, walletOrigin, account, provider.network, payload])) {
        expectedResume = saved.id;
        await recoverWindow(saved);
      }
    }
    const opening = type === OPENING_TYPE;
    const silentRead = SILENT_READ_TYPES.has(type);
    const disconnecting = type === DISCONNECT_TYPE;

    // On a phone the prior tab may be suspended. A fixed-network hosted
    // provider should not wait for that tab to approve a silent network read.
    if (type === PAGE_MESSAGES.GET_NETWORK && hostedWalletUsesFullTab(host)) return provider.network;
    if (!alive()) {
      // Timer-driven reads never touch window.open. The site falls back to the public
      // Kaspa balance for display. Signing still summons from a real click.
      if (silentRead) {
        if (type === PAGE_MESSAGES.GET_ACCOUNTS) return sessionAddress ? [sessionAddress] : [];
        if (type === PAGE_MESSAGES.GET_NETWORK) return 'mainnet';
        throw new Error(NO_WINDOW_MESSAGE);
      }
      if (opening || disconnecting) {
        if (!ensureWindow(opening ? 'connect' : undefined)) {
          throw new Error(
            useIframe
              ? 'Covex Wallet could not open in this page. Refresh and try again.'
              : disconnecting
                ? 'Your browser blocked the Covex Wallet window, so the disconnect could not be confirmed. Allow pop-ups for covex.studio, then try again.'
                : 'Your browser blocked the Covex Wallet window. Allow pop-ups for covex.studio, then click Connect again.'
          );
        }
      } else {
        // A signature or send after the SITE reloaded: the handle is gone but the wallet
        // window usually is not. Adopt it from this user gesture. A signing request with
        // no wallet on screen is undecidable, so summoning it is the correct reading.
        const maySummon = type === PAGE_MESSAGES.SIGN_PSKT
          || isSendType(type)
          || type === PAGE_MESSAGES.SIGN_MESSAGE;
        if (!adoptWindow(maySummon)) {
          if (!useIframe && isUrlRequestType(type) && urlRequestsMode !== 'never') return urlRequest(type, payload);
          if (!SIGNING_TYPES.has(type)) throw new Error(NO_WINDOW_MESSAGE);
          await waitForGesture(type);
        }
      }
    }
    if (opening && redirecting) return pendingForRedirect();
    await handshake();
    if (requirePair && (!sameBuild(readyBuild) || typeof readyBuild.shell_hash !== 'string' ||
        !/^[a-f0-9]{12}$/.test(readyBuild.shell_hash))) throw staleBuild();
    if (SENSITIVE_TYPES.has(type) && (route !== host.location?.href || account !== sessionAddress)) {
      throw new Error('The page or wallet changed. Start a new review.');
    }
    // A signing or send request needs eyes on the wallet window, which is usually BEHIND the
    // browser the user is working in. focus() from a holder of the handle is best-effort
    // (browsers may decline without a gesture) and harmless when declined.
    // SIGN_MESSAGE is in this list for the same reason, and its absence was the whole bug the
    // user saw: the approval card WAS created, in a window that stayed behind the browser they
    // were working in. From their side the Studio simply hung with no request anywhere in sight.
    if (type === PAGE_MESSAGES.SIGN_PSKT
      || isSendType(type)
      || type === PAGE_MESSAGES.SIGN_MESSAGE) {
      if (useIframe) showIframeOverlay();
      else {
        try { walletWindow.focus(); } catch { /* not focusable */ }
      }
    }
    const prompt = !useIframe && (opening || SENSITIVE_TYPES.has(type));
    if (prompt) showApprovalPrompt(type);
    let result;
    try {
      result = await send(type, payload, expectedResume);
    } finally {
      if (prompt) hideApprovalPrompt();
    }
    if (disconnecting) {
      if (!result || result.revoked !== true) {
        throw new Error('Covex Wallet did not confirm that Covex was disconnected. The connection remains active here. Try again.');
      }
      // Clear the remembered address and close only after the wallet confirms its durable
      // per-origin record is gone. Other in-flight sends retain the existing UNKNOWN handling.
      setSessionAddress(null);
      if (useIframe) {
        removeIframeOverlay();
      } else {
        if (cancelHandshake) cancelHandshake('The Covex Wallet connection was closed.');
        rejectAllInflight('The Covex Wallet connection was closed.');
        readyPromise = null;
        if (alive()) {
          try { walletWindow.close(); } catch { /* already gone */ }
        }
        walletWindow = null;
      }
      return result;
    }
    if (opening) {
      const list = Array.isArray(result) ? result : [];
      setSessionAddress(list.length > 0 ? list[0] : null);
      if (useIframe && list.length > 0) hideIframeOverlay();
    }
    // on a phone the wallet is a full tab, and after the
    // approval the player was left inside it with no easy way back to the event. Once the
    // wallet has answered a connect, signature or send, close that tab so the browser shows
    // the event tab again, exactly where it was. The unlocked session and the remembered
    // account survive; the next signature reopens the same named wallet tab from its click.
    const answered = opening ? (Array.isArray(result) && result.length > 0)
      : (type === PAGE_MESSAGES.SIGN_PSKT || isSendType(type) || type === PAGE_MESSAGES.SIGN_MESSAGE);
    if (answered && !useIframe && cfg.returnAfterReply !== false && hostedWalletUsesFullTab(host) && inflight.size === 0) {
      returnToSite();
    }
    return result;
  }

  function returnToSite() {
    if (!alive()) return;
    try { walletWindow.close(); } catch { /* the browser may refuse; the wallet then stays open */ }
    walletWindow = null;
    readyPromise = null;
    try { host.focus(); } catch { /* best effort */ }
  }

  let signing = false;
  function transport(type, payload) {
    if (SIGNING_TYPES.has(type)) {
      if (signing) return Promise.reject(new Error('A wallet review is already active. Finish or cancel it first.'));
      signing = true;
      return transportOnce(type, payload).finally(() => { signing = false; });
    }
    if (type !== DISCONNECT_TYPE) return transportOnce(type, payload);
    if (disconnectPromise) return disconnectPromise;
    disconnectPromise = transportOnce(type, payload).finally(() => {
      disconnectPromise = null;
    });
    return disconnectPromise;
  }

  const provider = createCovexProvider(transport);
  // The hosted build says so about itself. isCovex stays true (it IS Covex Wallet), and the
  // extra flag lets a surface that genuinely needs to tell the two apart do so honestly.
  Object.defineProperty(provider, 'isCovexHosted', { value: true, enumerable: true });

  const api = {
    provider,
    /**
     * Show the wallet from an explicit user action. Production opens a named top-level window;
     * mobile browsers ordinarily present the same call as a tab. It needs the user gesture
     * before an await and adopts an existing named wallet after a site reload so an unlocked
     * session is not navigated back to its lock screen.
     *
     * @returns {boolean} false if the wallet could not be shown
     */
    openNow: (opts) => {
      const purpose = opts && opts.purpose;
      if (!alive() && purpose !== 'connect' && sessionAddress && savedReview()) return true;
      let opened = false;
      if (!alive() && sessionAddress && purpose !== 'connect') opened = adoptWindow(true);
      if (!opened) opened = ensureWindow(purpose);
      if (opened && alive()) {
        if (useIframe) {
          try { closeButtonEl?.focus(); } catch { /* a detached close button cannot focus */ }
        } else {
          try { walletWindow.focus(); } catch { /* not focusable; the UI also says where to look */ }
        }
      }
      return opened;
    },
    /** Close a window opened for an abandoned connect. This is local cancellation, not a
     * disconnect: durable permission and the remembered account remain until the wallet sends
     *  a positive revoke acknowledgement through provider.disconnect(). */
    close() {
      if (urlCancel) urlCancel();
      awaitingGesture?.cancel();
      resuming?.finish(null);
      hideApprovalPrompt();
      if (useIframe) {
        removeIframeOverlay();
        return;
      }
      if (cancelHandshake) cancelHandshake('The Covex Wallet connection was closed.');
      rejectAllInflight('The Covex Wallet connection was closed.');
      readyPromise = null;
      if (alive()) {
        try { walletWindow.close(); } catch { /* already gone */ }
      }
      walletWindow = null;
    },
    /** Re-handshake an already-open wallet. A closed wallet stays closed. */
    async reconnect() {
      if (!alive()) return false;
      if (useIframe) {
        showIframeOverlay();
      }
      readyPromise = null;
      await handshake();
      if (useIframe) hideIframeOverlay();
      return true;
    },
    /** Bring the wallet window forward when a request is waiting in it. Best effort: mobile
     *  browsers do not honour focus() across tabs, which is why the UI also says where to look. */
    focus() {
      if (alive()) {
        if (useIframe) showIframeOverlay();
        else {
          try { walletWindow.focus(); } catch { /* not focusable */ }
        }
      }
    },
    isOpen: alive,
    cancelSigning() {
      resuming?.finish(null);
      if (signing && cancelHandshake) cancelHandshake('Signing cancelled.');
      if (!SIGNING_TYPES.has(promptType)) {
        for (const slot of [...inflight.values()]) if (slot.review) settle(slot.id, 'reject', cancelledError(slot.type));
      }
      if (urlCancel || awaitingGesture || SIGNING_TYPES.has(promptType) || promptType === 'PREPARE') cancelFromPrompt();
    },
    /** Site overlay while the page builds a transaction. The wallet window is already open
     *  from the click, but SIGN_PSKT has not been posted yet, so Home looks idle. */
    signalBusy: () => {
      prepareCancelledAt = 0;
      if (!useIframe) showApprovalPrompt('PREPARE');
    },
    clearBusy: () => {
      hideApprovalPrompt();
    },
    /** The remembered address, or null. Lets the site restore the connected DISPLAY after a
     *  reload without opening a window - a page load carries no user gesture, so a window
     *  opened there would be blocked and the user would meet an error they never asked for. */
    rememberedAddress: () => sessionAddress,
  };
  return api;
}
