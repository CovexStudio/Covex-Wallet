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
  errorFromResponse,
  interruptedRequestError,
  makeRequest,
} from '../../../frontend/src/wallet/ext/messages.js';
import { APPROVAL_CANCELLED_ERROR, APPROVAL_REQUEST_TIMEOUT_MS, APPROVAL_CONNECT_REQUEST_TIMEOUT_MS } from '../../../frontend/src/wallet/ext/approvalContract.js';

const RELAY_TO_EXT = 'covex-relay:page->ext';
const RELAY_TO_PAGE = 'covex-relay:ext->page';
const RELAY_EVENT = 'covex-relay:event';
const inflight = new Map(); // id -> {resolve, reject, timer, type}

function randomId() {
  const b = new Uint8Array(16);
  (self.crypto || window.crypto).getRandomValues(b);
  return 'covex-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

window.addEventListener('message', (ev) => {
  if (ev.source !== window || !ev.data) return;
  if (ev.data.channel === RELAY_TO_PAGE) {
    const res = ev.data.response;
    const slot = res && inflight.get(res.id);
    if (!slot) return;
    clearTimeout(slot.timer);
    inflight.delete(res.id);
    if (res.ok) slot.resolve(res.result);
    else slot.reject(errorFromResponse(res));
  } else if (ev.data.channel === RELAY_EVENT) {
    provider._emit(ev.data.event, ev.data.payload);
  }
});

function transport(type, payload) {
  return new Promise((resolve, reject) => {
    const id = randomId();
    const timer = setTimeout(() => {
      inflight.delete(id);
      // Explicitly remove the worker-side approval too. Without this, a late popup
      // could approve after the dapp had already reported failure to the user.
      window.postMessage({
        channel: RELAY_TO_EXT,
        msg: makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, { requestId: id }, randomId()),
      }, '*');
      reject(interruptedRequestError(
        type,
        'Covex Wallet did not respond. Open the extension and try again.',
      ));
    }, type === PAGE_MESSAGES.REQUEST_ACCOUNTS ? APPROVAL_CONNECT_REQUEST_TIMEOUT_MS : APPROVAL_REQUEST_TIMEOUT_MS);
    inflight.set(id, { resolve, reject, timer, type });
    window.postMessage({ channel: RELAY_TO_EXT, msg: makeRequest(type, payload, id) }, '*');
  });
}

// A navigation destroys the response channel. Tell the worker while this page still
// exists so its popup cannot later approve an orphaned request.
window.addEventListener('pagehide', () => {
  for (const [requestId, slot] of inflight) {
    clearTimeout(slot.timer);
    window.postMessage({
      channel: RELAY_TO_EXT,
      msg: makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, { requestId }, randomId()),
    }, '*');
    slot.reject(interruptedRequestError(slot.type, APPROVAL_CANCELLED_ERROR));
  }
  inflight.clear();
});

const provider = createCovexProvider(transport);

// The one global the site's roster detects. Frozen so a page cannot swap methods out
// from under a dapp that already grabbed the reference.
Object.freeze(provider);
window.covex = provider;
