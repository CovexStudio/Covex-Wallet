// protocol.js - the wire contract between the Covex SITE (covex.studio) and the HOSTED
// WALLET page (wallet.covex.studio). Pure: no DOM, no window, no timers, so vitest grades
// the whole contract and both sides import the same constants instead of restating them.
//
// WHY THIS EXISTS. The browser extension relays page -> content script -> service worker,
// and chrome reports an unforgeable sender.origin at the privilege boundary. There is no
// extension on a phone, so the hosted wallet reproduces that boundary with the one other
// primitive that carries an unforgeable origin: window.postMessage, whose MessageEvent.origin
// is set by the BROWSER and cannot be written by the sending page. Everything below is built
// so that origin is the only thing either side ever trusts.
//
// THE HANDSHAKE, and why the site speaks first. A window opened with window.open cannot
// receive a message before its listener is attached, so one side must poll. The SITE polls
// (HELLO, on an interval) and the WALLET answers (READY) to the exact origin the browser
// reported on that HELLO. The alternative - the wallet announcing itself with targetOrigin
// '*' - would work too, but this way NO message in the whole protocol is ever broadcast to a
// wildcard target, so a mis-targeted reply cannot leak to a window that is not the one we
// opened.
//
// WHAT IS DELIBERATELY NOT HERE: no key material, no seed, no signature crosses this channel
// in either direction except the finished signature the user explicitly approved. The wallet
// page owns the vault on its OWN origin; the site never sees storage, and a compromised site
// can at most ASK for things the wallet will show the user before doing.

export const HOSTED_MARKER = 'covexHosted';
export const HOSTED_VERSION = 1;

export const HOSTED_KINDS = Object.freeze({
  HELLO: 'hello',       // site -> wallet, polled until answered
  READY: 'ready',       // wallet -> site, once, naming the protocol version it speaks
  REQUEST: 'request',   // site -> wallet, one provider call
  RESPONSE: 'response', // wallet -> site, the settled result of one request
  EVENT: 'event',       // wallet -> site, unsolicited (accountsChanged / networkChanged)
});

// THE SITE ALLOWLIST IS NOT DEFINED HERE, deliberately, and it is worth saying why because the
// obvious place for it is exactly here. Two reasons, one of them a gate:
//
//   1. Only ONE side needs it. The wallet page must decide which sites may drive it; the site
//      side validates the WALLET's origin instead (walletOrigin.js) and has no use for this
//      list at all. A default sitting in the shared module would be dead weight on one side and
//      a silent fallback on the other, which is how an allowlist stops being read.
//   2. frontend/src may not carry the production site host as a string literal (the sweep in
//      lib/__tests__/siteOrigin.test.js), because a preview build that hard-codes production
//      URLs is a real failure this repository has already paid for.
//
// So the list lives with the wallet page that enforces it (wallet/web/connect.js), and every
// function here takes it as an argument. There is no default: a caller that forgets to pass one
// gets an empty allowlist, which refuses everything, which is the correct direction to fail.

/** Lowercase and strip a trailing slash, so the same origin written two ways compares equal
 *  (a mixed-case host with a trailing slash matches its canonical lowercase form). Returns an
 *  empty string for anything that is not a usable origin.
 *
 * The example is described rather than quoted on purpose: the wallet build refuses any bundle
 *  containing an unexpected URL string literal, and its scanner cannot tell a quoted URL in a
 *  comment from one in code. Keep URLs out of quotes in this file. */
export function normalizeOrigin(origin) {
  if (typeof origin !== 'string') return '';
  const s = origin.trim().toLowerCase().replace(/\/+$/, '');
  // 'null' is what a sandboxed/opaque origin reports. It must never match an allowlist entry.
  if (!s || s === 'null') return '';
  return /^https?:\/\/[^/?#]+$/.test(s) ? s : '';
}

/** Exact-match allowlist test. Fails closed on anything unparseable. */
export function isAllowedSiteOrigin(origin, allowlist) {
  const o = normalizeOrigin(origin);
  if (!o) return false;
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  return allowlist.some((a) => normalizeOrigin(a) === o);
}

// ── envelope builders ────────────────────────────────────────────────────────

export function makeHello() {
  return { [HOSTED_MARKER]: HOSTED_VERSION, kind: HOSTED_KINDS.HELLO };
}

export function makeReady() {
  return { [HOSTED_MARKER]: HOSTED_VERSION, kind: HOSTED_KINDS.READY };
}

export function makeHostedRequest(type, payload, id) {
  return { [HOSTED_MARKER]: HOSTED_VERSION, kind: HOSTED_KINDS.REQUEST, id, type, payload: payload ?? {} };
}

export function makeHostedResponse(id, result) {
  return { [HOSTED_MARKER]: HOSTED_VERSION, kind: HOSTED_KINDS.RESPONSE, id, ok: true, result };
}

const TXID_RE = /^[0-9a-f]{64}$/i;

export function makeHostedError(id, error) {
  const response = {
    [HOSTED_MARKER]: HOSTED_VERSION,
    kind: HOSTED_KINDS.RESPONSE,
    id,
    ok: false,
    error: String(error && error.message ? error.message : error || 'request failed').slice(0, 1000),
  };
  // Only retry-safety metadata crosses the origin boundary. Never serialize an Error object,
  // stack, cause, or arbitrary properties that might contain wallet internals.
  if (error?.outcomeUnknown === true) response.outcomeUnknown = true;
  if (error?.signatureOutcomeUnknown === true) response.signatureOutcomeUnknown = true;
  if (typeof error?.txid === 'string' && TXID_RE.test(error.txid)) {
    response.txid = error.txid.toLowerCase();
  }
  if (error?.acceptedReceipt === true && response.txid) response.acceptedReceipt = true;
  return response;
}

/** Rehydrate only the bounded recovery fields accepted by hostedEnvelopeDefect. */
export function errorFromHostedResponse(response) {
  const error = new Error(String(response?.error || 'request failed').slice(0, 1000));
  if (response?.outcomeUnknown === true) error.outcomeUnknown = true;
  if (response?.signatureOutcomeUnknown === true) error.signatureOutcomeUnknown = true;
  if (typeof response?.txid === 'string' && TXID_RE.test(response.txid)) {
    error.txid = response.txid.toLowerCase();
  }
  if (response?.acceptedReceipt === true && error.txid) error.acceptedReceipt = true;
  return error;
}

export function makeHostedEvent(event, payload) {
  return { [HOSTED_MARKER]: HOSTED_VERSION, kind: HOSTED_KINDS.EVENT, event, payload };
}

// ── envelope validation ──────────────────────────────────────────────────────

/**
 * Why is this message not a usable hosted-protocol envelope? Returns a reason string, or
 * null when the envelope is well formed. Callers treat ANY non-null as "ignore silently":
 * a page shares its window with unrelated postMessage traffic (analytics, embeds, devtools),
 * so a foreign message is normal and must never surface as an error to the user.
 *
 * @param {unknown} msg
 * @param {{ kind?: string }} [expect] - require this kind when given
 */
export function hostedEnvelopeDefect(msg, expect = {}) {
  if (!msg || typeof msg !== 'object') return 'not an object';
  if (msg[HOSTED_MARKER] !== HOSTED_VERSION) return 'not a covex hosted envelope of this version';
  const kinds = Object.values(HOSTED_KINDS);
  if (!kinds.includes(msg.kind)) return `unknown kind ${String(msg.kind)}`;
  if (expect.kind && msg.kind !== expect.kind) return `expected kind ${expect.kind}, got ${msg.kind}`;

  if (msg.kind === HOSTED_KINDS.REQUEST) {
    if (typeof msg.id !== 'string' || !msg.id) return 'request has no id';
    if (typeof msg.type !== 'string' || !msg.type) return 'request has no type';
    if (msg.payload !== undefined && (msg.payload === null || typeof msg.payload !== 'object')) {
      return 'request payload must be an object when present';
    }
  }
  if (msg.kind === HOSTED_KINDS.RESPONSE) {
    if (typeof msg.id !== 'string' || !msg.id) return 'response has no id';
    if (typeof msg.ok !== 'boolean') return 'response has no ok flag';
    // Responses have two disjoint v1 shapes. Ignore a contradictory envelope,
    // including an apparent success with an error or a second network/account.
    const fields = msg.ok
      ? [HOSTED_MARKER, 'kind', 'id', 'ok', 'result']
      : [HOSTED_MARKER, 'kind', 'id', 'ok', 'error', 'outcomeUnknown', 'signatureOutcomeUnknown', 'acceptedReceipt', 'txid'];
    if (Object.keys(msg).some(key => !fields.includes(key))) return 'response contains conflicting metadata';
    if (!msg.ok && (typeof msg.error !== 'string' || msg.error.length > 1000)) {
      return 'failed response has no bounded error string';
    }
    if (msg.outcomeUnknown !== undefined && msg.outcomeUnknown !== true) {
      return 'response has an invalid outcomeUnknown flag';
    }
    if (msg.signatureOutcomeUnknown !== undefined && msg.signatureOutcomeUnknown !== true) {
      return 'response has an invalid signatureOutcomeUnknown flag';
    }
    if (msg.acceptedReceipt !== undefined && msg.acceptedReceipt !== true) {
      return 'response has an invalid acceptedReceipt flag';
    }
    if (msg.signatureOutcomeUnknown === true && msg.outcomeUnknown !== true) {
      return 'signature UNKNOWN must also be an UNKNOWN outcome';
    }
    if (msg.acceptedReceipt === true && msg.outcomeUnknown === true) {
      return 'an accepted receipt cannot also be an UNKNOWN outcome';
    }
    if (msg.txid !== undefined && (typeof msg.txid !== 'string' || !TXID_RE.test(msg.txid))) {
      return 'response has an invalid transaction id';
    }
    if (msg.acceptedReceipt === true && msg.txid === undefined) {
      return 'an accepted receipt needs a transaction id';
    }
  }
  if (msg.kind === HOSTED_KINDS.EVENT) {
    if (typeof msg.event !== 'string' || !msg.event) return 'event has no name';
  }
  return null;
}

/** Unguessable request id. A same-origin script on the SITE can observe this channel (that is
 *  inherent to postMessage), so ids are random to stop a passive observer blind-racing a forged
 * reply to a specific id. It is defence in depth, not the trust boundary: the wallet still
 *  approves every state-changing call with the user present. */
export function randomRequestId(crypto = globalThis.crypto) {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return 'covexh-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
