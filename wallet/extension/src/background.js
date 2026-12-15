/* global chrome */
// background.js - the MV3 background entry (Chrome worker / Firefox event page).
// THIN BY DESIGN: every decision lives in
// the tested modules (workerRouter, sessionKeyring); this file only adapts chrome.*.
//
// The background context holds the unlocked seed in memory. If the browser unloads it,
// that death is a lock and the popup's unlock screen is the recovery.

import { createSessionKeyring } from '../../../frontend/src/wallet/ext/sessionKeyring.js';
import { createWorkerRouter } from '../../../frontend/src/wallet/ext/workerRouter.js';
import { APPROVAL_STORE_KEY } from '../../../frontend/src/wallet/ext/approvalContract.js';
import { PAGE_MESSAGES, POPUP_MESSAGES } from '../../../frontend/src/wallet/ext/messages.js';
import { fetchAddressBalanceSompi } from '../../../frontend/src/wallet/core/index.js';

const storage = {
  get: (key) => chrome.storage.local.get(key).then((r) => r[key]),
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
  remove: (key) => chrome.storage.local.remove(key),
};

const keyring = createSessionKeyring(storage);

// The approval envelope also carries the exact signed body and deterministic txid for an
// in-flight send. It must survive both MV3 worker teardown and a full mobile browser restart,
// so it lives in local storage with trusted-context access. The record contains no private key
// and expires automatically. A missing local area fails approval creation closed.
const trustedApprovalStoreReady = Promise.resolve().then(() => (
  chrome.storage.local?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
));
const approvalStore = {
  async load() {
    if (!chrome.storage.local) throw new Error('storage.local is unavailable');
    await trustedApprovalStoreReady;
    return (await chrome.storage.local.get(APPROVAL_STORE_KEY))[APPROVAL_STORE_KEY];
  },
  async save(value) {
    if (!chrome.storage.local) throw new Error('storage.local is unavailable');
    await trustedApprovalStoreReady;
    await chrome.storage.local.set({ [APPROVAL_STORE_KEY]: value });
  },
};

async function openApprovalUi() {
  // Firefox Android displays extension popups as tabs. A page-initiated request may
  // lack the browser gesture needed for action.openPopup, so open our bundled page in
  // a tab if that API fails there. Keep the badge as the desktop fallback.
  await chrome.action.setBadgeText({ text: '!' });
  try {
    if (chrome.action.openPopup) {
      await chrome.action.openPopup();
      return;
    }
  } catch { /* Browser rejected opening the popup from this request. */ }
  try {
    if ((await chrome.runtime.getPlatformInfo()).os === 'android') {
      await chrome.tabs.create({ url: '/popup.html' });
    }
  } catch { /* Badge remains available if this browser cannot create the tab. */ }
}

const router = createWorkerRouter({
  keyring,
  runtimeId: chrome.runtime.id,
  extensionUrl: chrome.runtime.getURL('/'),
  fetchBalanceSompi: (address) => fetchAddressBalanceSompi(address, 'mainnet'),
  openApprovalUi,
  approvalStore,
  onPersistenceError: () => {
    try { Promise.resolve(chrome.action.setBadgeText({ text: '!' })).catch(() => {}); } catch { /* no badge API */ }
  },
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  router.route(msg, sender).then(async (res) => {
    // Approvals may have drained; keep the badge honest.
    chrome.action.setBadgeText({ text: router.pendingList().length > 0 ? '!' : '' });
    if (msg?.type === PAGE_MESSAGES.DISCONNECT && res?.ok && res.result?.revoked === true) {
      // The durable router acknowledgement is authoritative. Refreshing sibling tabs is a
      // best-effort display update and must not turn an already-complete revoke into a timeout.
      try { await broadcastAccountsRefresh(); } catch { /* tabs API unavailable */ }
    }
    const explicitLockState = res?.ok && msg?.type === POPUP_MESSAGES.LOCK
      ? true
      : res?.ok && msg?.type === POPUP_MESSAGES.UNLOCK ? false : null;
    if (explicitLockState !== null) {
      // Update the alarm's comparison marker now and notify every sibling immediately. Each
      // content script still performs its own origin-gated GET_ACCOUNTS query.
      try {
        await chrome.storage.session?.set?.({ 'covex.lastLocked': explicitLockState });
      } catch { /* session marker is only a polling optimization */ }
      try { await broadcastAccountsRefresh(); } catch { /* tabs API unavailable */ }
    }
    sendResponse(res);
  });
  return true; // async response
});

/** Ask every content script to refresh its own accounts. Never put an address in this broadcast:
 *  tabs.sendMessage reaches unconnected sites too. Each recipient must query GET_ACCOUNTS from
 *  its own browser-stamped sender origin so the worker's connection gate decides the payload. */
async function broadcastAccountsRefresh() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id !== undefined) {
      chrome.tabs.sendMessage(tab.id, { covexAccountsRefresh: true }).catch(() => {});
    }
  }
}

// LOCK-STATE WATCH, on chrome.alarms - NOT setInterval. An MV3 worker is torn down when
// idle and setInterval dies with it, so the old poll silently stopped firing and pages
// were never told the wallet locked (hostile-critic finding). chrome.alarms is the
// sanctioned periodic timer: it WAKES the worker to run this listener. The last-seen
// lock state is persisted, because the worker holding it in a variable does not survive
// its own teardown - and a torn-down worker is itself locked, which the next wake
// reconciles and announces.
chrome.alarms.create('covex-lock-watch', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'covex-lock-watch') return;
  const state = await keyring.getState(); // getState runs the auto-lock check itself
  const prev = (await chrome.storage.session?.get?.('covex.lastLocked'))?.['covex.lastLocked'];
  if (prev !== undefined && prev !== state.locked) {
    await broadcastAccountsRefresh();
  }
  await chrome.storage.session?.set?.({ 'covex.lastLocked': state.locked });
  await router.ready();
  try { await chrome.action.setBadgeText({ text: router.pendingList().length > 0 ? '!' : '' }); } catch { /* no badge API */ }
});
