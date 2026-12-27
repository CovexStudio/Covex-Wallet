// returnUrl.js - how a site hands the hosted wallet a way back, and how the wallet answers.
// Pure: no DOM, no window, no storage. Both halves import it, so the wallet page and the site
// agree on the parameter names and on the one rule that matters here:
//
//   THE WALLET ONLY EVER SENDS A USER BACK TO AN ORIGIN IT ALREADY TRUSTS BY NAME.
//
// A return URL is a parameter in the wallet's own address, so anybody can write one. It is
// therefore checked against the same exact-origin allowlist the wallet uses for its own site
// (the list is passed in, there is no default, an empty list refuses everything), it may not
// carry credentials, backslashes or control characters, and it is rebuilt from the parsed URL
// rather than echoed. Anything else becomes null and the wallet behaves like a plain wallet.
//
// Two ways a connect finishes:
//   popup    the site opened the wallet in a window it holds. The answer travels over postMessage
//            as always; the wallet only uses the return URL if the browser refuses to let it
//            close itself.
//   redirect the site navigated THIS tab to the wallet (phones, installed apps, a blocked popup).
//            There is no opener to talk to, so the wallet sends the tab back to the return URL
//            with the answer in the URL fragment. The fragment never reaches a server, and it is
//            only believed when it carries the one-time nonce the site stored before leaving, so
//            a link somebody else wrote cannot make the site show a wallet that is not there.
//
// The example addresses are described, not quoted: the wallet build refuses a bundle with an
// unexpected URL string literal and cannot tell a quoted URL in a comment from one in code.

import { readSpendJson } from '../../lib/spendJson.js';
import { isAllowedSiteOrigin, normalizeOrigin } from './protocol.js';

export const REQUEST_PARAM = 'covexReq';
export const RETURN_PARAM = 'covexReturn';
export const NONCE_PARAM = 'covexNonce';
export const RESULT_HASH_KEY = 'covexw';
export const REQUEST_MODES = Object.freeze({ POPUP: 'popup', REDIRECT: 'redirect' });

const MAX_URL_LENGTH = 2048;
const NONCE_RE = /^[0-9a-f]{32}$/;
const ADDRESS_RE = /^kaspa:[a-z0-9]{40,100}$/;
// Anything a URL parser would quietly "repair" is refused instead: backslashes (read as slashes
// by browsers), control characters, tabs and newlines (stripped by the parser).
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0020\u007f\\]/;

/** A site URL the wallet may send the user back to, or null. Origin must match the allowlist
 *  exactly, so a host that merely contains or ends with an allowed host never passes. */
export function validateReturnUrl(raw, allowedOrigins) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_CHARS.test(raw)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!isAllowedSiteOrigin(url.origin, allowedOrigins)) return null;
  return url.href;
}

export function isNonce(value) {
  return typeof value === 'string' && NONCE_RE.test(value);
}

export function isWalletAddress(value) {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

/** What the wallet was asked to do, read from its own address. Returns null for an ordinary
 *  visit and for any request the wallet cannot honestly serve. A redirect request needs a valid
 *  return URL AND a nonce; a popup request needs neither (a bad return URL is just dropped). */
export function readRequestParams(search, allowedOrigins) {
  let params;
  try { params = new URLSearchParams(typeof search === 'string' ? search : ''); } catch { return null; }
  const mode = params.get(REQUEST_PARAM);
  if (mode !== REQUEST_MODES.POPUP && mode !== REQUEST_MODES.REDIRECT) return null;
  const returnUrl = validateReturnUrl(params.get(RETURN_PARAM) || '', allowedOrigins);
  const nonceRaw = params.get(NONCE_PARAM);
  const nonce = isNonce(nonceRaw) ? nonceRaw : null;
  if (mode === REQUEST_MODES.REDIRECT && (!returnUrl || !nonce)) return null;
  return {
    mode,
    returnUrl,
    nonce,
    siteOrigin: returnUrl ? normalizeOrigin(new URL(returnUrl).origin) : '',
  };
}

/** The address the SITE opens: the wallet root plus the request parameters. */
export function buildWalletRequestUrl(walletUrl, { mode, returnUrl, nonce } = {}) {
  const url = new URL(walletUrl);
  if (mode !== REQUEST_MODES.POPUP && mode !== REQUEST_MODES.REDIRECT) return url.href;
  url.searchParams.set(REQUEST_PARAM, mode);
  if (returnUrl) url.searchParams.set(RETURN_PARAM, returnUrl);
  if (nonce) url.searchParams.set(NONCE_PARAM, nonce);
  return url.href;
}

/** Where the wallet sends the tab when a redirect connect is over. The original fragment of the
 *  return URL is replaced by the answer; the site restores the page's own fragment itself. */
export function buildReturnTarget(returnUrl, { status, nonce, address } = {}) {
  const url = new URL(returnUrl);
  const ok = status === 'ok' && isWalletAddress(address);
  url.hash = `${RESULT_HASH_KEY}=${ok ? `ok.${nonce}.${address}` : `no.${nonce}`}`;
  return url.href;
}

/** The answer in a fragment, or null. Strict: unknown status, bad nonce or bad address is null. */
export function parseReturnHash(hash) {
  if (typeof hash !== 'string') return null;
  const m = /^#covexw=(ok|no)\.([0-9a-f]{32})(?:\.(kaspa:[a-z0-9]{40,100}))?$/.exec(hash);
  if (!m) return null;
  const [, status, nonce, address] = m;
  if (status === 'ok' && !address) return null;
  if (status === 'no' && address) return null;
  return { status, nonce, address: address || null };
}


export const REQUEST_HASH_KEY = 'covexq';
export const URL_RESULT_KEY = 'covexr';
export const URL_RESPONSE_KIND = 'covex-url-response';
const URL_TYPES = new Set(['covex.page.signPskt', 'covex.page.signMessage']);
const MAX_HASH_CHARS = 1_500_000;

function utf8ToB64url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlToUtf8(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function isUrlRequestType(type) {
  return URL_TYPES.has(type);
}

/** The wallet address for one signature request carried in the URL itself. The fragment never
 *  reaches a server. A request in the URL needs a return URL and a nonce, so the answer can only
 *  go back to an allowed origin that holds the nonce. */
export function buildUrlRequestUrl(walletUrl, { mode, returnUrl, nonce, id, type, payload }) {
  if (!isUrlRequestType(type) || !isNonce(nonce) || !returnUrl) throw new Error('bad url request');
  const url = new URL(buildWalletRequestUrl(walletUrl, { mode, returnUrl, nonce }));
  url.hash = REQUEST_HASH_KEY + '=' + utf8ToB64url(JSON.stringify({ v: 1, id: String(id || ''), type, payload: payload ?? {} }));
  return url.href;
}

/** The request in the wallet's own fragment, or null. */
export function readUrlRequest(hash) {
  if (typeof hash !== 'string' || hash.length > MAX_HASH_CHARS) return null;
  const m = /^#covexq=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) return null;
  let obj;
  try { obj = JSON.parse(b64urlToUtf8(m[1])); } catch { return null; }
  if (!obj || obj.v !== 1 || !isUrlRequestType(obj.type) || typeof obj.payload !== 'object' || obj.payload === null) return null;
  const id = typeof obj.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(obj.id) ? obj.id : '';
  return { id, type: obj.type, payload: obj.payload };
}

/** What the wallet posts to its opener when a URL request is answered. */
export function makeUrlResponse({ nonce, id, ok, result, error }) {
  if (typeof ok !== 'boolean') throw new Error('Invalid wallet response status.');
  const msg = { kind: URL_RESPONSE_KIND, v: 1, nonce, id: String(id || ''), ok };
  if (ok) msg.result = result;
  else {
    msg.error = String(error && error.message ? error.message : error || 'request failed').slice(0, 1000);
    msg.cancelled = !!(error && (error.cancelled || /declin|reject|cancel/i.test(String(error.message || error))));
  }
  return msg;
}

export function isUrlResponse(msg, nonce) {
  if (!msg || typeof msg !== 'object' || msg.kind !== URL_RESPONSE_KIND || msg.v !== 1 ||
      !isNonce(msg.nonce) || (nonce && msg.nonce !== nonce) || typeof msg.ok !== 'boolean' ||
      typeof msg.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(msg.id)) return false;
  const fields = ['kind', 'v', 'nonce', 'id', 'ok', ...(msg.ok ? ['result'] : ['error', 'cancelled'])];
  if (Object.keys(msg).some(key => !fields.includes(key))) return false;
  return msg.ok ? msg.result != null : typeof msg.error === 'string' && msg.error.length <= 1000 &&
    (msg.cancelled === undefined || typeof msg.cancelled === 'boolean');
}

/** The return address that carries a URL request's answer back in the fragment. */
export function buildUrlReturnTarget(returnUrl, response) {
  const url = new URL(returnUrl);
  url.hash = URL_RESULT_KEY + '=' + utf8ToB64url(JSON.stringify(response));
  return url.href;
}

export function parseUrlReturnHash(hash) {
  if (typeof hash !== 'string' || hash.length > MAX_HASH_CHARS) return null;
  const m = /^#covexr=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) return null;
  let obj;
  try { obj = readSpendJson(b64urlToUtf8(m[1]), MAX_HASH_CHARS); } catch { return null; }
  return isUrlResponse(obj) ? obj : null;
}
