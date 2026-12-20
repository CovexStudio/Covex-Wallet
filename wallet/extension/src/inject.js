// inject.js - the MAIN-world entry: window.covex. Three responsibilities only: build the
// provider from the tested factory, bridge its transport over postMessage to the relay,
// and re-emit worker events. Everything else is providerShape.js, which vitest grades.
//
// THREAT MODEL OF THIS BRIDGE, stated plainly. inject.js (MAIN world) and content.js
// (ISOLATED world) can only talk over window.postMessage, which is observable by the
// page. So a script running ON THE DAPP'S OWN ORIGIN can see these messages and could
// post a forged RELAY_TO_PAGE response or a forged event. That is NOT a privilege
// escalation: such a script already IS the dapp, and a forged provider reply only lies
// to the dapp about ITS OWN state. It cannot mint a connection (the worker stores one
// only after the popup approves), cannot extract the address (silent getAccounts returns
// [] until a real connection exists), and cannot move a single sompi (every send/sign is
// built and approved in the worker+popup, never here). The real trust boundary is the
// worker, not this channel. Two cheap hardenings are still applied: request ids are
// unguessable (a passive same-origin script cannot blind-race a reply to a specific id),
// and every request times out (a worker that dies mid-request never hangs the dapp).

import { createCovexProvider } from '../../../frontend/src/wallet/ext/providerShape.js';
import {
  PAGE_MESSAGES,
  PROTOCOL_VERSION,
  isReviewRequest,
  errorFromResponse,
  interruptedRequestError,
  makeRequest,
} from '../../../frontend/src/wallet/ext/messages.js';
import { APPROVAL_CANCELLED_ERROR, APPROVAL_REQUEST_TIMEOUT_MS, APPROVAL_CONNECT_REQUEST_TIMEOUT_MS } from '../../../frontend/src/wallet/ext/approvalContract.js';

const RELAY_TO_EXT = 'covex-relay:page->ext';
const RELAY_TO_PAGE = 'covex-relay:ext->page';
const RELAY_EVENT = 'covex-relay:event';
const inflight = new Map();

function randomId() {
  const b = new Uint8Array(16);
  (self.crypto || window.crypto).getRandomValues(b);
  return 'covex-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const origin = window.location.origin;

function take(id) {
  const slot = inflight.get(id);
  if (slot) {
    inflight.delete(id);
    clearTimeout(slot.timer);
  }
  return slot;
}

function interrupt(id, message) {
  const slot = take(id);
  if (!slot) return;
  if (isReviewRequest(slot.type)) {
    try {
      window.postMessage({
        channel: RELAY_TO_EXT,
        msg: makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, { requestId: id }, randomId()),
      }, origin);
    } catch { /* the worker also enforces its own deadline */ }
  }
  slot.reject(interruptedRequestError(slot.type, message));
}

const timeoutMessage = 'Covex Wallet did not respond. Open the extension and try again.';

// Timers pause in suspended documents. Check wall time and the exact local
// route on return and before consuming a reply. Neither travels to the worker.
function current(id) {
  const slot = inflight.get(id);
  if (!slot) return false;
  if (Date.now() >= slot.deadline) interrupt(id, timeoutMessage);
  else if (slot.route && slot.route !== window.location.href) interrupt(id, APPROVAL_CANCELLED_ERROR);
  else return true;
  return false;
}

function resume() {
  for (const id of inflight.keys()) current(id);
}

window.addEventListener('message', (ev) => {
  if (ev.source !== window || ev.origin !== origin || !ev.data) return;
  if (ev.data.channel === RELAY_TO_PAGE) {
    const res = ev.data.response;
    if (!res || !current(res.id)) return;
    if (res.covex !== PROTOCOL_VERSION || typeof res.ok !== 'boolean') {
      interrupt(res.id, 'Invalid Covex Wallet reply. Reconnect and review the request again.');
      return;
    }
    const slot = take(res.id);
    if (res.ok) slot.resolve(res.result);
    else slot.reject(errorFromResponse(res));
  } else if (ev.data.channel === RELAY_EVENT) {
    provider._emit(ev.data.event, ev.data.payload);
  }
});

function transport(type, payload) {
  const id = randomId();
  const review = isReviewRequest(type);
  const timeout = type === PAGE_MESSAGES.REQUEST_ACCOUNTS ? APPROVAL_CONNECT_REQUEST_TIMEOUT_MS : APPROVAL_REQUEST_TIMEOUT_MS;
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => interrupt(id, timeoutMessage), timeout);
    inflight.set(id, {
      resolve, reject, timer, type, deadline: Date.now() + timeout,
      route: review ? window.location.href : null,
    });
    try {
      window.postMessage({ channel: RELAY_TO_EXT, msg: makeRequest(type, payload, id) }, origin);
    } catch (error) {
      take(id);
      reject(error);
    }
  });
  // An old dApp can keep awaiting this plain promise. A newer dApp can
  // withdraw exactly this review without sending an AbortSignal on the wire.
  if (review) Object.defineProperty(reply, 'cancelCovexReview', {
    value: () => interrupt(id, APPROVAL_CANCELLED_ERROR),
  });
  return reply;
}

for (const event of ['focus', 'pageshow', 'hashchange', 'popstate']) window.addEventListener(event, resume);
window.document.addEventListener('visibilitychange', resume);
window.navigation?.addEventListener('currententrychange', resume);
window.addEventListener('pagehide', () => {
  for (const id of inflight.keys()) interrupt(id, APPROVAL_CANCELLED_ERROR);
});

const provider = createCovexProvider(transport);

// The one global the site's roster detects. Frozen so a page cannot swap methods out
// from under a dapp that already grabbed the reference.
Object.freeze(provider);
window.covex = provider;
