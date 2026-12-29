/* global chrome */
// popup.js - the popup's view logic. The worker owns every decision; this file renders
// state, collects input, and relays. Money-copy rule: every number the user must see
// before a signature exists is shown on the preview, in KAS and in sompi.

import { feeBasis } from '../../../frontend/src/wallet/core/feeMass.js';
import { setExplorerLink } from '../../../frontend/src/wallet/core/explorer.js';
import { POPUP_MESSAGES, makeRequest } from '../../../frontend/src/wallet/ext/messages.js';
import { messageOptions } from '../../../frontend/src/wallet/core/signMessage.js';
import { APPROVAL_STORE_KEY, approvalRemainingMs } from '../../../frontend/src/wallet/ext/approvalContract.js';
import { fetchAddressBalanceSompi, readSpendUtxos, addressFromScriptHex } from '../../../frontend/src/wallet/core/index.js';
import { sighashWords } from '../../../frontend/src/wallet/core/sighash.js';
import { parseSafeJsonTx } from '../../../frontend/src/wallet/ext/signPskt.js';

const app = document.getElementById('app');
const errorEl = document.getElementById('error');
const $ = (id) => document.getElementById(id);
let deadlineTicker = null;
let revision = 0;
let readVersion = 0;
let displayedAccount = '';
let displayedQueue = '';
let displayedOperations = '';
// Only the first unlocked review of an id can be approved in this popup.
// A passive refresh must never silently rebind an open card to another account.
const reviewed = new Map();

async function boundedReply(operation, message, ms = 10000) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function refreshSpend(params, address) {
  const observedAt = Date.now();
  const utxos = await readSpendUtxos(address);
  if (!utxos.length) throw new Error('The reviewed coins are no longer available. Review the transaction again.');
  return { ...params, utxos, observedAt };
}

function readState() {
  return boundedReply(call(POPUP_MESSAGES.GET_STATE, {}), 'Wallet status is unavailable. Reopen the wallet before continuing.');
}

function accountOf(state) {
  return JSON.stringify([state.hasVault, state.locked, state.address, state.network]);
}

function currentRequests(state) {
  return (state.pending || []).filter(item => item.interrupted || approvalRemainingMs(item.expiresAt) > 0);
}

let nextId = 1;
async function call(type, payload) {
  const request = makeRequest(type, payload, `popup-${nextId++}`);
  let res;
  try { res = await chrome.runtime.sendMessage(request); }
  catch { res = null; }
  if (!res || res.id !== request.id || typeof res.ok !== 'boolean') {
    if ([POPUP_MESSAGES.CONFIRM_PENDING_SEND, POPUP_MESSAGES.CONFIRM_MESSAGE,
      POPUP_MESSAGES.CONFIRM_PSKT, POPUP_MESSAGES.APPROVE_CONNECT].includes(type)) {
      throw new Error('The approval outcome is unknown. Check the wallet and the requesting app before trying again.');
    }
    throw new Error('No matching response from the wallet. Reopen it to check the latest state.');
  }
  if (!res.ok) throw new Error(res.error || 'The wallet could not complete this request.');
  return res.result;
}

function showError(e) {
  errorEl.textContent = String(e?.message || e);
  errorEl.hidden = false;
  if (!$('pending').hidden) errorEl.scrollIntoView({ block: 'nearest' });
}
function clearError() { errorEl.hidden = true; }

function kasToSompi(text) {
  // Exact decimal -> sompi without floats: "1.23" -> 123000000n. Refuses >8 decimals.
  const s = String(text ?? '').trim();
  if (!/^\d+(\.\d{1,8})?$/.test(s)) throw new Error('Amount must be a plain KAS number with at most 8 decimals.');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * 100000000n + BigInt((frac + '00000000').slice(0, 8));
}

function exactKas(sompi, withSompi = true) {
  const amount = BigInt(String(sompi));
  const sign = amount < 0n ? '-' : '';
  const positive = amount < 0n ? -amount : amount;
  const fraction = String(positive % 100000000n).padStart(8, '0').replace(/0+$/, '');
  return `${sign}${positive / 100000000n}${fraction ? `.${fraction}` : ''} KAS` + (withSompi ? ` (${amount} sompi)` : '');
}

function add(parent, tag, content, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  parent.append(node);
  return node;
}

function detailLine(parent, label, value, code = false) {
  const line = add(parent, 'div', undefined, 'review-line');
  add(line, 'span', label);
  add(line, code ? 'code' : 'strong', value);
}

function showTransaction(detail, { summary, digests }, payload) {
  // The worker is authoritative for the amounts, requested signatures and
  // digests. Decode the queued input locks with the same parser for display.
  const { inputs } = parseSafeJsonTx(payload.txJsonString);
  const isScript = hex => /^aa20[0-9a-f]{64}87$/i.test(hex);
  const custom = inputs.some(i => i.covenantId || isScript(i.prevSpkHex)) ||
    summary.outputs.some(o => o.covenant || isScript(o.scriptHex));
  if (custom) {
    add(detail, 'p', 'Script conditions apply. This wallet cannot verify the contract rules. Check when funds can be spent before signing.', 'warn');
  }
  const totals = add(detail, 'div', undefined, 'review-total');
  detailLine(totals, 'Total input', exactKas(summary.totalInSompi));
  detailLine(totals, 'Total output', exactKas(summary.totalOutSompi));
  detailLine(totals, 'Network fee', exactKas(summary.feeSompi));
  if (summary.feeQuote) detailLine(totals, 'Estimated fee floor', feeBasis(summary.feeQuote));
  add(detail, 'p', 'Totals use amounts from the app for all inputs. Check the original coins. The app can use your signature to submit this transaction.', 'muted');
  add(detail, 'h3', 'Recipients');
  summary.outputs.forEach((output, index) => {
    const recipient = add(detail, 'div', undefined, 'review-output');
    const address = addressFromScriptHex(output.scriptHex);
    const kind = output.covenant ? 'Covenant' : isScript(output.scriptHex) ? 'Script hash' : 'Recipient';
    detailLine(recipient, `Output ${index + 1}`, exactKas(output.valueSompi));
    if (address) detailLine(recipient, kind, address, true);
    else add(recipient, 'p', 'Unrecognized recipient. Check the output script below.', 'warn');
  });
  add(detail, 'h3', 'Signature coverage');
  detailLine(detail, `Inputs to sign (${digests.length} of ${summary.inputCount})`, summary.signingInputs.map(index => index + 1).join(', '));
  for (const digest of digests) {
    const scope = sighashWords(digest.sighashType, { inputIndex:digest.index, outputCount:summary.outputCount });
    const scheme = digest.scheme === 'ecdsa' ? 'ECDSA' : 'Schnorr';
    detailLine(detail, `Input ${digest.index + 1} · ${scheme} · ${scope.name.toUpperCase()}`, exactKas(inputs[digest.index].amountSompi));
    add(detail, 'p', scope.text, scope.type === 1 ? 'muted' : 'warn');
  }
  const raw = add(detail, 'details');
  add(raw, 'summary', 'Scripts and signature digests');
  inputs.forEach((input, i) => {
    detailLine(raw, `Input ${i + 1} lock`, input.prevSpkHex, true);
    if (input.covenantId) detailLine(raw, 'Covenant ID', input.covenantId, true);
  });
  summary.outputs.forEach((output, i) => {
    detailLine(raw, `Output ${i + 1} script`, output.scriptHex, true);
    if (output.covenant) {
      detailLine(raw, 'Covenant ID', output.covenant.covenantId, true);
      detailLine(raw, 'Authorizing input', output.covenant.authorizingInput + 1);
    }
  });
  for (const digest of digests) detailLine(raw, `Input ${digest.index + 1} digest`, digest.sighashHex, true);
}

// ── screens ─────────────────────────────────────────────────────────────────
async function refresh(passive = false) {
  if (passive && (!displayedAccount || app.dataset.screen === 'reveal')) return;
  const version = ++readVersion;
  if (!passive) clearError();
  try {
    const state = await readState();
    if (version !== readVersion || (passive && app.dataset.screen === 'reveal')) return;
    const items = currentRequests(state);
    const queue = JSON.stringify(items);
    for (const id of reviewed.keys()) {
      if (!items.some(item => item.id === id)) reviewed.delete(id);
    }
    const operations = JSON.stringify((state.walletOperations || []).map(({id, state}) => [id, state]));
    const account = accountOf(state);
    const changed = account !== displayedAccount;
    if (!passive || changed || queue !== displayedQueue) {
      displayedQueue = queue;
      revision++;
      renderPending(items, state);
    }
    if (!passive || changed || operations !== displayedOperations) {
      displayedOperations = operations;
      renderWalletOperations(state.walletOperations || [], state.hasUnresolvedPayment);
    }
    if (passive && !changed) return;
    if (changed && displayedAccount) {
      claimVersion++;
      $('send-form').reset();
      $('covenant-form').reset();
      $('cov-preimage-wrap').style.display = '';
      for (const id of ['send-preview', 'cov-preview']) {
        const preview = $(id);
        if (preview) { preview.replaceChildren(); preview.hidden = true; }
      }
    }
    displayedAccount = account;
    if (!state.hasVault) app.dataset.screen = 'fresh';
    else if (state.locked) app.dataset.screen = 'locked';
    else {
      app.dataset.screen = 'wallet';
      $('address').textContent = state.address;
      $('set-autolock').value = state.settings.autoLockMinutes;
      loadBalance(state.address);
    }
  } catch (e) {
    if (version !== readVersion) return;
    displayedQueue = '';
    revision++;
    renderPending([], {});
    $('review-updates').textContent = 'Wallet status unavailable';
    showError(e);
  }
}

// A persisted queue change wakes an already-open popup, including a mobile
// tab. No request data is read from the change event. Always consult the
// worker, which can mark a previously live item interrupted after a restart.
let scheduled = false;
function checkQueue() {
  if (document.hidden || scheduled) return;
  scheduled = true;
  queueMicrotask(() => { scheduled = false; void refresh(true); });
}
window.addEventListener('focus', checkQueue);
window.addEventListener('pageshow', checkQueue);
document.addEventListener('visibilitychange', checkQueue);
chrome.storage?.onChanged?.addListener((changes, area) => {
  if ((area === 'local' && Object.hasOwn(changes, APPROVAL_STORE_KEY)) ||
      (area === 'session' && Object.hasOwn(changes, 'covex.lastLocked'))) checkQueue();
});

async function loadBalance(address) {
  const version = displayedAccount;
  $('balance').textContent = '…';
  try {
    const sompi = await fetchAddressBalanceSompi(address, 'mainnet');
    if (version === displayedAccount) $('balance').textContent = exactKas(sompi, false);
  } catch {
    if (version === displayedAccount) $('balance').textContent = 'Unavailable (node unreachable)';
  }
}

function renderPending(items, state) {
  if (deadlineTicker) clearInterval(deadlineTicker);
  deadlineTicker = null;
  const box = $('pending');
  const status = $('review-updates');
  const hadFocus = box.contains(document.activeElement);
  status.textContent = items.length > 1 ? `${items.length} requests to review` :
    items.length === 1 ? 'One request to review' : hadFocus ? 'No requests waiting' : '';
  box.innerHTML = '';
  box.hidden = items.length === 0;
  // A disappearing card must not transfer focus to a different approval.
  if (hadFocus) status.focus();
  // Render the complete queue and start deadlines before any preview can
  // finish. Late answers can only update their own still-mounted card.
  const version = revision;
  for (const [position, item] of items.entries()) {
    const div = document.createElement('div');
    const h = document.createElement('h2');
    h.textContent = item.kind === 'connect' ? 'Connection request' : item.kind === 'send' ? 'Send request' : item.kind === 'signMessage' ? 'Sign a message' : 'Signing request';
    const o = document.createElement('div');
    o.className = 'origin';
    o.textContent = item.origin;
    const deadline = document.createElement('div');
    deadline.className = 'small approval-deadline';
    deadline.dataset.expiresAt = String(item.expiresAt);
    h.id = 'request-title-' + position;
    o.id = 'request-origin-' + position;
    div.setAttribute('role', 'group');
    div.setAttribute('aria-labelledby', h.id + ' ' + o.id);
    div.append(h, o, deadline);

    const row = document.createElement('div');
    row.className = 'row';
    const yes = document.createElement('button');
    yes.className = 'primary';
    yes.textContent = 'Approve';
    const no = document.createElement('button');
    no.textContent = 'Decline';
    row.append(yes, no);
    const active = () => version === revision && div.isConnected && !no.disabled;
    const decline = () => {
      if (!active()) return;
      no.disabled = yes.disabled = true;
      boundedReply(settle(item, false), 'Decline was not confirmed. Reopen the wallet to check this request.')
        .catch(error => {
          if (!div.isConnected) return;
          no.disabled = false;
          showError(error);
        });
    };
    no.onclick = decline;

    // Snapshot the account and exact payload displayed on this card.
    // The worker still independently checks the grant, deadline and digests.
    const expected = JSON.stringify(item);
    const confirm = async (action, prepare) => {
      if (!active() || yes.disabled) return;
      yes.disabled = true;
      try {
        const checked = prepare ? await prepare() : undefined;
        if (!active()) return;
        const current = await readState();
        if (!active()) return;
        const same = currentRequests(current).some(candidate => JSON.stringify(candidate) === expected);
        if (!same || current.locked || current.network !== 'mainnet' || accountOf(current) !== accountOf(state)) {
          checkQueue();
          throw new Error('The active wallet account or request changed. Review the current request again.');
        }
        no.disabled = true;
        await boundedReply(action(checked), 'The decision was sent but its result is unknown. Check the wallet before trying again.', 30000);
      } catch (error) {
        if (div.isConnected) {
          // A lost response after dispatch cannot prove approval failed.
          // Keep the decision disabled until the worker reports a new state.
          yes.textContent = no.disabled ? 'Check wallet status' : 'Review required';
        }
        showError(error);
      }
    };

    if (item.interrupted) {
      div.classList.add('interrupted');
      const recoveredSend = item.sendOperation;
      deadline.textContent = recoveredSend
        ? recoveredSend.state === 'accepted'
          ? 'The payment was accepted after the wallet background restarted.'
          : recoveredSend.state === 'unknown'
            ? 'The payment outcome is unknown. Do not create another payment until you check this transaction.'
            : 'Open transaction status to review this earlier payment. Nothing will be sent automatically.'
        : 'The browser restarted the wallet background. This request cannot be approved or signed.';
      const detail = document.createElement('p');
      detail.className = 'small';
      detail.textContent = recoveredSend
        ? `Transaction: ${recoveredSend.txid}`
        : 'Dismiss it, return to the site, and start the request again.';
      if (recoveredSend) {
        const explorer = document.createElement('a');
        setExplorerLink(explorer, 'transaction', recoveredSend.txid, 'mainnet');
        explorer.textContent = 'Check this transaction on the explorer';
        div.append(explorer);
      }
      yes.textContent = 'Approval unavailable';
      yes.disabled = true;
      no.textContent = 'Dismiss';
      div.append(detail, row);
      box.append(div);
      continue;
    }

    if (state.locked || !state.hasVault || !state.address) {
      add(div, 'p', state.hasVault ? 'Unlock below to review this request.' : 'Set up the wallet below to review this request.', 'warn');
      yes.disabled = true;
      yes.textContent = 'Review locked';
      div.append(row);
      box.append(div);
      continue;
    }
    const account = accountOf(state);
    const original = reviewed.get(item.id);
    if (original && (original.account !== account || original.expected !== expected)) {
      add(div, 'p', 'The active wallet or request changed. Decline and restart from the requesting app.', 'error')
        .setAttribute('role', 'alert');
      yes.disabled = true;
      yes.textContent = 'Review required';
      div.append(row);
      box.append(div);
      continue;
    }
    reviewed.set(item.id, { account, expected });
    const identity = add(div, 'details', undefined, 'account');
    add(identity, 'summary', `Account ${state.address.slice(0, 12)}…${state.address.slice(-8)}`);
    add(identity, 'code', state.address);
    if (item.kind === 'connect') {
      add(div, 'p', 'Share this address with the requesting app. Each signature or payment requires your separate approval.');
      yes.textContent = 'Connect';
    }
    if (item.kind === 'signPskt') {
      // The worker computes the digest and summary from the queued transaction. The
      // user sees every output and the fee before a signing control becomes enabled.
      yes.disabled = true;
      const detail = document.createElement('div');
      detail.className = 'small';
      detail.textContent = 'Inspecting transaction…';
      yes.textContent = 'Sign reviewed transaction';
      div.append(detail, row);
      box.append(div);
      boundedReply(call(POPUP_MESSAGES.PREVIEW_PSKT, { id: item.id }), 'Transaction review timed out. Decline and retry.').then(preview => {
        if (!active()) return;
        detail.textContent = '';
        const { summary, digests } = preview;
        showTransaction(detail, preview, item.payload);
        if (BigInt(summary.feeSompi) < 0n) throw new Error('Outputs exceed inputs. This transaction cannot be signed.');
        yes.disabled = false;
        yes.onclick = () => confirm(() => call(POPUP_MESSAGES.CONFIRM_PSKT, { id: item.id, expectedDigests: digests }).then(() => refresh()));
      }).catch(e => {
        if (!active()) return;
        detail.replaceChildren();
        add(detail, 'p', `Signing unavailable. ${e.message}`, 'error').setAttribute('role', 'alert');
        yes.textContent = 'Unavailable';
      });
      continue;
    }
    if (item.kind === 'signMessage') {
      const detail = document.createElement('div');
      detail.className = 'small';
      const options = messageOptions(item.payload.options);
      detailLine(detail, 'Message to sign in full', item.payload.message, true);
      detailLine(detail, 'Signature', [options.scheme.toUpperCase(), options.hash.toUpperCase(), options.encoding].join(' · '));
      if (options.hash !== 'personal') add(detail, 'p', 'This signature can be used by a contract. Check what it authorizes.', 'warn');
      div.append(detail, row);
      yes.textContent = 'Sign this message';
      yes.onclick = () => confirm(() => call(POPUP_MESSAGES.CONFIRM_MESSAGE, { id: item.id }).then(() => refresh()));
      box.append(div);
      continue;
    }
    if (item.kind === 'send') {
      // FEE DISCLOSURE BEFORE ANY SIGNATURE (non-negotiable 5): the dapp asked for a
      // send; the popup builds the preview and shows amount + fee + change HERE, before
      // Approve is even clickable. A page can never reach a signature without this card.
      yes.disabled = true;
      const detail = document.createElement('div');
      detail.className = 'small';
      detail.textContent = 'Preparing preview…';
      yes.textContent = 'Sign and broadcast';
      div.append(detail);
      boundedReply(readSpendUtxos(state.address), 'Payment lookup expired.').then(async utxos => {
        if (!active()) return;
        const params = {
          utxos,
          toAddress: item.payload.toAddress,
          amountSompi: item.payload.sompi,
        };
        const { preview, reviewId } = await boundedReply(call(POPUP_MESSAGES.BUILD_SEND, {...params, approvalId:item.id}), 'Payment preview expired.');
        if (!active()) return;
        const current = await readState();
        if (!active()) return;
        if (current.locked || current.address !== state.address || current.network !== state.network ||
            !current.pending?.some(p => p.id === item.id && !p.interrupted)) {
          throw new Error('The active wallet or request changed');
        }
        detail.textContent = '';
        detailLine(detail, 'Amount', exactKas(preview.amountSompi));
        detailLine(detail, 'Recipient', preview.to, true);
        detailLine(detail, 'Network fee', exactKas(preview.totalFeeSompi));
        if (preview.feeQuote) detailLine(detail, 'Estimated fee floor', feeBasis(preview.feeQuote, preview));
        detailLine(detail, 'Change back', exactKas(preview.changeSompi));
        if (preview.foldedDustSompi !== '0') detailLine(detail, 'Dust folded into fee', exactKas(preview.foldedDustSompi));
        yes.disabled = false;
        yes.onclick = () => confirm(
          checked => settleSend(item, checked),
          () => refreshSpend({...params,reviewId}, state.address),
        );
      }).catch(e => {
        if (!active()) return;
        detail.className = 'error';
        detail.setAttribute('role', 'alert');
        yes.textContent = 'Unavailable';
        detail.textContent = `Cannot prepare this send: ${e.message}. You can only decline.`;
      });
    } else {
      yes.onclick = () => confirm(() => settle(item, true));
    }

    div.append(row);
    box.append(div);
  }
  const updateDeadlines = () => {
    let expired = false;
    for (const el of box.querySelectorAll('.approval-deadline[data-expires-at]')) {
      if (el.closest('.interrupted')) continue;
      const remaining = approvalRemainingMs(Number(el.dataset.expiresAt));
      if (remaining <= 0) {
        el.parentElement.querySelector('.primary').disabled = true;
        el.textContent = 'Expired. Refreshing approval requests…';
        expired = true;
      } else {
        const secs = Math.ceil(remaining / 1000);
        el.textContent = secs > 120
          ? `Approval expires in ${Math.ceil(secs / 60)} minutes.`
          : `Approval expires in ${secs} seconds.`;
      }
    }
    if (expired) {
      clearInterval(deadlineTicker);
      deadlineTicker = null;
      refresh();
    }
  };
  if (items.some((item) => !item.interrupted)) deadlineTicker = setInterval(updateDeadlines, 1000);
  updateDeadlines();
}

function renderWalletOperations(items, hasUnresolvedPayment) {
  const box = $('wallet-activity');
  box.innerHTML = '';
  box.hidden = items.length === 0 && !hasUnresolvedPayment;
  if (hasUnresolvedPayment) {
    add(box, 'p', 'A payment needs a status check. Unlock the original wallet before sending again.', 'warn');
  }
  if (items.length === 0) return;
  const title = document.createElement('h2');
  title.textContent = 'Transaction status';
  box.append(title);
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'wallet-operation';
    card.dataset.state = item.state;
    if (item.state === 'unknown') card.setAttribute('role', 'alert');
    const heading = document.createElement('h3');
    const action = item.kind === 'covenant-redeem'
      ? 'Covenant redeem'
      : item.kind === 'dapp-send' ? 'Site send' : 'Send';
    const stateLabel = item.state === 'accepted' ? 'accepted'
      : item.state === 'unknown' ? 'outcome unknown'
        : item.state === 'rejected' ? 'rejected' : item.state === 'interrupted' ? 'not submitted' : 'in progress';
    heading.textContent = `${action}: ${stateLabel}`;
    const detail = document.createElement('p');
    detail.className = 'small';
    detail.textContent = item.state === 'accepted'
      ? 'The node accepted this transaction. Keep this receipt until you have checked it.'
      : item.state === 'unknown'
        ? 'Do not repeat this payment. Checking status shares only the transaction ID with the public Kaspa index. A missing entry does not prove failure.'
        : item.state === 'rejected'
          ? (item.error || 'The node rejected this transaction.')
          : item.state === 'interrupted'
            ? 'The payment stopped before submission. You can clear this receipt and review a new payment.'
            : 'Waiting for a response. Do not create another payment.';
    const txid = document.createElement('code');
    txid.className = 'txid';
    txid.textContent = item.txid;
    const row = document.createElement('div');
    row.className = 'row';
    const explorer = document.createElement('a');
    setExplorerLink(explorer, 'transaction', item.txid, 'mainnet');
    explorer.textContent = 'Check on explorer';
    row.append(explorer);
    if (!['signed', 'broadcasting'].includes(item.state)) {
      const needsLookup = item.state === 'unknown';
      const dismiss = document.createElement('button');
      dismiss.className = 'ghost';
      dismiss.textContent = needsLookup ? 'Check status' : 'I checked - clear receipt';
      dismiss.onclick = async () => {
        dismiss.disabled = true;
        try {
          await call(needsLookup ? POPUP_MESSAGES.CHECK_SEND_OPERATION : POPUP_MESSAGES.DISMISS_SEND_OPERATION, { id: item.id });
          await refresh();
        } catch (error) {
          dismiss.disabled = false;
          showError(error);
        }
      };
      row.append(dismiss);
    }
    card.append(heading);
    if (item.unassigned) add(card, 'p', 'Older receipt. The original account was not recorded.', 'warn');
    if (item.kind === 'dapp-send') {
      const origin = document.createElement('p');
      origin.className = 'small';
      origin.textContent = `Requested by ${item.origin}`;
      card.append(origin);
    }
    card.append(detail, txid, row);
    box.append(card);
  }
}

async function settle(item, approved) {
  clearError();
  if (!approved) {
    await call(POPUP_MESSAGES.CANCEL_APPROVAL, { id: item.id });
  } else if (item.kind === 'connect') {
    await call(POPUP_MESSAGES.APPROVE_CONNECT, { id: item.id, approved });
  } else {
    // Only decline is routed generically. Transaction and message approvals have
    // dedicated worker operations that sign the exact queued request.
    await call(POPUP_MESSAGES.APPROVE_SIGN, { id: item.id, approved: false });
  }
  refresh();
}

async function settleSend(item, params) {
  clearError();
  // The worker signs, stores a public receipt, submits the signed body once, and
  // settles the page as one recoverable operation. Popup closure cannot split those steps.
  await call(POPUP_MESSAGES.CONFIRM_PENDING_SEND, { id: item.id, params });
  refresh();
}

// ── create / import / reveal ────────────────────────────────────────────────
$('create-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const { mnemonic } = await call(POPUP_MESSAGES.CREATE_WALLET, { passphrase: $('create-pass').value });
    const list = $('reveal-words');
    list.innerHTML = '';
    for (const w of mnemonic.split(' ')) {
      const li = document.createElement('li');
      li.textContent = w;
      list.append(li);
    }
    app.dataset.screen = 'reveal';
  } catch (e) { showError(e); }
};

$('reveal-ack').onchange = (ev) => { $('reveal-done').disabled = !ev.target.checked; };
$('reveal-done').onclick = () => {
  $('reveal-words').innerHTML = ''; // the words leave the DOM the moment the user moves on
  refresh();
};

$('import-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    await call(POPUP_MESSAGES.IMPORT_WALLET, { mnemonic: $('import-mnemonic').value, passphrase: $('import-pass').value });
    $('import-mnemonic').value = '';
    refresh();
  } catch (e) { showError(e); }
};

// ── lock / unlock ───────────────────────────────────────────────────────────
$('unlock-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    await call(POPUP_MESSAGES.UNLOCK, { passphrase: $('unlock-pass').value });
    $('unlock-pass').value = '';
    refresh();
  } catch (e) { showError(e); }
};
$('lock-now').onclick = async () => { await call(POPUP_MESSAGES.LOCK, {}); refresh(); };

$('copy-addr').onclick = async () => {
  await navigator.clipboard.writeText($('address').textContent);
  $('copy-addr').textContent = 'Copied';
  setTimeout(() => { $('copy-addr').textContent = 'Copy'; }, 1200);
};

// ── send (wallet-initiated) ─────────────────────────────────────────────────
$('send-form').addEventListener('input', () => {
  $('send-preview').replaceChildren();
  $('send-preview').hidden = true;
});
$('send-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const state = await call(POPUP_MESSAGES.GET_STATE, {});
    const amount = kasToSompi($('send-amount').value);
    const utxos = await readSpendUtxos(state.address);
    const params = {
      utxos,
      toAddress: $('send-to').value.trim(),
      amountSompi: amount.toString(),
    };
    const { preview, reviewId } = await call(POPUP_MESSAGES.BUILD_SEND, params);
    renderSendPreview({...params,reviewId}, preview, state.address);
  } catch (e) { showError(e); }
};

function renderSendPreview(params, preview, address) {
  const box = $('send-preview');
  box.hidden = false;
  box.innerHTML = '';
  const dl = document.createElement('dl');
  const row = (k, v) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    dl.append(dt, dd);
  };
  row('To', preview.to);
  row('Amount', exactKas(preview.amountSompi));
  row('Network fee', exactKas(preview.totalFeeSompi));
  if (preview.feeQuote) row('Estimated fee floor', feeBasis(preview.feeQuote, preview));
  row('Change back', exactKas(preview.changeSompi));
  if (preview.foldedDustSompi !== '0') {
    row('Dust folded into fee', `${preview.foldedDustSompi} sompi`);
  }
  row('Network', preview.network);
  box.append(dl);
  const confirm = document.createElement('button');
  confirm.className = 'primary';
  confirm.textContent = 'Sign and broadcast';
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  box.append(confirm, cancel);

  cancel.onclick = () => { box.hidden = true; box.replaceChildren(); };
  confirm.onclick = async () => {
    if (confirm.disabled || !confirm.isConnected || box.hidden) return;
    clearError();
    cancel.disabled = true;
    confirm.disabled = true;
    try {
      const checked = await refreshSpend(params, address);
      if (!confirm.isConnected || box.hidden) return;
      if ($('send-to').value.trim() !== params.toAddress ||
          kasToSompi($('send-amount').value).toString() !== params.amountSompi) {
        throw new Error('Payment changed. Review it again.');
      }
      const { txid } = await call(POPUP_MESSAGES.CONFIRM_SEND, checked);
      if (!confirm.isConnected || box.hidden) return;
      box.innerHTML = '';
      const done = document.createElement('p');
      done.textContent = `Broadcast accepted: ${txid}`;
      const link = document.createElement('a');
      setExplorerLink(link, 'transaction', txid, 'mainnet');
      link.textContent = 'View on the explorer';
      box.append(done, link);
      const state = await call(POPUP_MESSAGES.GET_STATE, {});
      loadBalance(state.address);
    } catch (e) {
      box.replaceChildren();
      box.hidden = true;
      showError(e);
      void refresh(true);
    }
  };
}

// ── native covenant redeem (the wallet's own /recover) ──────────────────────
$('cov-kind').onchange = () => {
  $('cov-preimage-wrap').style.display = $('cov-kind').value === 'hashlock' ? '' : 'none';
};
let claimVersion = 0;
$('covenant-form').addEventListener('input', () => {
  claimVersion++;
  $('cov-preview').replaceChildren();
  $('cov-preview').hidden = true;
});
$('covenant-form').onsubmit = async (ev) => {
  const version = ++claimVersion;
  ev.preventDefault();
  clearError();
  try {
    const state = await call(POPUP_MESSAGES.GET_STATE, {});
    const redeemHex = $('cov-redeem').value.trim();
    const kind = $('cov-kind').value;
    const preimageHex = kind === 'hashlock' ? $('cov-preimage').value.trim() : '';
    const toAddress = $('cov-dest').value.trim() || state.address;
    // Derive the covenant's own P2SH address from the redeem (no UTXOs needed), then
    // fetch the coins locked there, then preview the claim over them.
    const { covenantAddress } = await call(POPUP_MESSAGES.COVENANT_ADDRESS, { redeemHex });
    const utxos = await readSpendUtxos(covenantAddress);
    if (!utxos.length) throw new Error(`No UTXOs found at the covenant address ${covenantAddress}. Nothing to redeem.`);
    const input = {
      redeemHex,
      kind,
      preimageHex,
      toAddress,
      utxos,
    };
    const { preview, reviewId } = await call(POPUP_MESSAGES.COVENANT_PREVIEW, input);
    if (version === claimVersion) renderCovenantPreview({...input,reviewId}, preview);
  } catch (e) { showError(e); }
};

function renderCovenantPreview(input, preview) {
  const box = $('cov-preview');
  box.hidden = false;
  box.innerHTML = '';
  const dl = document.createElement('dl');
  const row = (k, v) => { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; dl.append(dt, dd); };
  row('Covenant', preview.covenantAddress);
  row('Kind', preview.kind);
  row('Claiming', exactKas(preview.amountSompi));
  row('Inputs', preview.utxoCount);
  row('Network fee', exactKas(preview.feeSompi));
  if (preview.feeQuote) row('Estimated fee floor', feeBasis(preview.feeQuote));
  row('To', preview.to);
  box.append(dl);
  const confirm = document.createElement('button');
  confirm.className = 'primary';
  confirm.textContent = 'Sign and broadcast the claim';
  box.append(confirm);
  confirm.onclick = async () => {
    if (confirm.disabled || !confirm.isConnected || box.hidden) return;
    clearError();
    confirm.disabled = true;
    try {
      const checked = await refreshSpend(input, preview.covenantAddress);
      if (!confirm.isConnected || box.hidden) return;
      const { txid } = await call(POPUP_MESSAGES.COVENANT_REDEEM, checked);
      if (!confirm.isConnected || box.hidden) return;
      box.innerHTML = '';
      const done = document.createElement('p');
      done.textContent = `Claim broadcast accepted: ${txid}`;
      const link = document.createElement('a');
      setExplorerLink(link, 'transaction', txid, 'mainnet'); link.textContent = 'View on the explorer';
      box.append(done, link);
    } catch (e) {
      if (confirm.isConnected) { box.replaceChildren(); box.hidden = true; }
      showError(e);
      void refresh(true);
    }
  };
}

// ── settings ────────────────────────────────────────────────────────────────
$('settings-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    await call(POPUP_MESSAGES.SET_SETTINGS, { patch: { autoLockMinutes: Number($('set-autolock').value) } });
    refresh();
  } catch (e) { showError(e); }
};

refresh();
