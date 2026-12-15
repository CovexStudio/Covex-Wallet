/* global chrome */
// content.js - the ISOLATED-world relay. No logic: it moves validated envelopes between
// the page (window.postMessage) and the worker (chrome.runtime.sendMessage), and fans
// worker events out to the page. The privilege decisions all happen in the worker,
// which sees THIS script's unforgeable sender.origin - never anything the page claims.

import {
  PAGE_MESSAGES,
  PROVIDER_EVENTS,
  interruptedRequestError,
  makeError,
  makeRequest,
} from '../../../frontend/src/wallet/ext/messages.js';

const RELAY_TO_EXT = 'covex-relay:page->ext';
const RELAY_TO_PAGE = 'covex-relay:ext->page';
const RELAY_EVENT = 'covex-relay:event';

window.addEventListener('message', (ev) => {
  // Same-window messages only; the shape is our relay marker + the envelope.
  if (ev.source !== window || !ev.data || ev.data.channel !== RELAY_TO_EXT) return;
  const msg = ev.data.msg;
  chrome.runtime.sendMessage(msg).then(
    (response) => window.postMessage({ channel: RELAY_TO_PAGE, response }, '*'),
    (e) => window.postMessage({
      channel: RELAY_TO_PAGE,
      response: makeError(
        msg?.id,
        interruptedRequestError(msg?.type, String(e?.message || e || 'request failed')),
      ),
    }, '*'),
  );
});

function refreshRequestId() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `covex-accounts-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg?.covexAccountsRefresh) return;
  const id = refreshRequestId();
  // The worker sees this content script's real origin. A broadcast payload would bypass that
  // check and disclose the unlocked account to every open tab, including never-approved sites.
  chrome.runtime.sendMessage(makeRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, id)).then(
    (response) => {
      const accounts = response?.ok && response.id === id && Array.isArray(response.result)
        ? response.result
        : [];
      window.postMessage({
        channel: RELAY_EVENT,
        event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
        payload: accounts,
      }, '*');
    },
    () => window.postMessage({
      channel: RELAY_EVENT,
      event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
      payload: [],
    }, '*'),
  );
});
