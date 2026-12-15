// walletReturn.js - the SITE half of a same-tab wallet connect (phones, installed apps, and a
// browser that blocked the wallet window).
//
// Leaving: the click that starts the connect calls beginWalletRedirect(), which writes a
// one-time nonce and the exact page the person is on into sessionStorage, then the page goes to
// the wallet with the nonce and that page's address as its return URL.
//
// Coming back: the wallet sends the tab to the return URL with the answer in the fragment.
// consumeWalletReturn() runs once at boot, BEFORE the app renders. It believes the fragment only
// when its nonce is the one this tab stored a moment ago, so a link somebody else wrote cannot
// make the site show a connected wallet. It then writes the same three remembered values a
// popup connect writes (the wallet choice, its clock and the public address), which is exactly
// what the existing restore on page load reads, and puts the address bar back to the page the
// person was on, fragment included. Nothing secret is involved: the fragment carries a public
// address and a nonce, and every spend still needs the wallet's own approval.

import { parseReturnHash } from '../wallet/hosted/returnUrl.js';

export const WALLET_RETURN_KEY = 'covex.walletReturn.v1';
export const WALLET_RETURN_MAX_AGE_MS = 10 * 60 * 1000;
// The values the wallet restore in components/WalletContext.jsx reads. A test pins every one of
// them against that file, so renaming one there cannot silently break the way back.
export const HOSTED_WALLET_ID = 'CovexWeb';
export const CONNECTED_WALLET_KEY = 'covex_connected_wallet';
export const CONNECTED_WALLET_AT_KEY = 'covex_connected_wallet_at';
export const HOSTED_ADDRESS_KEY = 'covex_hosted_wallet_address';

function randomNonce(win) {
  const bytes = new Uint8Array(16);
  (win.crypto || globalThis.crypto).getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function pagePath(win) {
  const l = win.location;
  return `${l.pathname}${l.search}${l.hash}`;
}

/** Record where this tab is going from. Returns what the wallet needs, or null when the tab
 * cannot keep a record (then the caller must not leave: nobody could be sent back). */
export function beginWalletRedirect(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return null;
  try {
    const nonce = randomNonce(win);
    win.sessionStorage.setItem(WALLET_RETURN_KEY, JSON.stringify({
      nonce, path: pagePath(win), t: Date.now(),
    }));
    return { nonce, returnUrl: win.location.href };
  } catch { return null; }
}

/** Forget a record, for a person who navigated back instead of finishing. */
export function cancelWalletRedirect(win = typeof window !== 'undefined' ? window : null) {
  try { win.sessionStorage.removeItem(WALLET_RETURN_KEY); } catch { /* nothing to remove */ }
}

function readRecord(win, now) {
  try {
    const rec = JSON.parse(win.sessionStorage.getItem(WALLET_RETURN_KEY) || 'null');
    if (!rec || typeof rec !== 'object') return null;
    if (typeof rec.nonce !== 'string' || typeof rec.path !== 'string') return null;
    if (!rec.path.startsWith('/') || rec.path.startsWith('//')) return null;
    const age = now - Number(rec.t);
    if (!(age >= 0 && age <= WALLET_RETURN_MAX_AGE_MS)) return null;
    return rec;
  } catch { return null; }
}

/** Run once at boot. Returns { status, address } when it consumed a wallet answer, else null.
 *  A fragment that is not a wallet answer is left alone; one that is but does not match is
 *  removed from the address bar and ignored. */
export function consumeWalletReturn(win = typeof window !== 'undefined' ? window : null, now = Date.now()) {
  if (!win || !win.location) return null;
  const answer = parseReturnHash(win.location.hash);
  if (!answer) return null;
  const rec = readRecord(win, now);
  const here = `${win.location.pathname}${win.location.search}`;
  const matches = !!rec && rec.nonce === answer.nonce;
  try { win.sessionStorage.removeItem(WALLET_RETURN_KEY); } catch { /* nothing to remove */ }
  try {
    win.history.replaceState(win.history.state, '', matches ? rec.path : here);
  } catch { /* the address bar keeps the fragment, which is harmless */ }
  if (!matches) return null;
  if (answer.status === 'ok') {
    try {
      win.localStorage.setItem(HOSTED_ADDRESS_KEY, answer.address);
      win.localStorage.setItem(CONNECTED_WALLET_KEY, HOSTED_WALLET_ID);
      win.localStorage.setItem(CONNECTED_WALLET_AT_KEY, String(now));
    } catch { /* private mode: the page just shows not connected */ }
  }
  return { status: answer.status, address: answer.address };
}
