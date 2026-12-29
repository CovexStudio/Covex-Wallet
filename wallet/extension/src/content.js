/* global chrome */
// content.js - the ISOLATED-world relay. No logic: it moves validated envelopes between
// the page (window.postMessage) and the worker (chrome.runtime.sendMessage), and fans
// worker events out to the page. The privilege decisions all happen in the worker,
// which sees THIS script's unforgeable sender.origin - never anything the page claims.

import {
  PAGE_MESSAGES,
  PROVIDER_EVENTS,
  interruptedRequestError,
  isReviewRequest,
  validWorkerResponse,
  makeError,
  makeRequest,
} from '../../../frontend/src/wallet/ext/messages.js';

const RELAY_TO_EXT = 'covex-relay:page->ext';
const RELAY_TO_PAGE = 'covex-relay:ext->page';
const RELAY_EVENT = 'covex-relay:event';

const origin = window.location?.origin;
const reviews = new Set();
let leaving = false;

// A postMessage from MAIN during pagehide can die with that document.
// Use this isolated world's live worker channel before the page disappears.
window.addEventListener('pagehide', () => {
  leaving = true;
  for (const requestId of reviews) {
    try {
      const cancel = makeRequest(PAGE_MESSAGES.CANCEL_REQUEST, { requestId }, refreshRequestId());
      chrome.runtime.sendMessage(cancel).catch(() => {});
    } catch { /* extension reloaded or unavailable */ }
  }
  reviews.clear();
});
window.addEventListener('pageshow', () => { leaving = false; });

window.addEventListener('message', async (ev) => {
  if (leaving || ev.source !== window || ev.origin !== origin || ev.data?.channel !== RELAY_TO_EXT) return;
  const msg = ev.data.msg;
  const review = isReviewRequest(msg?.type);
  if (review) {
    if (reviews.has(msg.id)) return;
    reviews.add(msg.id);
  }
  let response;
  try {
    response = await chrome.runtime.sendMessage(msg);
    if (!validWorkerResponse(response, msg?.type) || response.id !== msg?.id) throw new Error('Covex Wallet lost the response channel.');
  } catch (error) {
    response = makeError(msg?.id, interruptedRequestError(msg?.type, error?.message || 'Request failed.'));
  } finally {
    if (review) reviews.delete(msg.id);
  }
  if (!leaving) window.postMessage({ channel: RELAY_TO_PAGE, response }, origin);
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
      const accounts = validWorkerResponse(response, PAGE_MESSAGES.GET_ACCOUNTS) &&
          response.ok && response.id === id && Array.isArray(response.result)
        ? response.result
        : [];
      window.postMessage({
        channel: RELAY_EVENT,
        event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
        payload: accounts,
      }, origin);
    },
    () => window.postMessage({
      channel: RELAY_EVENT,
      event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
      payload: [],
    }, origin),
  );
});
