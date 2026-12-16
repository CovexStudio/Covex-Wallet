/* global chrome */
// popup.js - the popup's view logic. The worker owns every decision; this file renders
// state, collects input, and relays. Money-copy rule: every number the user must see
// before a signature exists is shown on the preview, in KAS and in sompi.

import { POPUP_MESSAGES, makeRequest } from '../../../frontend/src/wallet/ext/messages.js';
import { approvalRemainingMs } from '../../../frontend/src/wallet/ext/approvalContract.js';
import { fetchAddressBalanceSompi, fetchAddressUtxos, sompiToKas, encodeKaspaAddress } from '../../../frontend/src/wallet/core/index.js';
import { covenantClaimFeeSompi } from '../../../frontend/src/wallet/core/feeMass.js';
import { ADDRESS_VERSION } from '../../../frontend/src/lib/multiparty/kaspaAddress.js';

const app = document.getElementById('app');
const errorEl = document.getElementById('error');
const $ = (id) => document.getElementById(id);
let deadlineTicker = null;

let nextId = 1;
async function call(type, payload) {
  const res = await chrome.runtime.sendMessage(makeRequest(type, payload, `popup-${nextId++}`));
  if (!res?.ok) throw new Error(res?.error || 'no response from the wallet worker');
  return res.result;
}

function showError(e) {
  errorEl.textContent = String(e?.message || e);
  errorEl.hidden = false;
}
function clearError() { errorEl.hidden = true; }

function kasToSompi(text) {
  // Exact decimal -> sompi without floats: "1.23" -> 123000000n. Refuses >8 decimals.
  const s = String(text ?? '').trim();
  if (!/^\d+(\.\d{1,8})?$/.test(s)) throw new Error('Amount must be a plain KAS number with at most 8 decimals.');
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * 100000000n + BigInt((frac + '00000000').slice(0, 8));
}

function exactKas(sompi) {
  const amount = BigInt(String(sompi));
  const sign = amount < 0n ? '-' : '';
  const positive = amount < 0n ? -amount : amount;
  const fraction = String(positive % 100000000n).padStart(8, '0').replace(/0+$/, '');
  return `${sign}${positive / 100000000n}${fraction ? `.${fraction}` : ''} KAS (${amount} sompi)`;
}

function detailLine(parent, label, value) {
  const line = document.createElement('p');
  line.style.overflowWrap = 'anywhere';
  line.textContent = `${label}: ${value}`;
  parent.append(line);
}

function addressForOutputScript(script) {
  const hex = String(script || '').toLowerCase();
  let payload;
  let version;
  if (/^20[0-9a-f]{64}ac$/.test(hex)) {
    payload = hex.slice(2, 66);
    version = ADDRESS_VERSION.PUBKEY;
  } else if (/^aa20[0-9a-f]{64}87$/.test(hex)) {
    payload = hex.slice(4, 68);
    version = ADDRESS_VERSION.SCRIPT_HASH;
  } else return null;
  try {
    return encodeKaspaAddress(Uint8Array.from(payload.match(/../g), (byte) => Number.parseInt(byte, 16)), { version });
  } catch { return null; }
}

// ── screens ─────────────────────────────────────────────────────────────────
async function refresh() {
  clearError();
  try {
    const state = await call(POPUP_MESSAGES.GET_STATE, {});
    renderPending(state.pending || []);
    renderWalletOperations(state.walletOperations || []);
    if (!state.hasVault) app.dataset.screen = 'fresh';
    else if (state.locked) app.dataset.screen = 'locked';
    else {
      app.dataset.screen = 'wallet';
      $('address').textContent = state.address;
      $('set-autolock').value = state.settings.autoLockMinutes;
      loadBalance(state.address);
    }
  } catch (e) { showError(e); }
}

async function loadBalance(address) {
  try {
    const sompi = await fetchAddressBalanceSompi(address, 'mainnet');
    $('balance').textContent = `${sompiToKas(sompi).toLocaleString()} KAS`;
  } catch {
    $('balance').textContent = 'unavailable (node unreachable)';
  }
}

async function renderPending(items) {
  if (deadlineTicker) clearInterval(deadlineTicker);
  deadlineTicker = null;
  const box = $('pending');
  box.innerHTML = '';
  box.hidden = items.length === 0;
  for (const item of items) {
    const div = document.createElement('div');
    const h = document.createElement('h3');
    h.textContent = item.kind === 'connect' ? 'Connection request' : item.kind === 'send' ? 'Send request' : 'Signing request';
    const o = document.createElement('div');
    o.className = 'origin';
    o.textContent = item.origin;
    const deadline = document.createElement('div');
    deadline.className = 'small approval-deadline';
    deadline.dataset.expiresAt = String(item.expiresAt);
    div.append(h, o, deadline);

    const row = document.createElement('div');
    row.className = 'row';
    const yes = document.createElement('button');
    yes.className = 'primary';
    yes.textContent = 'Approve';
    const no = document.createElement('button');
    no.textContent = 'Decline';
    row.append(yes, no);

    if (item.interrupted) {
      div.classList.add('interrupted');
      const recoveredSend = item.sendOperation;
      deadline.textContent = recoveredSend
        ? recoveredSend.state === 'accepted'
          ? 'The payment was accepted after the wallet background restarted.'
          : recoveredSend.state === 'unknown'
            ? 'The payment outcome is unknown. Do not create another payment until you check this transaction.'
            : 'The wallet is recovering the exact signed payment after its background restarted.'
        : 'The browser restarted the wallet background. This request cannot be approved or signed.';
      const detail = document.createElement('p');
      detail.className = 'small';
      detail.textContent = recoveredSend
        ? `Transaction: ${recoveredSend.txid}`
        : 'Dismiss it, return to the site, and start the request again.';
      if (recoveredSend) {
        const explorer = document.createElement('a');
        explorer.href = `https://explorer.kaspa.org/txs/${recoveredSend.txid}`;
        explorer.target = '_blank';
        explorer.rel = 'noreferrer';
        explorer.textContent = 'Check this transaction on the explorer';
        div.append(explorer);
      }
      yes.textContent = 'Approval unavailable';
      yes.disabled = true;
      no.textContent = 'Dismiss';
      no.onclick = () => call(POPUP_MESSAGES.CANCEL_APPROVAL, { id: item.id }).then(refresh).catch(showError);
      div.append(detail, row);
      box.append(div);
      continue;
    }

    if (item.kind === 'signPskt') {
      // The worker computes the digest and summary from the queued transaction. The
      // user sees every output and the fee before a signing control becomes enabled.
      yes.disabled = true;
      const detail = document.createElement('div');
      detail.className = 'small';
      detail.textContent = 'Inspecting transaction...';
      div.append(detail, row);
      no.onclick = () => settle(item, false).catch(showError);
      box.append(div);
      try {
        const preview = await call(POPUP_MESSAGES.PREVIEW_PSKT, { id: item.id });
        detail.textContent = '';
        const { summary, digests } = preview;
        detailLine(detail, 'Inputs', summary.inputCount);
        detailLine(detail, 'Inputs to sign', summary.signingInputs.join(', '));
        detailLine(detail, 'Total input', exactKas(summary.totalInSompi));
        detailLine(detail, 'Total output', exactKas(summary.totalOutSompi));
        detailLine(detail, 'Network fee', exactKas(summary.feeSompi));
        summary.outputs.forEach((output, index) => {
          detailLine(detail, `Output ${index + 1}`, exactKas(output.valueSompi));
          const address = addressForOutputScript(output.scriptHex);
          if (address) detailLine(detail, `Output ${index + 1} address`, address);
          detailLine(detail, `Output ${index + 1} script`, output.scriptHex);
        });
        digests.forEach((digest) => detailLine(detail, `Input ${digest.index} digest`, digest.sighashHex));
        if (BigInt(summary.feeSompi) < 0n) throw new Error('Outputs exceed inputs. This transaction cannot be signed.');
        yes.textContent = 'Sign reviewed transaction';
        yes.disabled = false;
        yes.onclick = () => call(POPUP_MESSAGES.CONFIRM_PSKT, { id: item.id, expectedDigests: digests }).then(refresh).catch(showError);
      } catch (e) {
        detailLine(detail, 'Signing unavailable', e.message);
      }
      continue;
    }
    if (item.kind === 'signMessage') {
      const detail = document.createElement('div');
      detail.className = 'small';
      detailLine(detail, 'Message to sign in full', item.payload.message);
      div.append(detail, row);
      yes.textContent = 'Sign this message';
      yes.onclick = () => call(POPUP_MESSAGES.CONFIRM_MESSAGE, { id: item.id }).then(refresh).catch(showError);
      no.onclick = () => settle(item, false).catch(showError);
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
      detail.textContent = 'Preparing preview...';
      div.append(detail);
      try {
        const state = await call(POPUP_MESSAGES.GET_STATE, {});
        const utxos = await fetchAddressUtxos(state.address, 'mainnet');
        const params = {
          utxos,
          toAddress: item.payload.toAddress,
          amountSompi: item.payload.sompi,
        };
        const { preview } = await call(POPUP_MESSAGES.BUILD_SEND, params);
        detail.textContent = '';
        const lines = [
          `Amount: ${sompiToKas(preview.amountSompi)} KAS`,
          `To: ${preview.to}`,
          `Network fee: ${sompiToKas(preview.feeSompi)} KAS`,
          `Change back: ${sompiToKas(preview.changeSompi)} KAS`,
        ];
        if (preview.foldedDustSompi !== '0') lines.push(`Dust folded into fee: ${preview.foldedDustSompi} sompi`);
        for (const l of lines) {
          const p = document.createElement('div');
          p.textContent = l;
          detail.append(p);
        }
        yes.disabled = false;
        yes.onclick = () => settleSend(item, params).catch(showError);
      } catch (e) {
        detail.textContent = `Cannot prepare this send: ${e.message}. You can only decline.`;
      }
    } else {
      yes.onclick = () => settle(item, true).catch(showError);
    }

    no.onclick = () => settle(item, false).catch(showError);
    div.append(row);
    box.append(div);
  }
  const updateDeadlines = () => {
    let expired = false;
    for (const el of box.querySelectorAll('.approval-deadline[data-expires-at]')) {
      if (el.closest('.interrupted')) continue;
      const remaining = approvalRemainingMs(Number(el.dataset.expiresAt));
      if (remaining <= 0) {
        el.textContent = 'Expired. Refreshing approval requests...';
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
  updateDeadlines();
  if (items.some((item) => !item.interrupted)) deadlineTicker = setInterval(updateDeadlines, 1000);
}

function renderWalletOperations(items) {
  const box = $('wallet-activity');
  box.innerHTML = '';
  box.hidden = items.length === 0;
  if (items.length === 0) return;
  const title = document.createElement('h2');
  title.textContent = 'Transaction status';
  box.append(title);
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'wallet-operation';
    card.dataset.state = item.state;
    const heading = document.createElement('h3');
    const action = item.kind === 'covenant-redeem'
      ? 'Covenant redeem'
      : item.kind === 'dapp-send' ? 'Site send' : 'Send';
    const stateLabel = item.state === 'accepted' ? 'accepted'
      : item.state === 'unknown' ? 'outcome unknown'
        : item.state === 'rejected' ? 'rejected' : 'reconciling';
    heading.textContent = `${action}: ${stateLabel}`;
    const detail = document.createElement('p');
    detail.className = 'small';
    detail.textContent = item.state === 'accepted'
      ? 'The node accepted this transaction. Keep this receipt until you have checked it.'
      : item.state === 'unknown'
        ? 'Do not repeat this payment until the explorer confirms whether it was accepted.'
        : item.state === 'rejected'
          ? (item.error || 'The node rejected this transaction.')
          : 'The wallet is recovering the exact signed transaction. Do not create another payment.';
    const txid = document.createElement('code');
    txid.className = 'txid';
    txid.textContent = item.txid;
    const row = document.createElement('div');
    row.className = 'row';
    const explorer = document.createElement('a');
    explorer.href = item.explorerUrl;
    explorer.target = '_blank';
    explorer.rel = 'noreferrer';
    explorer.textContent = 'Check on explorer';
    row.append(explorer);
    if (!['signed', 'broadcasting'].includes(item.state)) {
      const dismiss = document.createElement('button');
      dismiss.className = 'ghost';
      dismiss.textContent = item.state === 'unknown' ? 'I checked - clear record' : 'I checked - clear receipt';
      dismiss.onclick = async () => {
        dismiss.disabled = true;
        try {
          await call(POPUP_MESSAGES.DISMISS_SEND_OPERATION, { id: item.id });
          await refresh();
        } catch (error) {
          dismiss.disabled = false;
          showError(error);
        }
      };
      row.append(dismiss);
    }
    card.append(heading);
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
  // The worker signs, stores the exact signed body + deterministic txid, broadcasts, and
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
$('send-form').onsubmit = async (ev) => {
  ev.preventDefault();
  clearError();
  try {
    const state = await call(POPUP_MESSAGES.GET_STATE, {});
    const amount = kasToSompi($('send-amount').value);
    const utxos = await fetchAddressUtxos(state.address, 'mainnet');
    const params = {
      utxos,
      toAddress: $('send-to').value.trim(),
      amountSompi: amount.toString(),
    };
    const { preview } = await call(POPUP_MESSAGES.BUILD_SEND, params);
    renderSendPreview(params, preview);
  } catch (e) { showError(e); }
};

function renderSendPreview(params, preview) {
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
  row('Amount', `${sompiToKas(preview.amountSompi)} KAS (${preview.amountSompi} sompi)`);
  row('Network fee', `${sompiToKas(preview.feeSompi)} KAS (${preview.feeSompi} sompi)`);
  row('Change back', `${sompiToKas(preview.changeSompi)} KAS`);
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

  cancel.onclick = () => { box.hidden = true; };
  confirm.onclick = async () => {
    clearError();
    confirm.disabled = true; // one broadcast per preview: guards the double-click double-spend
    try {
      // Signing, durable journaling, and broadcast all run in the worker. The journal is
      // written before network I/O and survives popup closure and browser restart.
      const { txid } = await call(POPUP_MESSAGES.CONFIRM_SEND, params);
      box.innerHTML = '';
      const done = document.createElement('p');
      done.textContent = `Broadcast accepted: ${txid}`;
      const link = document.createElement('a');
      link.href = `https://explorer.kaspa.org/txs/${txid}`;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.textContent = 'View on the explorer';
      box.append(done, link);
      const state = await call(POPUP_MESSAGES.GET_STATE, {});
      loadBalance(state.address);
    } catch (e) {
      confirm.disabled = false;
      showError(e);
    }
  };
}

// ── native covenant redeem (the wallet's own /recover) ──────────────────────
$('cov-kind').onchange = () => {
  $('cov-preimage-wrap').style.display = $('cov-kind').value === 'hashlock' ? '' : 'none';
};
$('covenant-form').onsubmit = async (ev) => {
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
    const utxos = await fetchAddressUtxos(covenantAddress, 'mainnet');
    if (!utxos.length) throw new Error(`No UTXOs found at the covenant address ${covenantAddress}. Nothing to redeem.`);
    const input = {
      redeemHex,
      kind,
      preimageHex,
      toAddress,
      utxos,
      feeSompi: covenantClaimFeeSompi(redeemHex.length / 2, 1, 27, utxos.length || 1).toString(),
    };
    const { preview } = await call(POPUP_MESSAGES.COVENANT_PREVIEW, input);
    renderCovenantPreview(input, preview);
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
  row('Claiming', `${sompiToKas(preview.amountSompi)} KAS from ${preview.utxoCount} UTXO(s)`);
  row('Network fee', `${sompiToKas(preview.feeSompi)} KAS`);
  row('To', preview.to);
  box.append(dl);
  const confirm = document.createElement('button');
  confirm.className = 'primary';
  confirm.textContent = 'Sign and broadcast the claim';
  box.append(confirm);
  confirm.onclick = async () => {
    clearError();
    confirm.disabled = true;
    try {
      const { txid } = await call(POPUP_MESSAGES.COVENANT_REDEEM, input);
      box.innerHTML = '';
      const done = document.createElement('p');
      done.textContent = `Covenant redeemed: ${txid}`;
      const link = document.createElement('a');
      link.href = `https://explorer.kaspa.org/txs/${txid}`;
      link.target = '_blank'; link.rel = 'noreferrer'; link.textContent = 'View on the explorer';
      box.append(done, link);
    } catch (e) { confirm.disabled = false; showError(e); }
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
