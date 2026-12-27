// app.js - the standalone Covex Wallet web app (wallet.covex.studio), an installable PWA.
//
// It reuses the SAME tested wallet core and session state machine as the browser extension:
// createSessionKeyring is storage-agnostic, so here it runs directly in the page over a
// localStorage adapter, and the send/redeem logic is the exact core that the engine oracles
// grade. There is no extension message-passing here, so the wallet's own UI calls the keyring
// directly - one trusted context, this page.
//
// It is ALSO the connectable wallet for covex.studio and for other https sites you approve.
// When another window opens this page, the dapp surface in connect.js turns on and answers
// provider calls over postMessage, with every spend and signature approved on this page by the
// user. That is what lets Covex be used with no browser extension at all. That is the
// cross-browser phone path, including ordinary Chrome and Safari mobile tabs;
// extension-capable browsers can still use the packaged extension.
//
// SECURITY: the wallet lives on its OWN origin (a subdomain), so the browser walls its
// encrypted vault off from every other site. The argon2id+AES-GCM vault stays in this origin's
// localStorage. While signed in, persistUnlock keeps a wrapped copy of the live secret so a
// refresh stays in the wallet until the user confirms Log out. Keys never leave the device.

import { setExplorerLink } from '../../frontend/src/wallet/core/explorer.js';
import { APPROVAL_DECISION_TIMEOUT_MS } from '../../frontend/src/wallet/ext/approvalContract.js';
import { createSessionKeyring, VAULT_STORE_KEY, UNLOCK_SESSION_KEY } from '../../frontend/src/wallet/ext/sessionKeyring.js';
import { createVaultRoster, MAX_WALLETS, ROSTER_STORE_KEY } from '../../frontend/src/wallet/ext/vaultRoster.js';
import { startConnectSurface, walletBuild, verifyWalletBuild } from './connect.js';
import { createAccountActions } from './walletAccountsUi.js';
import { mountAppearance } from './walletAppearance.js';
import { mountWalletExtras } from './walletExtras.js';
import { mountWalletFold } from './walletFold.js';
import { markRequestModeEarly } from './requestMode.js';
import {
  fetchAddressBalanceSompi,
  readSpendUtxos,
  assertRecentSpend,
  generateWalletMnemonic,
} from '../../frontend/src/wallet/core/index.js';
import { isValidMnemonic } from '../../frontend/src/wallet/core/derivation.js';
import { feeBasis, sendFeeSompi } from '../../frontend/src/wallet/core/feeMass.js';
import {
  assertSendPreviewUnchanged,
  hostedInputKey,
  HOSTED_SEND_JOURNAL_KEY,
} from '../../frontend/src/wallet/hosted/sendJournal.js';
import { renderReceiveQr } from './qr.js';
import { wordlist as BIP39_ENGLISH } from '../../frontend/node_modules/@scure/bip39/wordlists/english.js';
import { passphraseHint, matchHint, challengeResults } from './phraseGrid.js';
import { mountPhraseGrid, renderRevealGrid, renderConfirmGrid, markConfirmGrid } from './phraseGridUi.js';
import { outputScriptForAddress } from '../../frontend/src/lib/redeemer/spendSighash.js';
import { publicApiBaseFor } from '../../frontend/src/lib/kaspaPublicApi.js';
import {
  ADDRESS_BOOK_KEY,
  addContact,
  connectedSites,
  contactName,
  formatKas,
  historyRows,
  parseActivity,
  acceptanceStatus,
  historyTitle,
  middleTruncate,
  parseAddressBook,
  removeContact,
  shortTime,
  siteLabel,
} from './walletView.js';
import { describeLockingScript } from './scriptReadout.js';
import {
  assertPassphraseConfirmation,
  maximumSpendableSompi,
  boundedWalletAction,
  recoveryChallengeIndexes,
  recoveryChallengeMatches,
  sompiInputValue,
} from './uiLogic.js';

// NO FLAT FEE. A node prices a transaction by its compute mass, and the flat 10000 sompi this
// used to send was roughly 25x under what mainnet demands - every send and every claim would
// have died at broadcast with an error blaming the signature (see feeMass.js for the incident).
// Each fee below is computed from the shape of the transaction actually being built.

// localStorage as the injected storage the session keyring expects. JSON in/out; undefined
// (not null) for a missing key, matching the extension's chrome.storage adapter.
const storage = {
  get: async (k) => { const v = localStorage.getItem(k); return v == null ? undefined : JSON.parse(v); },
  set: async (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  remove: async (k) => localStorage.removeItem(k),
};
const kr = createSessionKeyring(storage, { persistUnlock: true });
const roster = createVaultRoster(storage);

const app = document.getElementById('app');
const errorEl = document.getElementById('error');
const $ = (id) => document.getElementById(id);
let dapp = null;
let accountActions = null;
const showError = (e) => {
  errorEl.textContent = String(e?.message || e);
  errorEl.hidden = false;
  requestAnimationFrame(() => {
    errorEl.scrollIntoView({ block: 'center', behavior: 'auto' });
    errorEl.focus({ preventScroll: true });
  });
};
const clearError = () => {
  errorEl.hidden = true;
  errorEl.textContent = '';
};

// A visible error describes the previous attempt. Clear it as soon as the user starts the next
// button or form attempt so stale failure copy cannot appear to describe the new operation.
document.addEventListener('click', (event) => {
  if (event.target.closest('button, a')) clearError();
}, true);
document.addEventListener('submit', clearError, true);

// The public Covex product is dark-only. Keep the wallet on that same visual system even when a
// browser or stale local preference asks for a light colour scheme.
document.documentElement.dataset.theme = 'dark';
document.documentElement.dataset.themePreference = 'dark';
document.documentElement.style.colorScheme = 'dark';
document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#05050a');
try { localStorage.setItem('covex.wallet.theme.v1', 'dark'); } catch { /* private mode */ }

document.querySelectorAll('[data-toggle-password]').forEach((button) => {
  button.onclick = () => {
    const input = $(button.dataset.togglePassword);
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? 'Hide' : 'Show';
    button.setAttribute('aria-pressed', String(show));
    input.focus({ preventScroll: true });
  };
});

document.querySelectorAll('input[type="password"]').forEach((input) => {
  const hint = document.createElement('small');
  hint.className = 'caps-lock-hint';
  hint.textContent = 'Caps Lock is on';
  hint.hidden = true;
  input.closest('.password-field')?.after(hint);
  const update = (event) => { hint.hidden = !event.getModifierState?.('CapsLock'); };
  input.addEventListener('keydown', update);
  input.addEventListener('keyup', update);
  input.addEventListener('blur', () => { hint.hidden = true; });
});

function confirmedPassphrase(passphraseId, confirmationId) {
  const passphrase = $(passphraseId);
  const confirmation = $(confirmationId);
  confirmation.setCustomValidity('');
  try {
    return assertPassphraseConfirmation(passphrase.value, confirmation.value);
  } catch (error) {
    confirmation.setCustomValidity(error.message);
    confirmation.reportValidity();
    confirmation.focus({ preventScroll: true });
    throw error;
  }
}

for (const confirmationId of [
  'create-pass-confirm', 'import-pass-confirm', 'import-hex-pass-confirm',
  'replace-create-pass-confirm', 'replace-import-pass-confirm', 'replace-import-hex-pass-confirm',
]) {
  $(confirmationId).addEventListener('input', (event) => event.currentTarget.setCustomValidity(''));
}

function kasToSompi(text) {
  const s = String(text ?? '').trim();
  if (!/^\d+(\.\d{1,8})?$/.test(s)) throw new Error('Amount must be a plain KAS number with at most 8 decimals.');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * 100000000n + BigInt((frac + '00000000').slice(0, 8));
}

const SCREEN_HEADINGS = {
  fresh: 'fresh-heading',
  reveal: 'reveal-heading',
  locked: 'locked-heading',
  wallet: 'wallet-heading',
};

const FRESH_LEDE_FIRST = 'Keys stay on this device.';
const FRESH_LEDE_EXTRA = 'Your other wallets stay saved on this device.';

async function snapshotCurrentWallet(state = null) {
  const current = state || await kr.getState().catch(() => null);
  if (!current?.hasVault) return;
  await roster.snapshotActive({ address: current.address || '' });
}

function startRename(wrap, row) {
  const existing = wrap.querySelector('.rename-row');
  if (existing) {
    existing.remove();
    return;
  }
  const form = document.createElement('form');
  form.className = 'rename-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 40;
  input.value = row.label;
  input.setAttribute('aria-label', 'Wallet name');
  input.autocomplete = 'off';
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'primary';
  save.textContent = 'Save name';
  form.append(input, save);
  form.onsubmit = async (event) => {
    event.preventDefault();
    clearError();
    try {
      await roster.rename(row.id, input.value);
      await refresh({ preserveError: true });
    } catch (error) { showError(error); }
  };
  wrap.append(form);
  input.focus({ preventScroll: true });
}

function renderSavedWalletRow(row, state) {
  const wrap = document.createElement('article');
  wrap.className = `saved-wallet-row${row.active ? ' is-active' : ''}`;
  const title = document.createElement('strong');
  title.textContent = row.label;
  const meta = document.createElement('span');
  meta.className = 'wallet-pick-meta';
  meta.textContent = row.preview || (row.active ? 'This wallet' : 'Saved on this device');
  if (row.active && state && !state.locked) {
    const now = document.createElement('span');
    now.className = 'wallet-pick-state';
    now.textContent = 'Signed in';
    meta.append(now);
  }
  const actions = document.createElement('div');
  actions.className = 'saved-wallet-actions';
  if (!row.active) {
    const use = document.createElement('button');
    use.type = 'button';
    use.textContent = 'Switch';
    use.onclick = () => { void switchWallet(row.id); };
    actions.append(use);
  }
  const rename = document.createElement('button');
  rename.type = 'button';
  rename.className = 'ghost';
  rename.textContent = 'Rename';
  rename.onclick = () => startRename(wrap, row);
  actions.append(rename);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'ghost';
  remove.textContent = 'Remove';
  remove.onclick = () => askRemoveWallet(row);
  actions.append(remove);
  wrap.append(title, meta, actions);
  return wrap;
}

async function renderRoster(state) {
  const list = await roster.list();
  const lockedList = $('wallet-roster');
  const lockedLabel = $('unlock-wallet-label');
  const saved = $('saved-wallets');
  const resumeRow = $('resume-saved-row');
  const addLocked = $('add-wallet-locked');
  const addTools = $('add-wallet');
  const atCap = list.length >= MAX_WALLETS;
  const active = list.find((row) => row.active);
  const switchName = $('wallet-switch-name');
  if (switchName) switchName.textContent = active ? active.label : 'Wallet';
  const switchBtn = $('wallet-switch');
  if (switchBtn) switchBtn.setAttribute('aria-label', `${active ? active.label : 'Wallet'}. Switch wallet`);
  const freshLede = document.querySelector('[data-when="fresh"] .onboarding-lede');

  // the line, the Log in button and the switch rows each name the wallet they act on.
  const unlockSubmit = $('unlock-submit');
  if (lockedLabel) {
    if (state?.hasVault && active) {
      lockedLabel.hidden = false;
      lockedLabel.textContent = `Log in to ${active.label} with its passphrase.`;
    } else {
      lockedLabel.hidden = true;
      lockedLabel.textContent = '';
    }
  }
  if (unlockSubmit) unlockSubmit.textContent = state?.hasVault && active ? `Log in to ${active.label}` : 'Log in';

  if (lockedList) {
    lockedList.textContent = '';
    const others = list.filter((row) => !row.active);
    if (state?.hasVault && others.length) {
      lockedList.hidden = false;
      const head = document.createElement('p');
      head.className = 'wallet-roster-head';
      head.textContent = others.length === 1 ? 'Or use the other wallet on this device' : 'Or use another wallet on this device';
      lockedList.append(head);
      for (const row of others) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ghost wallet-pick';
        button.dataset.initial = (String(row.label || 'W').trim().charAt(0) || 'W').toUpperCase();
        const name = document.createElement('span');
        name.textContent = `Switch to ${row.label}`;
        const meta = document.createElement('span');
        meta.className = 'wallet-pick-meta';
        meta.textContent = row.preview || 'Saved on this device';
        button.append(name, meta);
        button.onclick = () => { void switchWallet(row.id); };
        lockedList.append(button);
      }
    } else {
      lockedList.hidden = true;
    }
  }

  if (saved) {
    saved.textContent = '';
    for (const row of list) saved.append(renderSavedWalletRow(row, state));
  }

  if (resumeRow) resumeRow.hidden = !(app.dataset.screen === 'fresh' && list.length > 0);
  if (addLocked) addLocked.hidden = atCap;
  if (addTools) addTools.hidden = atCap || !state?.hasVault;
  for (const id of ['create-wallet', 'create-wallet-locked']) {
    const b = $(id);
    if (b) b.hidden = atCap || (id === 'create-wallet' && !state?.hasVault);
  }
  if (freshLede) freshLede.textContent = list.length ? FRESH_LEDE_EXTRA : FRESH_LEDE_FIRST;
}

let pendingRemove = null;

function askRemoveWallet(row) {
  pendingRemove = row;
  const copy = $('remove-wallet-copy');
  if (copy) {
    copy.textContent = `Remove ${row.label} from this browser? The encrypted copy is deleted here. You still need the written recovery phrase to use it again.`;
  }
  const dialog = $('remove-wallet-confirm');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else if (window.confirm(copy?.textContent || 'Remove this wallet from this browser?')) {
    void confirmRemoveWallet();
  }
}

async function confirmRemoveWallet() {
  const row = pendingRemove;
  pendingRemove = null;
  try { $('remove-wallet-confirm')?.close(); } catch { /* already closed */ }
  if (!row) return;
  clearError();
  try {
    if (row.active) {
      dapp.cancelPendingForWalletChange();
      await kr.forgetWallet({ confirm: true });
      await roster.remove(row.id);
      await kr.lock();
      const next = await kr.getState();
      await refresh({ state: next, focusScreen: next.hasVault ? 'locked' : 'fresh' });
      return;
    }
    await roster.remove(row.id);
    await refresh();
  } catch (error) { showError(error); }
}

async function switchWallet(id) {
  clearError();
  try {
    await snapshotCurrentWallet();
    dapp.cancelPendingForWalletChange();
    await kr.lock();
    await roster.activate(id);
    await refresh({ focusScreen: 'locked' });
  } catch (error) { showError(error); }
}

async function beginAddWallet(tab = 'create') {
  clearError();
  try {
    const state = await kr.getState();
    if (state.hasVault) {
      await snapshotCurrentWallet(state);
      dapp.cancelPendingForWalletChange();
      await kr.lock();
      await roster.parkActiveForAdd();
    }
    activateSetupTab(tab === 'restore' ? 'restore' : 'create');
    await refresh({ focusScreen: 'fresh' });
  } catch (error) { showError(error); }
}

async function resumeSavedWallets() {
  clearError();
  try {
    await roster.restoreIfEmpty();
    await refresh({ focusScreen: 'locked' });
  } catch (error) { showError(error); }
}

function focusScreenHeading(screen) {
  requestAnimationFrame(() => {
    // The approval sheet owns focus while it is open. Moving focus behind an aria-modal dialog
    // would strand keyboard and screen-reader users even though the underlying screen changed.
    if (!$('dapp-request')?.hidden) return;
    const heading = $(SCREEN_HEADINGS[screen]);
    if (!heading) return;
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    heading.focus({ preventScroll: true });
  });
}

// The keyring checks idle expiry on state reads, but a standalone wallet may have no peer or API
// traffic. Poll only while it is unlocked, with a bounded cadence that remains useful for the
// shortest setting without becoming a hot loop. getState is intentionally non-touching: checking
// the deadline must never extend it. Foreground lifecycle events run the same check immediately
// because background tabs can have timers throttled by the browser.
const AUTO_LOCK_WATCHDOG_MIN_MS = 2_000;
const AUTO_LOCK_WATCHDOG_MAX_MS = 15_000;
let autoLockWatchdogId = null;
let autoLockCheckRunning = false;

function autoLockWatchdogDelay(state) {
  const minutes = Number(state?.settings?.autoLockMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return Math.max(
    AUTO_LOCK_WATCHDOG_MIN_MS,
    Math.min(AUTO_LOCK_WATCHDOG_MAX_MS, Math.floor(minutes * 60_000 / 4)),
  );
}

function scheduleAutoLockWatchdog(state) {
  if (autoLockWatchdogId !== null) clearTimeout(autoLockWatchdogId);
  autoLockWatchdogId = null;
  if (state?.locked) return;
  const delay = autoLockWatchdogDelay(state);
  if (delay === null) return;
  autoLockWatchdogId = setTimeout(() => { void enforceAutoLock(); }, delay);
}

async function refresh({ state: knownState = null, focusScreen = null, preserveError = false } = {}) {
  if (!preserveError) clearError();
  try {
    const state = knownState || await kr.getState();
    dapp?.setReceiptAccount(state);
    if (!state.hasVault) {
      stopBalancePoll();
      resetBalanceView('');
      app.dataset.screen = 'fresh';
    } else if (state.locked) {
      stopBalancePoll();
      resetBalanceView('');
      app.dataset.screen = 'locked';
    }
    else {
      app.dataset.screen = 'wallet';
      if (balanceAddress !== state.address) resetBalanceView(state.address);
      // The bridge card renders only for a DIRECT visit. window.opener is a poor test for that
      // (it dies when the opening tab closes, and a reconnect from a fresh tab has none), so the
      // real signal is whether a site is actually in conversation with this wallet. connect.js
      // also hides the card the moment a first message arrives.
      $('standalone-hint').hidden = !!(dapp && dapp.isHosted && dapp.isHosted());
      const expanded = $('address').getAttribute('aria-expanded') === 'true';
      $('address').textContent = expanded ? state.address : middleTruncate(state.address, 12, 8);
      $('address').dataset.full = state.address;
      $('address').title = state.address;
      setReceiveAddress(state.address);
      setExplorerLink($('history-explorer'), 'address', state.address, 'mainnet');
      renderConnectedSites();
      renderAddressBook();
      if (historyAddress !== state.address) void loadHistory(state.address);
      paintReceiveQr();
      syncAutolockSelect(state.settings.autoLockMinutes);
      if (!app.dataset.activeWalletView) activateWalletView('portfolio');
      startBalancePoll(state.address);
      loadBalance(state.address, { quiet: true });
    }
    if (state.hasVault) await snapshotCurrentWallet(state);
    await renderRoster(state);
    // Any wallet state change can change whether a waiting dapp request is answerable. Render it
    // after the non-touching state read so an idle lock is visible in the approval immediately.
    dapp?.refreshRequests();
    scheduleAutoLockWatchdog(state);
    if (focusScreen) focusScreenHeading(focusScreen);
    return state;
  } catch (e) { showError(e); }
}

async function enforceAutoLock() {
  if (autoLockCheckRunning) return;
  autoLockCheckRunning = true;
  try {
    const previousScreen = app.dataset.screen;
    const state = await kr.getState();
    const lockedNow = previousScreen === 'wallet' && state.locked;
    if (lockedNow) {
      await refresh({ state, focusScreen: 'locked', preserveError: true });
    } else {
      scheduleAutoLockWatchdog(state);
    }
  } catch {
    // A background check must not replace a user-facing action with a transient storage error.
    autoLockWatchdogId = setTimeout(() => { void enforceAutoLock(); }, AUTO_LOCK_WATCHDOG_MAX_MS);
  } finally {
    autoLockCheckRunning = false;
  }
}

const BALANCE_POLL_MS = 8_000;
let balancePollId = null;
let balancePollAddress = '';

function stopBalancePoll() {
  if (balancePollId !== null) clearInterval(balancePollId);
  balancePollId = null;
  balancePollAddress = '';
}

function startBalancePoll(address) {
  const next = String(address || '');
  if (!next) {
    stopBalancePoll();
    return;
  }
  if (balancePollId !== null && balancePollAddress === next) return;
  stopBalancePoll();
  balancePollAddress = next;
  balancePollId = setInterval(() => {
    if (app.dataset.screen !== 'wallet' || $('balance').getAttribute('aria-busy') === 'true' || document.hidden) return;
    void loadBalance(next, { quiet: true });
  }, BALANCE_POLL_MS);
}

function stampBalanceLive(ok) {
  const el = $('balance-live');
  if (!el) return;
  el.hidden = false;
  el.dataset.state = ok ? 'live' : 'stale';
  const clock = new Date();
  const hh = String(clock.getHours()).padStart(2, '0');
  const mm = String(clock.getMinutes()).padStart(2, '0');
  const ss = String(clock.getSeconds()).padStart(2, '0');
  el.lastChild.textContent = ok ? `Updated ${hh}:${mm}:${ss}` : 'Balance unavailable';
}

let lastBalanceSompi = null;
// The address the balance card currently belongs to. Logging in to Wallet 2 right after Wallet 3
// briefly showed Wallet 3's balance (the old figure stayed in the card until the new read came
// back), and a read started for the previous wallet could still land after the switch. The card
// is cleared when the address changes, and a read for any other address is dropped.
let balanceAddress = '';
let balanceToken = 0;
let coinVersion = 0;
let claimVersion = 0;

function resetBalanceView(address) {
  balanceAddress = String(address || '');
  balanceToken++;
  historyToken++;
  historyLoading = false;
  historyAddress = '';
  resetActivityTools(true);
  $('history-more').hidden = true;
  document.querySelector('.tx-sheet[open]')?.close();
  $('quick-refresh').disabled = false;
  $('wallet-action-status').textContent = '';
  $('receive-amount').value = '';
  $('receive-qr').replaceChildren();
  $('address').dataset.full = '';
  $('address').dataset.open = 'false';
  $('address').setAttribute('aria-expanded','false');
  $('receive-address-toggle').setAttribute('aria-expanded','false');
  $('receive-address-toggle').title = 'Tap to show the full address';
  $('address').textContent = '';
  $('address').removeAttribute('title');
  setReceiveAddress('');
  resetSend();
  claimVersion++;
  $('cov-form').reset();
  $('cov-preimage-wrap').style.display = '';
  paintCovenantScript();
  coinVersion++;
  $('coin-count').textContent = '…';
  $('combine-coins').disabled = true;
  if (balanceAddress && app.dataset.activeWalletView === 'tools') void loadCoinCount();
  $('cov-preview').replaceChildren();
  $('cov-preview').hidden = true;
  $('cov-form').hidden = false;
  lastBalanceSompi = null;
  const balance = $('balance');
  if (balance) {
    balance.removeAttribute('aria-busy');
    balance.dataset.state = 'loading';
    balance.textContent = 'Loading';
  }
  $('asset-kas-amount').replaceChildren();
  selectBalanceUnit(false);
  if ($('send-available')) $('send-available').textContent = 'Loading...';
  if ($('balance-live')) $('balance-live').hidden = true;
  const list = $('history-list');
  if (list) list.replaceChildren(historyLoadingRows());
}

// Presentation only. Send, QR requests and USD estimates continue to use KAS.
function selectBalanceUnit(sompi) {
  $('unit-kas').setAttribute('aria-pressed', String(!sompi));
  $('unit-sompi').setAttribute('aria-pressed', String(sompi));
  const exact = sompi && $('balance').dataset.state === 'ready';
  $('balance').hidden = exact;
  $('asset-kas-amount').hidden = !exact;
}
$('unit-kas').onclick = () => selectBalanceUnit(false);
$('unit-sompi').onclick = () => selectBalanceUnit(true);

function paintAmount(target, value, label) {
  const num = document.createElement('span');
  num.className = 'balance-num';
  num.textContent = value;
  const unit = document.createElement('span');
  unit.className = 'balance-unit';
  unit.textContent = label;
  target.dataset.digits = value.length > 18 ? 'long' : value.length > 13 ? 'medium' : 'short';
  target.replaceChildren(num, document.createTextNode(' '), unit);
}

function paintBalance(sompi) {
  paintAmount($('balance'), formatKas(sompi, { unit: false }), 'KAS');
  paintAmount($('asset-kas-amount'), sompi.toLocaleString('en-US'), 'sompi');
  selectBalanceUnit($('unit-sompi').getAttribute('aria-pressed') === 'true');
}


// older sends returned change to the KIP-22 hidden-key address, which the balance,
// MAX, coin count and Send never read, so that KAS looked gone. Read every address this wallet
// spends from, and tag each coin with its script kind so the keyring signs it the right way.
async function walletAddresses(state) {
  const s = state || await kr.getState();
  try { return [...new Set([s.address, ...(await kr.spendAddresses())])].filter(Boolean); } catch { return [s.address]; }
}
async function walletSpendUtxos(state, signal) {
  const s = state || await kr.getState();
  const addrs = await walletAddresses(s);
  const lists = await Promise.all(addrs.map(async a => {
    const scriptKind = a === s.kip22Address && a !== s.address ? 'kip22' : 'p2pk';
    const coins = await readSpendUtxos(a, signal);
    return coins.map(coin => ({ ...coin, scriptKind }));
  }));
  return lists.flat();
}
async function loadBalance(address, { quiet = false } = {}) {
  if (!address || address !== balanceAddress) return false;
  const token = ++balanceToken;
  if (!quiet) $('quick-refresh').disabled = true;
  $('balance').setAttribute('aria-busy', 'true');
  try {
    const parts = await boundedWalletAction(async signal => {
      const state = await kr.getState();
      if (state.locked || state.address !== address) throw new Error('Wallet changed.');
      const addrs = [...new Set([address, state.kip22Address].filter(Boolean))];
      return Promise.all(addrs.map(a => fetchAddressBalanceSompi(a, 'mainnet', signal)));
    });
    const sompi = parts.reduce((t, x) => t + BigInt(String(x)), 0n);
    const exactBalance = BigInt(String(sompi));
    if (address !== balanceAddress) return;
    if (token !== balanceToken) return false;
    $('balance').dataset.state = 'ready';
    paintBalance(exactBalance);
    if (lastBalanceSompi !== null && lastBalanceSompi !== exactBalance) void loadHistory(address, { quiet: true });
    lastBalanceSompi = exactBalance;
    $('send-available').textContent = `${sompiInputValue(exactBalance)} KAS`;
    stampBalanceLive(true);
    return true;
  } catch {
    if (address !== balanceAddress) return;
    if (token !== balanceToken) return false;
    $('balance').dataset.state = 'unknown';
    $('balance').textContent = 'Unavailable';
    $('asset-kas-amount').replaceChildren();
    selectBalanceUnit($('unit-sompi').getAttribute('aria-pressed') === 'true');
    $('send-available').textContent = 'Unavailable';
    stampBalanceLive(false);
    return false;
  } finally {
    if (token === balanceToken) {
      $('balance').removeAttribute('aria-busy');
      $('quick-refresh').disabled = false;
    }
  }
}

// ── create / import / reveal ──────────────────────────────────────────────────

/** Render the one-time write-down screen. Shared by both create paths (a fresh wallet, and one
 *  that replaces an existing wallet) so they can never show the words differently. */
let pendingRecoveryWords = null;
let pendingRecoveryIndexes = [];
let pendingRecoveryPassphrase = null;
let pendingRecoveryReplacesVault = false;
let recoveryCommitInFlight = false;

let pendingRecoveryAlreadyPersisted = false;

/** Which part of the one-time recovery screen is showing; the step rail reads it. */
function setRevealStage(stage) {
  const section = document.querySelector('[data-when="reveal"]');
  if (section) section.dataset.stage = stage;
}
function showRecoveryWords(mnemonic, passphrase, { replaceExisting = false, alreadyPersisted = false } = {}) {
  pendingRecoveryWords = String(mnemonic).trim().split(/\s+/);
  pendingRecoveryIndexes = [];
  pendingRecoveryPassphrase = passphrase;
  pendingRecoveryReplacesVault = replaceExisting;
  pendingRecoveryAlreadyPersisted = alreadyPersisted;
  revealShown = false;
  renderRevealGrid($('reveal-words'), pendingRecoveryWords, false);
  $('reveal-toggle').textContent = 'Reveal words';
  $('reveal-toggle').setAttribute('aria-pressed', 'false');
  $('reveal-ack').disabled = true;
  $('reveal-write-stage').hidden = false;
  $('reveal-verify-stage').hidden = true;
  $('reveal-ack').checked = false;
  $('reveal-start-verify').disabled = true;
  $('reveal-check').hidden = false;
  $('reveal-done').hidden = true;
  $('reveal-done').disabled = false;
  $('reveal-check-status').classList.remove('is-error');
  setRevealStage('write');
  app.dataset.screen = 'reveal';
  focusScreenHeading('reveal');
}
$('create-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const passphrase = confirmedPassphrase('create-pass', 'create-pass-confirm');
    // Persist immediately so a refresh shows Log in, not a blank Welcome. The words still
    // appear once here; write them down before you leave this screen.
    const { mnemonic, address } = await kr.create(passphrase);
    await roster.snapshotActive({ address });
    $('create-pass').value = '';
    $('create-pass-confirm').value = '';
    showRecoveryWords(mnemonic, passphrase, { alreadyPersisted: true });
  } catch (e) { showError(e); }
};
let revealShown = false;
$('reveal-toggle').onclick = () => {
  if (!pendingRecoveryWords) return;
  revealShown = !revealShown;
  renderRevealGrid($('reveal-words'), pendingRecoveryWords, revealShown);
  $('reveal-toggle').textContent = revealShown ? 'Hide words' : 'Reveal words';
  $('reveal-toggle').setAttribute('aria-pressed', String(revealShown));
  if (revealShown) $('reveal-ack').disabled = false;
};
$('reveal-copy').onclick = () => {
  const dialog = $('reveal-copy-confirm');
  if (typeof dialog.showModal === 'function') dialog.showModal();
};
$('reveal-copy-no').onclick = () => { $('reveal-copy-confirm').close(); };
$('reveal-copy-yes').onclick = async () => {
  $('reveal-copy-confirm').close();
  if (!pendingRecoveryWords) return;
  try {
    await navigator.clipboard.writeText(pendingRecoveryWords.join(' '));
    $('reveal-copy').textContent = 'Copied';
    setTimeout(() => { $('reveal-copy').textContent = 'Copy'; }, 2500);
  } catch { showError(new Error('Copy failed. Write the words down from the grid instead.')); }
};
$('reveal-ack').onchange = (ev) => { $('reveal-start-verify').disabled = !ev.target.checked; };
$('reveal-start-verify').onclick = () => {
  clearError();
  try {
    if (!pendingRecoveryWords) throw new Error('The recovery phrase is no longer available.');
    pendingRecoveryIndexes = recoveryChallengeIndexes(pendingRecoveryWords.length);
    const fields = $('reveal-challenges');
    renderConfirmGrid(fields, pendingRecoveryWords.length, pendingRecoveryIndexes, {
      wordlist: BIP39_ENGLISH,
      onEnter: () => $('reveal-check').click(),
    });
    $('reveal-write-stage').hidden = true;
    $('reveal-verify-stage').hidden = false;
    const [a, b, c] = pendingRecoveryIndexes.map((i) => i + 1);
    $('reveal-check-status').textContent = `Type words ${a}, ${b} and ${c} from your written copy. This proves the copy can restore the wallet.`;
    $('reveal-check-status').classList.remove('is-error', 'is-ok');
    setRevealStage('check');
    requestAnimationFrame(() => fields.querySelector('input')?.focus());
  } catch (error) { showError(error); }
};
$('reveal-show-again').onclick = () => {
  setRevealStage('write');
  $('reveal-verify-stage').hidden = true;
  $('reveal-write-stage').hidden = false;
  $('reveal-check').hidden = false;
  $('reveal-done').hidden = true;
  focusScreenHeading('reveal');
};
$('reveal-check').onclick = () => {
  const answers = [...$('reveal-challenges').querySelectorAll('input')].map((input) => input.value);
  const results = challengeResults(pendingRecoveryWords, pendingRecoveryIndexes, answers);
  markConfirmGrid($('reveal-challenges'), results);
  if (!recoveryChallengeMatches(pendingRecoveryWords, pendingRecoveryIndexes, answers)) {
    const wrong = pendingRecoveryIndexes.filter((_, k) => results[k] !== 'ok').map((i) => i + 1);
    $('reveal-check-status').textContent = wrong.length === 1
      ? `Word ${wrong[0]} does not match. Check your written copy and try again.`
      : `Words ${wrong.slice(0, -1).join(', ')} and ${wrong[wrong.length - 1]} do not match. Check your written copy and try again.`;
    $('reveal-check-status').classList.add('is-error');
    return;
  }
  $('reveal-check-status').textContent = 'Backup checked. Your written copy matches this wallet.';
  $('reveal-check-status').classList.remove('is-error');
  $('reveal-check-status').classList.add('is-ok');
  setRevealStage('done');
  $('reveal-check').hidden = true;
  $('reveal-done').hidden = false;
  $('reveal-done').focus();
};
$('reveal-done').onclick = async () => {
  if (recoveryCommitInFlight) return;
  clearError();
  const done = $('reveal-done');
  // Capture every input before the first await. A successful first tap clears the globals, and a
  // queued second tap must never turn that cleanup into a null-passphrase replacement attempt.
  const mnemonic = pendingRecoveryWords?.join(' ') || '';
  const passphrase = pendingRecoveryPassphrase;
  const replacesVault = pendingRecoveryReplacesVault;
  const alreadyPersisted = pendingRecoveryAlreadyPersisted;
  recoveryCommitInFlight = true;
  done.disabled = true;
  try {
    if (!mnemonic || !passphrase) {
      throw new Error('The recovery setup expired. Create the wallet again.');
    }
    if (!alreadyPersisted) {
      if (replacesVault) {
        dapp.cancelPendingForWalletChange();
        await kr.replaceMnemonic(mnemonic, passphrase, { confirm: true });
      }
      else await kr.importMnemonic(mnemonic, passphrase);
    }
    await kr.rememberUntilLogout();
    await snapshotCurrentWallet();
    $('reveal-words').innerHTML = '';
    $('reveal-challenges').textContent = '';
    pendingRecoveryWords = null;
    pendingRecoveryIndexes = [];
    pendingRecoveryPassphrase = null;
    pendingRecoveryReplacesVault = false;
    pendingRecoveryAlreadyPersisted = false;
    await refresh({ focusScreen: 'wallet' });
  } catch (error) {
    done.disabled = false;
    showError(error);
  } finally {
    recoveryCommitInFlight = false;
  }
};

// ── setup forms: recovery-word grid and passphrase hints (UI only) ──
let restorePhraseOk = false;
let passOk = null;
const restoreGrid = mountPhraseGrid({
  grid: $('import-grid'),
  lengthSelect: $('import-length'),
  lengthButtons: $('import-length-choice'),
  lengthNote: $('import-length-note'),
  toggle: $('import-toggle'),
  clear: $('import-clear'),
  suggest: $('import-suggest'),
  status: $('import-phrase-status'),
  wordlist: BIP39_ENGLISH,
  isValidMnemonic,
  onChange: (st) => { restorePhraseOk = st.ok; updateSetupForms(); },
});
function wirePassHints(prefix) {
  const pass = $(`${prefix}-pass`);
  const confirm = $(`${prefix}-pass-confirm`);
  const show = () => {
    const h = passphraseHint(pass.value);
    const m = matchHint(pass.value, confirm.value);
    $(`${prefix}-pass-hint`).textContent = h.text;
    $(`${prefix}-pass-hint`).dataset.level = h.level;
    $(`${prefix}-match-hint`).textContent = m.text;
    $(`${prefix}-match-hint`).dataset.level = confirm.value ? (m.ok ? 'strong' : 'short') : 'empty';
    updateSetupForms();
  };
  pass.addEventListener('input', show);
  confirm.addEventListener('input', show);
  return () => passphraseHint(pass.value).ok && pass.value === confirm.value;
}
passOk = { create: wirePassHints('create'), import: wirePassHints('import'), 'import-hex': wirePassHints('import-hex') };
function updateSetupForms() {
  if (!passOk) return;
  $('create-submit').disabled = !passOk.create();
  $('import-submit').disabled = !(restorePhraseOk && passOk.import());
  $('import-hex-submit').disabled = !(/^(0x)?[0-9a-f]{64}$/i.test($('import-hex').value.trim()) && passOk['import-hex']());
}
$('import-hex').addEventListener('input', updateSetupForms);
updateSetupForms();
// The grid hands the import handler exactly one string: trimmed, lowercased, single spaces.
$('import-form').addEventListener('submit', () => { $('import-mnemonic').value = restoreGrid.phrase(); }, { capture: true });
// Leaving the setup screen clears every typed word from the page.
new MutationObserver(() => {
  if (app.dataset.screen !== 'fresh') { restoreGrid.clear(); $('import-mnemonic').value = ''; }
  for (const prefix of ['create', 'import', 'import-hex']) $(`${prefix}-pass`).dispatchEvent(new Event('input'));
  updateSetupForms();
}).observe(app, { attributes: true, attributeFilter: ['data-screen'] });
$('import-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const passphrase = confirmedPassphrase('import-pass', 'import-pass-confirm');
    const imported = await kr.importMnemonic($('import-mnemonic').value, passphrase);
    await kr.rememberUntilLogout();
    await roster.snapshotActive({ address: imported.address });
    $('import-mnemonic').value = '';
    $('import-pass').value = '';
    $('import-pass-confirm').value = '';
    await refresh({ focusScreen: 'wallet' });
  } catch (e) { showError(e); }
};

$('import-hex-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const passphrase = confirmedPassphrase('import-hex-pass', 'import-hex-pass-confirm');
    const importedHex = await kr.importHex($('import-hex').value, passphrase);
    await kr.rememberUntilLogout();
    await roster.snapshotActive({ address: importedHex.address });
    $('import-hex').value = '';
    $('import-hex-pass').value = '';
    $('import-hex-pass-confirm').value = '';
    await refresh({ focusScreen: 'wallet' });
  } catch (e) { showError(e); }
};

// ── lock / unlock / copy ──────────────────────────────────────────────────────
$('unlock-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    await kr.unlock($('unlock-pass').value);
    await kr.rememberUntilLogout();
    $('unlock-pass').value = '';
    await refresh({ focusScreen: 'wallet' });
  } catch (e) { showError(e); }
};
$('lock-now').onclick = () => {
  clearError();
  const dialog = $('lock-confirm');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else if (window.confirm('Log out? You will need your passphrase to open this wallet again.')) {
    void kr.lock().then(() => refresh({ focusScreen: 'locked' }));
  }
};
$('lock-confirm-yes').onclick = async () => {
  $('lock-confirm').close();
  await kr.lock();
  await refresh({ focusScreen: 'locked' });
};
$('settings-lock').onclick = () => { $('lock-now').click(); };
$('lock-confirm-no').onclick = () => { $('lock-confirm').close(); };
$('add-wallet').onclick = () => { void beginAddWallet('restore'); };
$('add-wallet-locked').onclick = () => { void beginAddWallet('restore'); };
if ($('create-wallet')) $('create-wallet').onclick = () => { void beginAddWallet('create'); };
if ($('create-wallet-locked')) $('create-wallet-locked').onclick = () => { void beginAddWallet('create'); };
$('resume-saved').onclick = () => { void resumeSavedWallets(); };
$('remove-wallet-yes').onclick = () => { void confirmRemoveWallet(); };
$('remove-wallet-no').onclick = () => {
  pendingRemove = null;
  try { $('remove-wallet-confirm').close(); } catch { /* already closed */ }
};

// ── replace the stored wallet (from the LOCKED screen) ────────────────────────
// The confirmation checkbox is the gate: the forms stay hidden until it is ticked, and the
// keyring itself refuses replacement without an explicit confirm, so neither half can do this
// alone. Replacement is permanent and the copy says so rather than implying a recycle bin.
const replaceAck = $('replace-ack');
const replaceActions = $('replace-actions');
replaceAck.onchange = () => { replaceActions.hidden = !replaceAck.checked; };

$('replace-create-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const passphrase = confirmedPassphrase('replace-create-pass', 'replace-create-pass-confirm');
    if (!replaceAck.checked) throw new Error('Tick the confirmation first.');
    // Keep the current vault intact until the replacement phrase has been written and verified.
    // A reload here returns to the original locked wallet instead of erasing it mid-onboarding.
    const mnemonic = generateWalletMnemonic(24);
    $('replace-create-pass').value = '';
    $('replace-create-pass-confirm').value = '';
    showRecoveryWords(mnemonic, passphrase, { replaceExisting: true });
  } catch (e) { showError(e); }
};

let replaceImportInFlight = false;
$('replace-import-form').onsubmit = async (ev) => {
  ev.preventDefault();
  if (replaceImportInFlight) return;
  clearError();
  const submit = $('replace-import-submit');
  replaceImportInFlight = true;
  submit.disabled = true;
  try {
    if (!replaceAck.checked) throw new Error('Tick the confirmation first.');
    const mnemonic = $('replace-import-mnemonic').value;
    if (!isValidMnemonic(mnemonic)) {
      throw new Error('The recovery phrase is invalid. The existing wallet was not erased.');
    }
    const passphrase = confirmedPassphrase('replace-import-pass', 'replace-import-pass-confirm');
    dapp.cancelPendingForWalletChange();
    const replaced = await kr.replaceMnemonic(mnemonic, passphrase, { confirm: true });
    await kr.rememberUntilLogout();
    await roster.snapshotActive({ address: replaced.address });
    $('replace-import-mnemonic').value = '';
    $('replace-import-pass').value = '';
    $('replace-import-pass-confirm').value = '';
    await refresh({ focusScreen: 'wallet' });
  } catch (e) {
    showError(e);
  } finally {
    replaceImportInFlight = false;
    submit.disabled = false;
  }
};

let replaceImportHexInFlight = false;
$('replace-import-hex-form').onsubmit = async (ev) => {
  ev.preventDefault();
  if (replaceImportHexInFlight) return;
  clearError();
  const submit = $('replace-import-hex-submit');
  replaceImportHexInFlight = true;
  submit.disabled = true;
  try {
    if (!replaceAck.checked) throw new Error('Tick the confirmation first.');
    const passphrase = confirmedPassphrase('replace-import-hex-pass', 'replace-import-hex-pass-confirm');
    dapp.cancelPendingForWalletChange();
    const replacedHex = await kr.replaceHex($('replace-import-hex').value, passphrase, { confirm: true });
    await kr.rememberUntilLogout();
    await roster.snapshotActive({ address: replacedHex.address });
    $('replace-import-hex').value = '';
    $('replace-import-hex-pass').value = '';
    $('replace-import-hex-pass-confirm').value = '';
    await refresh({ focusScreen: 'wallet' });
  } catch (e) {
    showError(e);
  } finally {
    replaceImportHexInFlight = false;
    submit.disabled = false;
  }
};
// gb3wallet: receive shows the address on one line (middle truncated, tap for the full value) and
// can ask for an amount. The QR and the payment link are built here in the browser as a plain
// kaspa: URI, so any Kaspa wallet can pay it. Nothing leaves the page.
function receiveFull() { return $('receive-address-full').dataset.full || $('address').dataset.full || ''; }
function setReceiveAddress(address) {
  const code = $('receive-address-full');
  code.dataset.full = address;
  const open = $('receive-address-toggle').getAttribute('aria-expanded') === 'true';
  code.textContent = open ? address : middleTruncate(address, 14, 10);
}
function receiveAmountSompi(raw) {
  const t = String(raw || '').trim().replace(',', '.');
  if (!t) return null;
  if (!/^\d{1,11}(\.\d{0,8})?$/.test(t)) return NaN;
  const [w, f = ''] = t.split('.');
  const v = BigInt(w) * 100000000n + BigInt((f + '00000000').slice(0, 8));
  return v > 0n ? v : NaN;
}
function sompiToKasText(v) {
  const w = v / 100000000n; const f = (v % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
  return f ? `${w}.${f}` : `${w}`;
}
function receiveUri() {
  const address = receiveFull();
  const amt = receiveAmountSompi($('receive-amount').value);
  if (!address) return { uri: '', amt };
  if (typeof amt === 'bigint') return { uri: `${address}?amount=${sompiToKasText(amt)}`, amt };
  return { uri: address, amt };
}
function paintReceiveQr() {
  const { uri, amt } = receiveUri();
  if (!uri) return;
  const input = $('receive-amount');
  const note = $('receive-qr-note');
  const invalid = Number.isNaN(amt);
  $('share-receive').disabled = invalid;
  $('receive-qr').hidden = invalid;
  $('receive-qr').replaceChildren();
  if (invalid) {
    input.setAttribute('aria-invalid', 'true');
    note.textContent = 'Enter a positive amount with up to 8 decimals or clear the field for an address only.';
    note.dataset.level = 'warn';
  } else {
    input.removeAttribute('aria-invalid');
    note.dataset.level = '';
    note.textContent = typeof amt === 'bigint'
      ? `Asks for ${sompiToKasText(amt)} KAS. Check the amount in the paying wallet.`
      : 'Scan with a compatible Kaspa wallet.';
  }
  if (!invalid) {
    try { renderReceiveQr($('receive-qr'), uri); } catch (e) { showError(e); }
  }
  $('copy-receive-link').hidden = typeof amt !== 'bigint';
}
$('receive-amount').addEventListener('input', paintReceiveQr);
$('receive-address-toggle').onclick = () => {
  const btn = $('receive-address-toggle');
  const open = btn.getAttribute('aria-expanded') !== 'true';
  btn.setAttribute('aria-expanded', String(open));
  btn.title = open ? 'Tap to shorten' : 'Tap to show the full address';
  setReceiveAddress(receiveFull());
};
$('address').addEventListener('click', () => {
  const el = $('address'); const full = el.dataset.full || '';
  if (!full) return;
  const open = el.dataset.open !== 'true';
  el.dataset.open = String(open);
  el.setAttribute('aria-expanded', String(open));
  el.textContent = open ? full : middleTruncate(full, 12, 8);
});
$('copy-receive-link').onclick = async () => {
  try {
    const { uri, amt } = receiveUri();
    if (typeof amt !== 'bigint') return;
    await navigator.clipboard.writeText(uri);
    const b = $('copy-receive-link'); const t = b.textContent; b.textContent = 'Copied';
    $('wallet-action-status').textContent = 'Payment link copied.';
    setTimeout(() => { b.textContent = t; }, 1200);
  } catch (e) { showError(e); }
};

async function copyReceiveAddress(button = $('copy-addr')) {
  await navigator.clipboard.writeText($('address').dataset.full || receiveFull());
  const label = button.querySelector('span:last-child');
  const target = label || button;
  const initial = target.textContent;
  target.textContent = 'Copied';
  $('wallet-action-status').textContent = 'Receive address copied.';
  setTimeout(() => { target.textContent = initial; }, 1200);
}

$('copy-addr').onclick = () => copyReceiveAddress().catch(showError);
$('copy-receive-full').onclick = () => copyReceiveAddress($('copy-receive-full')).catch(showError);
$('share-receive').onclick = async () => {
  clearError();
  const { uri, amt } = receiveUri();
  if (!uri || Number.isNaN(amt)) return;
  const request = typeof amt === 'bigint' ? 'Payment link' : 'Receive address';
  try {
    if (typeof navigator.share === 'function') {
      await navigator.share({ title: 'Covex Wallet ' + request.toLowerCase(), text: uri });
      $('wallet-action-status').textContent = request + ' shared.';
      return;
    }
    await navigator.clipboard.writeText(uri);
    $('wallet-action-status').textContent = request + ' copied.';
  } catch (error) {
    if (error?.name !== 'AbortError') showError(error);
  }
};

function activateWalletView(name, { focus = false, scroll = false } = {}) {
  const view = document.querySelector(`[data-wallet-view="${name}"]`);
  const tab = document.querySelector(`[data-wallet-tab="${name}"]`);
  if (!view || !tab) return;
  // On phone the wallet content scrolls inside .wallet-stage. A new section starts at its top,
  // so a scroll left over from the previous section never hides the top of the new one.
  if (app.dataset.activeWalletView !== name) {
    const stage = document.querySelector('.wallet-stage');
    if (stage) stage.scrollTop = 0;
  }
  app.dataset.activeWalletView = name;
  document.querySelectorAll('.wallet-view[data-wallet-view]').forEach((panel) => {
    panel.hidden = panel !== view;
  });
  document.querySelectorAll('[data-wallet-tab]').forEach((item) => {
    const selected = item === tab;
    item.classList.toggle('is-active', selected);
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
  });
  if (scroll) {
    const top = view.getBoundingClientRect().top + window.scrollY - 14;
    // Keep the phone tab bar stable while switching sections. Chromium can briefly composite
    // fixed children against a horizontally shifted smooth-scroll layer, which made the first
    // tabs disappear during a transition even though the page itself stayed at x=0.
    window.scrollTo({ top, left: 0, behavior: 'auto' });
  }
  if (focus) setTimeout(() => tab.focus({ preventScroll: true }), 180);
  if (name === 'tools') {
    renderConnectedSites();
    void loadCoinCount();
  }
}

const walletTabs = [...document.querySelectorAll('[data-wallet-tab]')];
walletTabs.forEach((tab, index) => {
  tab.onclick = () => activateWalletView(tab.dataset.walletTab, { scroll: true });
  tab.onkeydown = (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    const next = walletTabs[(index + direction + walletTabs.length) % walletTabs.length];
    activateWalletView(next.dataset.walletTab, { focus: true });
  };
});

$('quick-receive').onclick = () => activateWalletView('receive', { scroll: true, focus: true });
$('quick-send').onclick = () => {
  activateWalletView('send', { scroll: true });
  setTimeout(() => $('send-to').focus({ preventScroll: true }), 250);
};
$('quick-refresh').onclick = async () => {
  clearError();
  try {
    const state = await kr.getState();
    const results = await Promise.all([loadBalance(state.address), loadHistory(state.address)]);
    if (balanceAddress === state.address) $('wallet-action-status').textContent =
      results.every(Boolean) ? 'Balance and activity refreshed.' : 'Some wallet data is unavailable. Try again.';
  } catch (e) { showError(e); }
};

// ── send ──────────────────────────────────────────────────────────────────────
$('paste-send-address').onclick = async () => {
  clearError();
  try {
    if (!navigator.clipboard?.readText) throw new Error('Clipboard reading is unavailable in this browser.');
    $('send-to').value = (await navigator.clipboard.readText()).trim();
    $('send-to').focus({ preventScroll: true });
  } catch (error) { showError(error); }
};

// The generation belongs to this wallet and the exact fields the user saw.
// Input is still editable during a lookup. Edits invalidate the old answer.
let sendVersion = 0;
let maxReview = null;
const reviewButton = $('send-form').querySelector('[type=submit]');
function sendBusy(mode = '') {
  $('send-max').disabled = reviewButton.disabled = !!mode;
  $('send-max').textContent = mode === 'max' ? '…' : 'Max';
  reviewButton.textContent = mode === 'review' ? 'Checking coins…' : 'Review payment';
}

function invalidateSend() {
  sendVersion++;
  maxReview = null;
  sendBusy();
}
$('send-form').addEventListener('input', invalidateSend);

function resetSend(clear = true) {
  invalidateSend();
  $('send-preview').hidden = true;
  $('send-preview').replaceChildren();
  $('send-form').hidden = false;
  if (clear) {
    $('send-form').reset();
    $('send-fiat').hidden = true;
    syncSendContact();
  }
}

async function prepareSend(maximum) {
  if (reviewButton.disabled || $('send-form').hidden) return;
  const token = ++sendVersion;
  const address = balanceAddress;
  const toAddress = $('send-to').value.trim();
  const amountText = $('send-amount').value;
  const current = () => token === sendVersion && address === balanceAddress &&
    !$('send-form').hidden && toAddress === $('send-to').value.trim() && amountText === $('send-amount').value;
  clearError();
  sendBusy(maximum ? 'max' : 'review');
  try {
    if (!toAddress) throw new Error('Enter the recipient address before using MAX.');
    const requested = maximum ? null : kasToSompi(amountText);
    const utxos = await boundedWalletAction(async signal => {
      const state = await kr.getState();
      if (state.locked || state.address !== address || state.network !== 'mainnet') throw new Error('Check the active wallet before sending.');
      const coins = await walletSpendUtxos(state, signal);
      const latest = await kr.getState();
      if (latest.locked || latest.address !== address || latest.network !== state.network || latest.kip22Address !== state.kip22Address) {
        throw new Error('The active wallet changed. Review the payment again.');
      }
      return coins;
    });
    if (!current()) return;
    const amount = requested ?? maximumSpendableSompi(utxos, sendFeeSompi(utxos.length, 1,
      utxos.map(u => u.scriptKind || 'p2pk'), 0, [outputScriptForAddress(toAddress).scriptHex.length / 2]));
    const params = { utxos, toAddress, amountSompi: amount.toString() };
    const { preview } = kr.buildSend(params);
    if (maximum) {
      $('send-amount').value = sompiInputValue(amount);
      $('send-amount').dispatchEvent(new Event('input'));
      maxReview = { binding: preview.binding };
      $('wallet-action-status').textContent = 'Maximum spendable amount filled. Review the network fee before signing.';
      return;
    }
    if (maxReview && maxReview.binding !== preview.binding) {
      throw new Error('The coins or fee changed. Choose Max again or enter a new amount.');
    }
    renderSendPreview(params, preview);
  } catch (error) {
    if (current()) showError(error);
  } finally {
    if (token === sendVersion) sendBusy();
  }
}
$('send-max').onclick = () => prepareSend(true);
$('send-form').onsubmit = ev => { ev.preventDefault(); void prepareSend(false); };

function renderSendPreview(params, preview) {
  const reviewedAt = Date.now();
  const token = sendVersion;
  const address = balanceAddress;
  const unchanged = () => token === sendVersion && address === balanceAddress &&
    $('send-to').value.trim() === params.toAddress && kasToSompi($('send-amount').value).toString() === params.amountSompi;
  const box = $('send-preview');
  box.hidden = false;
  box.innerHTML = '';
  const hero = document.createElement('div');
  hero.className = 'send-review-hero';
  const kicker = document.createElement('span');
  const self = [address, preview.from].some(a => a.toLowerCase() === preview.to.toLowerCase());
  kicker.textContent = self ? 'Moving within this wallet · Mainnet' : 'You are sending · Mainnet';
  const amount = document.createElement('strong');
  amount.textContent = `${sompiInputValue(preview.amountSompi)} KAS`;
  const recipient = document.createElement('code');
  recipient.textContent = preview.to;
  hero.append(kicker, amount, recipient);
  const dl = document.createElement('dl');
  const row = (parent, k, v) => { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; parent.append(dt, dd); };
  row(dl, 'Network fee', `${sompiInputValue(preview.totalFeeSompi)} KAS`);
  if (!self) row(dl, 'Total debit', `${sompiInputValue(preview.totalDebitSompi)} KAS`);
  row(dl, 'Change back', `${sompiInputValue(preview.changeSompi)} KAS`);
  const technical = document.createElement('details');
  technical.className = 'preview-technical';
  const summary = document.createElement('summary');
  summary.textContent = 'Transaction details';
  const technicalList = document.createElement('dl');
  row(technicalList, 'Selected input total', `${sompiInputValue(preview.totalInSompi)} KAS`);
  row(technicalList, 'Wallet address', address);
  row(technicalList, 'Inputs', String(preview.inputs.length));
  if (preview.outputs?.[1]) row(technicalList, 'Change address', preview.outputs[1].address);
  if (preview.foldedDustSompi !== '0') row(technicalList, 'Dust folded into fee', `${preview.foldedDustSompi} sompi`);
  if (preview.feeQuote) row(technicalList, 'Estimated fee floor', feeBasis(preview.feeQuote, preview));
  technical.append(summary, technicalList);
  box.append(hero, dl, technical);
  const confirm = document.createElement('button');
  confirm.className = 'primary';
  confirm.textContent = 'Sign and send';
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  const actions = document.createElement('div');
  actions.className = 'preview-actions';
  actions.append(cancel, confirm);
  box.append(actions);
  cancel.onclick = () => {
    if (cancel.disabled || token !== sendVersion) return;
    resetSend(false);
    $('send-amount').focus();
  };
  $('send-form').hidden = true;
  const contact = contactName(readAddressBook(), preview.to);
  if (contact) {
    const named = document.createElement('span');
    named.className = 'send-review-contact';
    named.textContent = contact;
    hero.append(named);
  }
  const result = document.createElement('p');
  result.setAttribute('role', 'status');
  result.className = 'tx-status';
  result.hidden = true;
  box.insertBefore(result, actions);
  box.tabIndex = -1;
  box.setAttribute('aria-label', 'Review payment');
  box.setAttribute('role', 'region');
  requestAnimationFrame(() => {
    if (token !== sendVersion || box.hidden) return;
    box.focus({ preventScroll: true });
    box.scrollIntoView({ block: 'start', behavior: 'auto' });
  });
  const active = () => token === sendVersion && confirm.isConnected && !box.hidden;
  confirm.onclick = async () => {
    if (confirm.disabled || !active()) return;
    clearError();
    cancel.disabled = confirm.disabled = true;
    result.hidden = false;
    result.textContent = 'Checking your wallet and payment…';
    let signingStarted = false;
    try {
      const intent = {
        origin: globalThis.location.origin,
        fromAddress: preview.from,
        toAddress: preview.to,
        sompi: preview.amountSompi,
      };
      const inputKey = hostedInputKey(preview.inputs);
      dapp.transactionJournal.assertReady();
      dapp.assertTopLevelApproval();
      const txid = await boundedWalletAction((signal, expiresAt) => dapp.transactionJournal.submit({
        accountAddress:balanceAddress,
        intent,
        inputKey,
        // A storage lock can resolve after the UI timeout or a wallet switch.
        // Revoke permission before that late callback could touch the signer.
        sign: async () => {
          assertRecentSpend(reviewedAt, Date.now(), APPROVAL_DECISION_TIMEOUT_MS);
          const assertCurrentBuild = await verifyWalletBuild();
          const state = await kr.getState();
          if (!active() || state.locked || state.network !== 'mainnet' || state.address !== address) {
            throw new Error('The active wallet changed. Review the payment again.');
          }
          const observedAt = Date.now();
          const checked = { ...params, utxos: await walletSpendUtxos(state, signal) };
          return kr.withCurrentWallet(() => {
            assertCurrentBuild();
            if (signal.aborted || Date.now() >= expiresAt || !active() || !unchanged()) {
              throw new Error('The payment review expired or changed. Review it again.');
            }
            dapp.assertTopLevelApproval();
            assertRecentSpend(reviewedAt, Date.now(), APPROVAL_DECISION_TIMEOUT_MS);
            assertRecentSpend(observedAt);
            const rebuiltPreview = kr.buildSend(checked).preview;
            assertSendPreviewUnchanged(preview, rebuiltPreview);
            signingStarted = true;
            result.textContent = 'Signing and submitting to the node…';
            return kr.confirmSend(checked);
          });
        },
      }), 45000);
      if (!active()) return;
      box.replaceChildren();
      finishedTx(box, signingStarted ? 'Payment submitted' : 'Previous transaction recovered', txid);
      const again = document.createElement('button');
      again.type = 'button';
      again.textContent = 'New send';
      again.onclick = () => {
        resetSend();
        paintSendContacts();
        $('send-to').focus();
      };
      box.append(again);
      void loadBalance(address);
      void loadHistory(address, { quiet: true });
    } catch (error) {
      if (!active()) return;
      // Do not turn a lost response into a second signature or a success.
      const uncertain = error?.outcomeUnknown || (error?.walletTimeout && signingStarted);
      const receipt = uncertain || error?.acceptedReceipt;
      if (uncertain) result.dataset.level = 'unknown';
      result.textContent = uncertain
        ? 'Payment outcome unknown. Check Transaction recovery and the explorer before sending again.'
        : error?.acceptedReceipt ? 'An existing receipt matches this payment. Check Transaction recovery.'
        : error.message;
      if (receipt && /^[0-9a-f]{64}$/.test(error.txid)) {
        const link = document.createElement('a');
        setExplorerLink(link, 'transaction', error.txid, 'mainnet');
        link.textContent = 'Check transaction';
        result.append(' ', link);
      }
      cancel.disabled = false;
      cancel.textContent = receipt ? 'Close' : 'Edit';
      if (receipt) {
        kicker.textContent = uncertain ? 'Check payment status' : 'Existing receipt';
        actions.classList.add('single-action');
        cancel.onclick = () => resetSend();
      }
      confirm.textContent = receipt ? 'Check status' : 'Review required';
      if (receipt) confirm.hidden = true;
      if (!receipt) showError(error);
      result.scrollIntoView({ block: 'nearest' });
      void kr.getState().then(state => {
        if (active() && (state.locked || state.address !== address)) void refresh({ state, preserveError: true });
      }).catch(() => {});
    }
  };
}

// ── redeem a covenant ─────────────────────────────────────────────────────────
function paintCovenantScript() {
  const box = $('cov-script-read');
  const described = describeLockingScript($('cov-redeem').value.trim());
  if (!described.present) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren();
  const kind = document.createElement('p');
  kind.className = 'script-readout-kind';
  kind.textContent = described.ok ? described.title : (described.hex ? 'Script is cut off' : 'Unreadable script');
  const ops = document.createElement('p');
  ops.className = 'script-readout-ops';
  ops.textContent = described.displayLine || 'No opcodes read.';
  const witness = document.createElement('p');
  witness.className = 'script-readout-witness';
  if (!described.fitsElement && described.bytes > 520) {
    witness.textContent = `This redeem is ${described.bytes} bytes. It does not fit in one element. This wallet does not spend it.`;
  } else if (described.witness?.sentence) {
    witness.textContent = described.witness.sentence;
  } else {
    witness.textContent = 'This form spends a hashlock or a single signature.';
  }
  box.append(kind, ops, witness);
}

$('cov-redeem').addEventListener('input', paintCovenantScript);
$('cov-kind').onchange = () => { $('cov-preimage-wrap').style.display = $('cov-kind').value === 'hashlock' ? '' : 'none'; };
$('cov-form').addEventListener('input', () => {
  claimVersion++;
  $('cov-preview').replaceChildren();
  $('cov-preview').hidden = true;
});
$('cov-form').onsubmit = async (ev) => {
  const version = ++claimVersion;
  ev.preventDefault();
  clearError();
  try {
    const state = await kr.getState();
    const redeemHex = $('cov-redeem').value.trim();
    const describedRedeem = describeLockingScript(redeemHex);
    if (describedRedeem.bytes > 520) {
      throw new Error('This redeem does not fit in one element. This wallet does not spend it.');
    }
    const kind = $('cov-kind').value;
    const preimageHex = kind === 'hashlock' ? $('cov-preimage').value.trim() : '';
    const toAddress = $('cov-dest').value.trim() || state.address;
    const covenantAddress = kr.covenantAddressFor(redeemHex);
    const utxos = await readSpendUtxos(covenantAddress);
    if (version !== claimVersion || state.address !== balanceAddress) return;
    if (!utxos.length) throw new Error('No coins found at the covenant address. Nothing to redeem.');
    const input = { redeemHex, kind, preimageHex, toAddress, utxos };
    const { preview } = kr.covenantPreview(input);
    paintCovenantScript();
    renderCovPreview(input, preview);
  } catch (e) { showError(e); }
};

function renderCovPreview(input, preview) {
  const reviewedAt = Date.now();
  const version = claimVersion;
  const box = $('cov-preview');
  box.hidden = false;
  box.innerHTML = '';
  const dl = document.createElement('dl');
  const row = (k, v) => { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; dl.append(dt, dd); };
  row('Covenant', preview.covenantAddress);
  row('Kind', preview.kind);
  row('Claiming', `${sompiInputValue(preview.amountSompi)} KAS from ${preview.utxoCount} UTXO(s)`);
  row('Network fee', `${sompiInputValue(preview.feeSompi)} KAS`);
  if (preview.feeQuote) row('Estimated fee floor', feeBasis(preview.feeQuote));
  row('To', preview.to);
  const described = describeLockingScript(input.redeemHex);
  row('Script', described.displayLine || described.title);
  box.append(dl);
  const confirm = document.createElement('button');
  confirm.className = 'primary';
  confirm.textContent = 'Sign and broadcast the claim';
  box.append(confirm);
  confirm.onclick = async () => {
    if (confirm.disabled || !confirm.isConnected || version !== claimVersion || box.hidden) return;
    clearError();
    confirm.disabled = true;
    try {
      const inputKey = hostedInputKey(input.utxos);
      const intent = {
        origin: globalThis.location.origin,
        fromAddress: preview.covenantAddress,
        toAddress: preview.to,
        sompi: preview.amountSompi,
      };
      dapp.transactionJournal.assertReady();
      dapp.assertTopLevelApproval();
      const txid = await dapp.transactionJournal.submit({
        accountAddress:balanceAddress,
        intent,
        inputKey,
        operationType: 'covenant',
        sign: async () => {
          assertRecentSpend(reviewedAt, Date.now(), APPROVAL_DECISION_TIMEOUT_MS);
          const assertCurrentBuild = await verifyWalletBuild();
          const observedAt = Date.now();
          const checked = { ...input, utxos: await readSpendUtxos(preview.covenantAddress) };
          return kr.withCurrentWallet(() => {
            assertCurrentBuild();
            dapp.assertTopLevelApproval();
            assertRecentSpend(reviewedAt, Date.now(), APPROVAL_DECISION_TIMEOUT_MS);
            assertRecentSpend(observedAt);
            if (!confirm.isConnected || box.hidden || claimVersion !== version ||
                !preview.binding || kr.covenantPreview(checked).preview.binding !== preview.binding) {
              throw new Error('The claim changed. Review it again before signing.');
            }
            return kr.covenantRedeem(checked);
          });
        },
      });
      if (!confirm.isConnected || claimVersion !== version) return;
      box.innerHTML = '';
      finishedTx(box, 'Covenant claim submitted', txid);
    } catch (e) { confirm.disabled = !!e?.outcomeUnknown || !!e?.acceptedReceipt; showError(e); }
  };
}

function finishedTx(box, label, txid) {
  const done = document.createElement('div');
  done.className = 'tx-finished';
  const title = document.createElement('strong');
  title.textContent = label;
  const id = document.createElement('code');
  id.textContent = middleTruncate(txid, 12, 10);
  id.title = txid;
  const link = document.createElement('a');
  setExplorerLink(link, 'transaction', txid, 'mainnet'); link.textContent = 'View on the explorer';
  const status = document.createElement('p');
  status.className = 'tx-status';
  status.setAttribute('role', 'status');
  status.textContent = 'Sent to the network. Waiting for it to be accepted.';
  done.append(title, id, status, link);
  box.append(done);
  void trackTxStatus(txid, status);
}

// Track the exact transaction. A node receipt does not prove chain acceptance.
// Stop after two minutes, including suspended tabs and unanswered requests.
async function trackTxStatus(txid, el) {
  const base = publicApiBaseFor('mainnet');
  const end = Date.now() + 120000;
  const read = async (path, signal) => {
    const response = await fetch(base + path, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('Status unavailable');
    return response.json();
  };
  for (let i = 0; i < 40 && el.isConnected; i++) {
    await new Promise(resolve => setTimeout(resolve, i ? 3000 : 1500));
    if (!el.isConnected || Date.now() >= end) break;
    try {
      const status = await boundedWalletAction(async signal => {
        const tx = await read(`/transactions/${encodeURIComponent(txid)}?resolve_previous_outpoints=no`, signal);
        if (!acceptanceStatus(txid, tx)) return null;
        const tip = await read('/info/virtual-chain-blue-score', signal).catch(() => null);
        return acceptanceStatus(txid, tx, tip);
      }, Math.min(8000, end - Date.now()));
      if (!el.isConnected) return;
      el.dataset.level = status ? 'ok' : '';
      el.textContent = status?.text || 'Waiting for verified acceptance.';
      if (status?.advanced) { void refreshAfterTx(); return; }
    } catch {
      el.dataset.level = '';
      el.textContent = 'Checking the latest transaction status…';
    }
  }
  if (el.isConnected) {
    el.dataset.level = '';
    el.textContent = 'Automatic checks ended. See the latest status in the explorer.';
  }
}
async function refreshAfterTx() {
  try { const st = await kr.getState(); if (st.address) await loadBalance(st.address, { quiet: true }); } catch { /* locked */ }
}

// ── activity (public history read from the Kaspa node index) ─────────────────
let historyAddress = '';
let historyLimit = 20;
let historyLoading = false;
let historyToken = 0;
let historyLoadingFor = '';

// L1-G6: one load at a time used to drop the load for a newly opened wallet while an older one
// was still in flight, and the older result then painted under the new address. Each load now
// takes a token; only the newest load for the current address may paint.
async function loadHistory(address, { quiet = false } = {}) {
  if (!address || address !== balanceAddress) return false;
  if (historyLoading && historyLoadingFor === address && quiet) return;
  const token = ++historyToken;
  historyLoading = true;
  historyLoadingFor = address;
  if (historyAddress !== address) historyLimit = 20;
  historyAddress = address;
  const list = $('history-list');
  if (!quiet && !list.querySelector('.activity-row')) {
    list.replaceChildren(historyLoadingRows());
  }
  try {
    const base = publicApiBaseFor('mainnet');
    const limit = historyLimit;
    const { rows, more } = await boundedWalletAction(async signal => {
      const state = await kr.getState();
      if (state.locked || state.address !== address) throw new Error('Wallet changed.');
      const mine = [...new Set([address, state.kip22Address].filter(Boolean))];
      const pages = await Promise.all(mine.map(async coinAddress => {
        const url = `${base}/addresses/${encodeURIComponent(coinAddress)}/full-transactions?limit=${limit}&resolve_previous_outpoints=light`;
        const res = await fetch(url, { signal, cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return parseActivity(await res.text());
      }));
      return { rows: historyRows(pages.flat(), mine), more: pages.some(page => page.length >= limit) };
    });
    if (token !== historyToken || historyAddress !== address) return;
    paintHistory(rows, address, more);
    return true;
  } catch {
    if (token !== historyToken || historyAddress !== address) return;
    $('history-more').hidden = true;
    resetActivityTools(false);
    historyUnavailable(list, address);
    return false;
  } finally {
    if (token === historyToken) { historyLoading = false; historyLoadingFor = ''; }
  }
}

function historyLoadingRows() {
  const wrap = document.createElement('div');
  wrap.className = 'activity-skeleton';
  wrap.setAttribute('aria-label', 'Loading activity');
  for (let i = 0; i < 3; i += 1) {
    const row = document.createElement('span');
    row.className = 'activity-skeleton-row';
    row.setAttribute('aria-hidden', 'true');
    wrap.append(row);
  }
  return wrap;
}

function historyUnavailable(list, address) {
  const box = document.createElement('div');
  box.className = 'empty-panel is-unavailable';
  const title = document.createElement('strong');
  title.textContent = 'Activity could not load';
  const body = document.createElement('p');
  body.textContent = 'Recent transactions could not be verified. Try again or check the explorer.';
  const actions = document.createElement('div');
  actions.className = 'empty-actions';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'chip-button';
  retry.textContent = 'Try again';
  retry.onclick = () => { void loadHistory(address); };
  actions.append(retry, explorerAddressLink(address));
  box.append(title, body, actions);
  list.replaceChildren(box);
}

function explorerAddressLink(address) {
  const link = document.createElement('a');
  link.className = 'chip-button';
  setExplorerLink(link, 'address', address, 'mainnet');
  link.textContent = 'View in explorer';
  return link;
}

const HISTORY_ICONS = {
  in: '<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>',
  out: '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
  self: '<path d="M4 12a8 8 0 0 1 13.7-5.7L20 8"/><path d="M20 4v4h-4"/><path d="M20 12a8 8 0 0 1-13.7 5.7L4 16"/><path d="M4 20v-4h4"/>',
  covenant: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
};
function historyIcon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = HISTORY_ICONS[kind] || HISTORY_ICONS.self;
  return svg;
}
function historyEmpty(list, address) {
  const box = document.createElement('div');
  box.className = 'empty-panel is-empty';
  const title = document.createElement('strong');
  title.textContent = 'No activity yet';
  const body = document.createElement('p');
  body.textContent = 'Payments to and from this address show here once the network accepts them.';
  const actions = document.createElement('div');
  actions.className = 'empty-actions';
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'chip-button is-accent';
  go.textContent = 'Receive KAS';
  go.onclick = () => $('quick-receive').click();
  actions.append(go);
  if (address) actions.append(explorerAddressLink(address));
  box.append(title, body, actions);
  list.append(box);
}

// Search only the current address's loaded public rows. In particular a query
// never becomes a network request or a saved setting on another account.
function resetActivityTools(clear) {
  $('history-tools').hidden = true;
  $('history-toggle').hidden = true;
  $('history-matches').textContent = '';
  $('history-list').hidden = false;
  $('history-list').setAttribute('aria-live', 'polite');
  if (clear) {
    $('history-toggle').setAttribute('aria-expanded', 'false');
    $('history-search').value = '';
    $('history-filter').value = 'all';
  }
}

function hasActivityFilter() {
  return !!$('history-search').value.trim() || $('history-filter').value !== 'all';
}

function filterActivity() {
  if ($('history-tools').hidden) return;
  const query = $('history-search').value.trim().toLowerCase();
  const kind = $('history-filter').value;
  const list = $('history-list');
  const rows = list.querySelectorAll('.history-row');
  const names = new Map(query ? readAddressBook().map(entry => [entry.address, entry.name.toLowerCase()]) : []);
  const active = hasActivityFilter();
  if (active) $('history-toggle').setAttribute('aria-expanded','true');
  list.setAttribute('aria-live', active ? 'off' : 'polite');
  let matches = 0;
  for (const row of rows) {
    const {dir, accepted, covenant, txid, cp} = row.dataset;
    const type = kind === 'all' || kind === dir || (kind === 'pending' && accepted !== '1') ||
      (kind === 'covenant' && covenant === '1');
    const found = !query || txid.includes(query) || cp.toLowerCase().includes(query) ||
      names.get(cp)?.includes(query);
    const hidden = !(type && found);
    if (row.hidden !== hidden) row.hidden = hidden;
    if (!hidden) matches++;
  }
  const report = matches ? matches + ' of ' + rows.length + ' loaded' : 'No matches in loaded activity';
  $('history-matches').textContent = active ? report : '';
  $('history-clear').hidden = !active;
  list.hidden = matches === 0;
}
$('history-search').addEventListener('input', filterActivity);
$('history-filter').addEventListener('change', filterActivity);
$('history-toggle').onclick = () => {
  const opening = $('history-toggle').getAttribute('aria-expanded') !== 'true';
  $('history-toggle').setAttribute('aria-expanded', String(opening));
  if (opening) $('history-search').focus();
  else {
    $('history-search').value = '';
    $('history-filter').value = 'all';
    filterActivity();
  }
};
$('history-clear').onclick = () => {
  $('history-search').value = '';
  $('history-filter').value = 'all';
  filterActivity();
  $('history-search').focus({ preventScroll:true });
};

function paintHistory(rows, address, more) {
  const list = $('history-list');
  list.replaceChildren();
  if (!rows.length) {
    resetActivityTools(true);
    historyEmpty(list, address);
    $('history-more').hidden = true;
    return;
  }
  const book = readAddressBook();
  for (const item of rows) {
    const row = document.createElement('a');
    const net = BigInt(item.netSompi);
    row.className = `activity-row history-row dir-${item.direction}${item.covenant ? ' is-covenant' : ''}${item.accepted ? '' : ' state-pending'}`;
    setExplorerLink(row, 'transaction', item.txid, 'mainnet');
    // walletExtras opens these in an in-app details sheet; a new-tab click still opens the explorer.
    Object.assign(row.dataset, { txid: item.txid, net: item.netSompi, dir: item.direction, time: String(item.timeMs || 0), cp: item.counterparty || '', accepted: item.accepted ? '1' : '0', covenant: item.covenant ? '1' : '0' });
    const icon = document.createElement('span');
    icon.className = 'activity-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.append(historyIcon(item.covenant ? 'covenant' : item.direction));
    const copy = document.createElement('div');
    copy.className = 'activity-copy';
    const title = document.createElement('strong');
    title.textContent = historyTitle(item);
    const detail = document.createElement('small');
    const who = item.counterparty ? (contactName(book, item.counterparty) || middleTruncate(item.counterparty, 10, 5)) : '';
    const when = item.accepted ? (item.timeMs ? shortTime(item.timeMs) : 'Accepted') : 'Pending';
    for (const part of [when, who].filter(Boolean)) {
      const bit = document.createElement('span');
      bit.textContent = part;
      detail.append(bit);
    }
    copy.append(title, detail);
    const side = document.createElement('div');
    side.className = 'activity-side';
    const amount = document.createElement('span');
    amount.className = `activity-amount${net > 0n ? ' is-in' : ''}`;
    amount.textContent = formatKas(net, { sign: true });
    side.append(amount);
    // The pending state is said once, under the title. No second Pending here.
    const chevron = document.createElement('span');
    chevron.className = 'activity-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    row.setAttribute('aria-label', `${historyTitle(item)}, ${formatKas(net, { sign: true })}, ${[when, who].filter(Boolean).join(', ')}. Opens the details.`);
    row.append(icon, copy, side, chevron);
    list.append(row);
  }
  $('history-tools').hidden = rows.length < 2 && !more && !hasActivityFilter();
  $('history-toggle').hidden = $('history-tools').hidden;
  filterActivity();
  $('history-more').hidden = !more || historyLimit >= 500;
  $('history-more').onclick = () => {
    historyLimit = Math.min(500, historyLimit + 30);
    void loadHistory(address);
  };
}

// ── address book (public addresses on this device) ────────────────────────────
function readAddressBook() {
  try { return parseAddressBook(localStorage.getItem(ADDRESS_BOOK_KEY) || '[]'); } catch { return []; }
}
function writeAddressBook(list) {
  localStorage.setItem(ADDRESS_BOOK_KEY, JSON.stringify(list));
}

function paintSendContacts() {
  const book = readAddressBook();
  const chips = $('send-contacts');
  chips.replaceChildren();
  chips.hidden = book.length === 0;
  for (const entry of book) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'contact-chip';
    chip.textContent = entry.name;
    chip.dataset.initial = (entry.name.trim().charAt(0) || 'K').toUpperCase();
    chip.title = entry.address;
    chip.onclick = () => {
      if ($('send-form').hidden) return showError(new Error('Finish or cancel the current payment first.'));
      $('send-to').value = entry.address;
      $('send-to').dispatchEvent(new Event('input', { bubbles: true }));
      $('send-amount').focus({ preventScroll: true });
    };
    chips.append(chip);
  }
  syncSendContact();
}

function syncSendContact() {
  const name = contactName(readAddressBook(), $('send-to').value.trim());
  const hint = $('send-to-contact');
  hint.hidden = !name;
  hint.textContent = name ? `Contact: ${name}` : '';
}
$('send-to').addEventListener('input', syncSendContact);

function renderAddressBook() {
  const list = $('address-book');
  const book = readAddressBook();
  list.replaceChildren();
  if (!book.length) {
    list.append(Object.assign(document.createElement('p'), { className: 'empty-state', textContent: 'No contacts yet.' }));
  }
  for (const entry of book) {
    const row = document.createElement('div');
    row.className = 'settings-row';
    const copy = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = entry.name;
    const address = document.createElement('code');
    address.textContent = middleTruncate(entry.address, 14, 8);
    address.title = entry.address;
    copy.append(name, address);
    const actions = document.createElement('div');
    actions.className = 'settings-row-actions';
    const send = document.createElement('button');
    send.type = 'button';
    send.textContent = 'Send';
    send.onclick = () => {
      activateWalletView('send', { scroll: true });
      if ($('send-form').hidden) return showError(new Error('Finish or cancel the current payment first.'));
      $('send-to').value = entry.address;
      $('send-to').dispatchEvent(new Event('input', { bubbles: true }));
      setTimeout(() => $('send-amount').focus({ preventScroll: true }), 120);
    };
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'ghost';
    remove.textContent = 'Remove';
    remove.onclick = () => {
      writeAddressBook(removeContact(readAddressBook(), entry.address));
      renderAddressBook();
    };
    actions.append(send, remove);
    row.append(copy, actions);
    list.append(row);
  }
  paintSendContacts();
}

$('contact-form').onsubmit = (ev) => {
  ev.preventDefault();
  clearError();
  try {
    writeAddressBook(addContact(readAddressBook(), { name: $('contact-name').value, address: $('contact-address').value }));
    $('contact-name').value = '';
    $('contact-address').value = '';
    renderAddressBook();
    $('wallet-action-status').textContent = 'Contact saved.';
  } catch (error) { showError(error); }
};

// ── connected sites ───────────────────────────────────────────────────────────
// Reads the wallet's own connection record (public origins and timestamps, no key material).
// Disconnect goes through the keyring's revokeConnection, the same call the router uses.
const CONNECTIONS_STORE_KEY = 'covex.connections.v1';

function renderConnectedSites() {
  const list = $('connected-sites');
  let sites = [];
  try { sites = connectedSites(localStorage.getItem(CONNECTIONS_STORE_KEY) || '{}'); } catch { sites = []; }
  list.replaceChildren();
  if (!sites.length) {
    list.append(Object.assign(document.createElement('p'), { className: 'empty-state', textContent: 'No connected apps.' }));
    return;
  }
  for (const site of sites) {
    const row = document.createElement('div');
    row.className = 'settings-row';
    const copy = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = siteLabel(site.origin);
    const when = document.createElement('small');
    when.textContent = site.connectedAt ? `Connected ${shortTime(site.connectedAt)}` : 'Connected';
    copy.append(name, when);
    const disconnect = document.createElement('button');
    disconnect.type = 'button';
    disconnect.className = 'ghost';
    disconnect.textContent = 'Disconnect';
    disconnect.onclick = async () => {
      clearError();
      disconnect.disabled = true;
      try {
        await kr.revokeConnection(site.origin);
        renderConnectedSites();
        $('wallet-action-status').textContent = `${siteLabel(site.origin)} disconnected.`;
      } catch (error) {
        disconnect.disabled = false;
        showError(error);
      }
    };
    row.append(copy, disconnect);
    list.append(row);
  }
}

// ── coins and build info ──────────────────────────────────────────────────────
async function loadCoinCount() {
  const request = ++coinVersion;
  const address = balanceAddress;
  const current = () => request === coinVersion && address === balanceAddress;
  $('coin-count').textContent = 'Checking…';
  $('combine-coins').disabled = true;
  try {
    const state = await kr.getState();
    if (!current()) return;
    if (state.locked || !address || state.address !== address) throw new Error('Wallet changed.');
    const utxos = await walletSpendUtxos(state);
    if (!current()) return;
    $('coin-count').textContent = utxos.length === 1 ? '1 coin' : String(utxos.length) + ' coins';
    $('combine-coins').disabled = utxos.length < 2;
  } catch {
    if (current()) $('coin-count').textContent = 'Unavailable';
  }
}

$('combine-coins').onclick = async () => {
  clearError();
  try {
    const state = await kr.getState();
    activateWalletView('send', { scroll: true });
    if ($('send-form').hidden) throw new Error('Finish or cancel the current payment first.');
    if (state.locked || state.address !== balanceAddress) throw new Error('The active wallet changed.');
    $('send-to').value = state.address;
    $('send-to').dispatchEvent(new Event('input', { bubbles: true }));
    $('send-max').click();
  } catch (error) { showError(error); }
};

// Display the identity embedded in this executing app. A fresh metadata
// response alone cannot identify the bytes in an already-open window.
$('wallet-build').textContent = walletBuild.release ? walletBuild.shell_hash : 'Local preview';
if (walletBuild.release) {
  void verifyWalletBuild().catch(() => {
    $('wallet-build').textContent = 'Reload to verify';
    // Setup can be open before the settings panel with the build stamp is available.
    const notice = $('setup-build-status');
    if (notice) {
      notice.classList.add('warn');
      notice.textContent = 'We could not verify this wallet version. Reload this page to check again before entering wallet information.';
    }
  });
}

// ── settings ──────────────────────────────────────────────────────────────────
function syncAutolockSelect(minutes) {
  const select = $('set-autolock');
  const value = String(Number(minutes) || 0);
  if (![...select.options].some((option) => option.value === value)) {
    const option = document.createElement('option');
    option.value = value;
    const n = Number(value);
    option.textContent = n === 1 ? '1 minute' : `${n} minutes`;
    select.append(option);
  }
  select.value = value;
}

$('settings-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  const status = $('settings-status');
  status.hidden = true;
  status.textContent = '';
  try {
    const settings = await kr.setSettings({ autoLockMinutes: Number($('set-autolock').value) });
    await refresh();
    status.textContent = settings.autoLockMinutes === 0
      ? 'Security settings saved. Automatic locking is off.'
      : `Security settings saved. This wallet will lock after ${settings.autoLockMinutes} minute${settings.autoLockMinutes === 1 ? '' : 's'} without wallet activity.`;
    status.hidden = false;
  } catch (e) { showError(e); }
};
$('set-autolock').addEventListener('change', () => {
  $('settings-status').hidden = true;
  $('settings-status').textContent = '';
  $('settings-form').requestSubmit();
});

// a site that sent the person here to connect adds request parameters to this
// address. Keep the home screen out of the way from the first paint (connect.js decides for real).
markRequestModeEarly(window);

// ── dapp connection (wallet.covex.studio as a connectable wallet) ─────────────
// Turned on only when this page was OPENED BY another window: a user who simply visits their
// wallet gets the wallet, unchanged. When Covex opens it, the same page also answers provider
// calls and shows the approval card. See connect.js for the protocol and the boundary.
accountActions = createAccountActions({
  roster,
  keyring: kr,
  maxWallets: MAX_WALLETS,
  snapshotCurrentWallet,
  activateSetupTab: (tab) => activateSetupTab(tab),
  refresh: (opts) => refresh(opts),
  pendingList: () => (dapp && dapp.pendingList ? dapp.pendingList() : []),
  cancelPending: () => dapp?.cancelPendingForWalletChange(),
  showError,
  clearError,
});
dapp = startConnectSurface({ keyring: kr, refresh, accounts: accountActions });
try { mountAppearance(document); } catch { /* appearance is optional */ }
try {
  mountWalletExtras({
    apiBase: publicApiBaseFor('mainnet'),
    readAddressBook,
    saveAddressBook: (list) => { writeAddressBook(list); renderAddressBook(); paintSendContacts(); },
    openView: (view) => activateWalletView(view, { scroll: true }),
    syncSendContact,
    showError,
    clearError,
  });
} catch { /* the extras are optional */ }

// `storage` fires only in the other same-origin tabs. If one wallet tab deliberately replaces
// or removes the encrypted vault, every other unlocked tab must drop its old in-memory seed
// immediately. Otherwise it could keep showing and signing for an account that is no longer the
// wallet this origin will restore after a reload.
window.addEventListener('storage', (event) => {
  if (event.storageArea !== localStorage) return;
  if (event.key === HOSTED_SEND_JOURNAL_KEY) {
    void dapp.transactionJournal.sync().catch(() => {});
    return;
  }
  if (event.key === UNLOCK_SESSION_KEY) {
    if (event.newValue === null) {
      dapp.cancelPendingForWalletChange();
      kr.lock();
      void refresh({ focusScreen: 'locked', preserveError: true });
    }
    return;
  }
  if (event.key === CONNECTIONS_STORE_KEY) {
    renderConnectedSites();
    return;
  }
  if (event.key === ADDRESS_BOOK_KEY) {
    renderAddressBook();
    return;
  }
  if (event.key === ROSTER_STORE_KEY) {
    void kr.getState().then((state) => renderRoster(state)).catch(() => {});
    return;
  }
  if (event.key !== VAULT_STORE_KEY && event.key !== null) return;
  dapp.cancelPendingForWalletChange();
  kr.lock();
  void refresh({ focusScreen: 'locked', preserveError: true });
});

window.addEventListener('focus', () => { void enforceAutoLock(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void enforceAutoLock();
});
window.addEventListener('pageshow', () => { void enforceAutoLock(); });

// PWA: register the service worker (install + offline shell). Best-effort.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

function activateSetupTab(name) {
  const create = name === 'create';
  $('setup-tab-create').classList.toggle('is-active', create);
  $('setup-tab-restore').classList.toggle('is-active', !create);
  $('setup-tab-create').setAttribute('aria-selected', String(create));
  $('setup-tab-restore').setAttribute('aria-selected', String(!create));
  $('setup-tab-create').tabIndex = create ? 0 : -1;
  $('setup-tab-restore').tabIndex = create ? -1 : 0;
  $('setup-create').hidden = !create;
  $('setup-restore').hidden = create;
  // The page title follows the tab, so Restore existing is not headed New wallet.
  const heading = $('fresh-heading');
  if (heading) heading.textContent = create ? 'New wallet' : 'Restore wallet';
}
$('setup-tab-create').onclick = () => activateSetupTab('create');
$('setup-tab-restore').onclick = () => activateSetupTab('restore');
for (const tab of ['create', 'restore']) {
  $('setup-tab-' + tab).onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'create' : event.key === 'End' ? 'restore' : tab === 'create' ? 'restore' : 'create';
    activateSetupTab(next);
    $('setup-tab-' + next).focus();
  };
}

async function bootWallet() {
  try {
    await roster.migrateFromSingleVault();
    await roster.restoreIfEmpty();
  } catch (error) { showError(error); }
  await refresh();
}
void bootWallet();

// the wallet name in the toolbar opens the Wallets list, so switching is one tap.
document.getElementById('wallet-switch')?.addEventListener('click', () => {
  activateWalletView('tools');
  setTimeout(() => document.getElementById('saved-wallets-heading')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 30);
});

// Fold pass: after scrolling stops on phone, no edge of the scroll area falls in the middle of an element.
mountWalletFold();
