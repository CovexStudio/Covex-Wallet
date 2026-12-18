// requestMode.js - the wallet page when a SITE sent the person here to answer one request.
//
// The site adds request parameters to the wallet's address (see returnUrl.js). While they are
// present the page is not a wallet to browse, it is one question: the home screen stays out of
// the way, the approve card (and the unlock step in front of it) is the only thing on screen,
// and when the answer is given the page finishes the trip:
//
//   popup     close this window; if the browser refuses, go to the return URL; if there is none,
//             fall back to the ordinary wallet so nobody is left on a dead screen.
//   redirect  this tab was navigated here, so send it back to the return URL with the answer in
//             the fragment (returnUrl.js explains why that is safe).
//
// Opening the wallet directly never carries these parameters, so a person who just wants to use
// their wallet gets the wallet, exactly as before.
//
// Everything here is plain functions over an injected window, so vitest drives it without a
// browser and the page file only wires it in.

import {
  REQUEST_MODES,
  REQUEST_PARAM,
  buildReturnTarget,
  buildUrlReturnTarget,
  readRequestParams,
} from '../../frontend/src/wallet/hosted/returnUrl.js';

export const REQUEST_CLASS = 'request-mode';
export const REDIRECT_DELAY_MS = 200;
export const CLOSE_DELAY_MS = 250;
export const CLOSE_CHECK_MS = 500;
// After a popup connect the site often asks for a payment or signature next (the Pricing pay
// button connects, starts the payment on the server, then sends). The window waits this long
// for that follow-up before it closes, so the follow-up is not cancelled by the close.
export const FOLLOW_UP_WAIT_MS = 3000;
// A popup that no site talks to within this long is not a request after all (the opener went
// away, or someone pasted the address). It turns into the ordinary wallet.
export const IDLE_EXIT_MS = 15_000;
// A popup Covex did talk to, but which still has no card on screen after this long, says so
// instead of "Waiting for Covex" forever, and tells the person what to do.
export const STUCK_HINT_MS = 20_000;

/** Cosmetic, run before the first screen exists: keep the home screen from flashing while the
 *  page decides. connect.js decides for real and calls exitRequestMode if it cannot serve it. */
export function markRequestModeEarly(win) {
  try {
    const params = new URLSearchParams(win.location.search);
    const mode = params.get(REQUEST_PARAM);
    if ((mode === REQUEST_MODES.POPUP || mode === REQUEST_MODES.REDIRECT) && win.document.body) {
      win.document.body.classList.add(REQUEST_CLASS);
    }
  } catch { /* no location in a test host */ }
}

export function exitRequestMode(win) {
  try { win.document.body.classList.remove(REQUEST_CLASS); } catch { /* no body */ }
}

function hostOf(origin) {
  return String(origin || '').replace(/^https?:\/\//, '');
}

/**
 * @param {object} cfg
 * @param {Window} cfg.win
 * @param {string[]} cfg.allowedOrigins  - the origins a return URL may name
 * @param {boolean} [cfg.embedded] - true inside a frame: a frame never answers requests
 * @param {(fn: () => void, ms: number) => unknown} [cfg.schedule]
 */
export function createRequestFlow(cfg) {
  const win = cfg.win;
  const schedule = cfg.schedule || ((fn, ms) => setTimeout(fn, ms));
  const params = cfg.embedded ? null : readRequestParams(win.location.search, cfg.allowedOrigins);
  if (!params) {
    exitRequestMode(win);
    return { active: false, mode: null, params: null, noteActivity() {}, holdOpen() { return false; }, followUpDone() { return false; }, finish() { return false; }, finishUrl() { return false; }, cancelTrip() { return false; } };
  }

  const doc = win.document;
  const titleEl = doc.getElementById('request-splash-title');
  const textEl = doc.getElementById('request-splash-text');
  doc.body.classList.add(REQUEST_CLASS);
  let finished = false;
  let held = false;
  let activity = params.mode === REQUEST_MODES.REDIRECT;

  function setSplash(title, text) {
    if (titleEl) titleEl.textContent = title;
    if (textEl) textEl.textContent = text;
  }

  function exit() {
    exitRequestMode(win);
  }

  function closeTrip(ok) {
    try { win.close(); } catch { /* the browser decides */ }
    schedule(() => {
      if (win.closed || held) return;
      if (params.returnUrl) {
        win.location.replace(params.returnUrl);
        return;
      }
      setSplash(ok ? 'Connected' : 'Not connected', 'You can close this window.');
      exit();
    }, CLOSE_CHECK_MS);
  }

  if (params.mode === REQUEST_MODES.POPUP) {
    schedule(() => {
      if (finished) return;
      if (!activity) { exit(); return; }
      schedule(() => {
        if (finished) return;
        let cardOpen = false;
        try { cardOpen = doc.body.classList.contains('approval-open'); } catch { cardOpen = false; }
        if (!cardOpen) setSplash('Nothing to review yet', 'Covex has not sent a request to this window. Close it and press the button on Covex again.');
      }, STUCK_HINT_MS - IDLE_EXIT_MS);
    }, IDLE_EXIT_MS);
  }

  return {
    active: true,
    mode: params.mode,
    params,
    /** The site spoke to this window (HELLO or a request). Keeps the idle exit away. */
    noteActivity() { activity = true; },
    /** A request other than the connect arrived in this popup. Keep the window until it is
     *  answered, and show the approve card for it. */
    holdOpen() {
      if (params.mode !== REQUEST_MODES.POPUP) return false;
      activity = true;
      held = true;
      // The splash said "Connecting / Waiting for Covex" even when the window was opened for a
      // move or a payment, which read as a hang. Say what is happening until the card opens.
      if (!finished) setSplash('Opening request', 'Covex Wallet is preparing it for your review.');
      return true;
    },
    /** The follow-up request was answered and nothing else is waiting: finish the trip. */
    followUpDone({ pending = 0 } = {}) {
      if (!held || pending > 0) return false;
      held = false;
      if (!finished) return false;
      setSplash('Done', hostOf(params.siteOrigin) ? `Going back to ${hostOf(params.siteOrigin)}.` : 'You can close this window.');
      schedule(() => { if (!held) closeTrip(true); }, CLOSE_DELAY_MS);
      return true;
    },
    /** A signature request that came in this window's own address is answered. The answer goes
     *  to the tab that opened this window, then this window closes. When it cannot, or in a same
     *  tab trip, the tab goes back to the return URL with the answer in the fragment. */
    finishUrl(response) {
      if (finished) return false;
      finished = true;
      held = false;
      const site = hostOf(params.siteOrigin);
      setSplash(response && response.ok ? 'Done' : 'Cancelled', site ? `Going back to ${site}.` : 'You can close this window.');
      let target = null;
      try { target = buildUrlReturnTarget(params.returnUrl, response); } catch { target = null; }
      if (params.mode === REQUEST_MODES.REDIRECT) {
        schedule(() => { if (target) win.location.replace(target); else exit(); }, REDIRECT_DELAY_MS);
        return true;
      }
      let posted = false;
      try {
        const opener = win.opener;
        if (opener && !opener.closed) { opener.postMessage(response, params.siteOrigin); posted = true; }
      } catch { posted = false; }
      // A detached opener cannot receive postMessage. Closing here would discard
      // the only result. Return through the validated site route and nonce instead.
      if (!posted && target) {
        schedule(() => win.location.replace(target), REDIRECT_DELAY_MS);
        return true;
      }
      schedule(() => {
        try { win.close(); } catch { /* the browser decides */ }
        schedule(() => {
          if (win.closed) return;
          if (target) win.location.replace(target);
          else exit();
        }, CLOSE_CHECK_MS);
      }, posted ? 120 : 0);
      return true;
    },
    /** The X on the waiting screen: leave without an answer. */
    cancelTrip() {
      if (params.mode === REQUEST_MODES.REDIRECT) return this.finish({ status: 'no' });
      if (finished) { closeTrip(false); return true; }
      finished = true;
      held = false;
      closeTrip(false);
      return true;
    },
    /** The request is answered. status: 'ok' with the first account, or anything else for a
     *  decline, an error or a timeout. Runs once. */
    finish({ status, address } = {}) {
      if (finished) return false;
      finished = true;
      const ok = status === 'ok';
      const site = hostOf(params.siteOrigin);
      setSplash(ok ? 'Connected' : 'Not connected', site ? `Going back to ${site}.` : 'You can close this window.');
      if (params.mode === REQUEST_MODES.REDIRECT) {
        const target = buildReturnTarget(params.returnUrl, {
          status: ok ? 'ok' : 'no', nonce: params.nonce, address,
        });
        schedule(() => { win.location.replace(target); }, REDIRECT_DELAY_MS);
        return true;
      }
      // The answer is already on its way to the site over postMessage. The short delay lets it
      // leave before this window goes. A site that connects and then asks for a payment or a
      // signature right away sends that request into this same window; closing it then would
      // cancel the request it just made, so a follow-up request keeps the window open.
      schedule(() => { if (!held) closeTrip(ok); }, ok ? FOLLOW_UP_WAIT_MS : CLOSE_DELAY_MS);
      return true;
    },
  };
}
