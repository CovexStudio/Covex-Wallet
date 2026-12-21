// walletExtras.js - features taken from the best Kaspa wallets.
//
//   Copied toast             KasWare shows "Copied" after every copy.
//   Value in US dollars      KasWare and Kasanova show the KAS balance in dollars. The price is
//                            read from the same public Kaspa API this wallet already uses.
//   Request button           Kasanova has Request on Home: an amount on the QR and payment link.
//   Transaction details      Kasanova, KasWare and Kaspire open a transaction inside the wallet
//                            with amount, status, addresses and the transaction ID.
//   Scan a QR code           Kasanova and Kaspium scan a recipient's QR code on Send. Here it reads
//                            a photo of the code where the browser can decode QR codes.
//   Payment links on paste   A pasted kaspa: link with ?amount= fills the address and the amount.
//
// Nothing here touches keys, the vault, signing or the origin checks.

import { setExplorerLink } from '../../frontend/src/wallet/core/explorer.js';
import { formatKas, middleTruncate, contactName, addContact } from './walletView.js';
import { parsePaymentText, kasNumberFromText, priceFromAnswer, usdText, initialOf } from './walletExtrasLogic.js';

const SVG = 'http://www.w3.org/2000/svg';
function icon(paths, size = 20) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = paths;
  return svg;
}
const ICONS = {
  check: '<path d="M20 6 9 17l-5-5"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  external: '<path d="M7 17 17 7"/><path d="M8 7h9v9"/>',
  in: '<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>',
  out: '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
  self: '<path d="M4 12a8 8 0 0 1 13.7-5.7L20 8"/><path d="M20 4v4h-4"/><path d="M20 12a8 8 0 0 1-13.7 5.7L4 16"/><path d="M4 20v-4h4"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  send: '<path d="M12 20V8"/><path d="m7 12 5-5 5 5"/><path d="M5 4h14"/>',
};
function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}
const $ = (id) => document.getElementById(id);

export function mountWalletExtras(deps) {
  const { apiBase, readAddressBook, saveAddressBook, openView, syncSendContact, showError, clearError } = deps;
  let price = null;

  // ── Copied toast ─────────────────────────────────────────────────────────
  const toast = el('div', 'wallet-toast');
  toast.id = 'wallet-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;
  document.body.append(toast);
  let toastTimer = 0;
  function showToast(text) {
    toast.replaceChildren(icon(ICONS.check, 18), el('span', '', text));
    toast.hidden = false;
    toast.classList.remove('is-out');
    void toast.offsetWidth;
    toast.classList.add('is-in');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('is-in'); toast.classList.add('is-out');
      setTimeout(() => { if (toast.classList.contains('is-out')) toast.hidden = true; }, 220);
    }, 1600);
  }
  const clip = navigator.clipboard;
  if (clip && typeof clip.writeText === 'function' && !clip.__covexToast) {
    const original = clip.writeText.bind(clip);
    try {
      clip.writeText = async (text) => { const r = await original(text); showToast('Copied'); return r; };
      clip.__covexToast = true;
    } catch { /* read-only clipboard object: keep the inline Copied labels */ }
  }

  // ── Value in US dollars ──────────────────────────────────────────────────
  const fiat = $('balance-fiat');
  function paintFiat() {
    const balance = $('balance');
    const kas = balance && balance.getAttribute('aria-busy') !== 'true' ? kasNumberFromText(balance.textContent) : null;
    const text = price && kas !== null ? usdText(kas, price) : '';
    if (fiat) { fiat.textContent = text; fiat.hidden = !text; }
    paintSendFiat();
  }
  function paintSendFiat() {
    const out = $('send-fiat');
    if (!out) return;
    const value = $('send-amount')?.value?.trim() || '';
    const kas = /^\d+(?:\.\d{1,8})?$/.test(value) ? kasNumberFromText(value) : null;
    const text = price && kas ? usdText(kas, price) : '';
    out.textContent = text ? 'About ' + text : '';
    out.hidden = !text;
  }
  async function loadPrice() {
    try {
      const r = await fetch(apiBase + '/info/price');
      if (!r.ok) return;
      const p = priceFromAnswer(await r.json());
      if (p) { price = p; paintFiat(); }
    } catch { /* the dollar value is extra: stay quiet */ }
  }
  const balanceEl = $('balance');
  if (balanceEl) new MutationObserver(paintFiat).observe(balanceEl, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['aria-busy'] });
  $('send-amount')?.addEventListener('input', paintSendFiat);
  void loadPrice();
  setInterval(() => { if (document.visibilityState === 'visible') void loadPrice(); }, 120000);

  // The review card gets the dollar value under the amount.
  const preview = $('send-preview');
  if (preview) new MutationObserver(() => {
    const hero = preview.querySelector('.send-review-hero');
    if (!hero || hero.querySelector('.send-review-fiat') || !price) return;
    const kas = kasNumberFromText(hero.querySelector('strong')?.textContent || '');
    const text = kas ? usdText(kas, price) : '';
    if (text) hero.querySelector('strong')?.after(el('span', 'send-review-fiat', 'About ' + text));
  }).observe(preview, { childList: true });

  // ── Request button ───────────────────────────────────────────────────────
  const request = $('quick-request');
  if (request) request.onclick = () => {
    openView('receive');
    setTimeout(() => { const a = $('receive-amount'); a?.focus({ preventScroll: false }); a?.scrollIntoView({ block: 'center' }); }, 160);
  };

  // ── Avatar on the wallet switch ──────────────────────────────────────────
  const switchName = $('wallet-switch-name');
  const switchBtn = $('wallet-switch');
  function paintAvatar() { if (switchBtn && switchName) switchBtn.dataset.initial = initialOf(switchName.textContent); }
  if (switchName) { paintAvatar(); new MutationObserver(paintAvatar).observe(switchName, { childList: true, characterData: true, subtree: true }); }

  // ── Payment links on paste, and Scan ─────────────────────────────────────
  function currentForm() {
    const before = [$('send-to').value, $('send-amount').value, $('address').dataset.full];
    return () => !$('send-form').hidden && before[0] === $('send-to').value && before[1] === $('send-amount').value &&
      before[2] === $('address').dataset.full;
  }
  function applyPaymentText(text) {
    const parsed = parsePaymentText(text);
    if (parsed.error) throw new Error(parsed.error);
    if ($('send-form').hidden) return;
    $('send-to').value = parsed.address;
    $('send-to').dispatchEvent(new Event('input', { bubbles: true }));
    $('send-amount').value = parsed.amount;
    syncSendContact();
    paintSendFiat();
    (parsed.amount ? $('send-form')?.querySelector('button[type=submit]') : $('send-amount'))?.focus({ preventScroll: true });
    return parsed;
  }
  const paste = $('paste-send-address');
  if (paste) paste.onclick = async () => {
    clearError();
    try {
      const current = currentForm();
      const text = (await navigator.clipboard.readText()).trim();
      if (!current()) return;
      const parsed = parsePaymentText(text);
      if (parsed.error) throw new Error(parsed.error);
      applyPaymentText(text);
      if (parsed.amount) showToast('Address and amount filled');
    } catch (error) { showError(error); }
  };
  const scan = $('scan-send-address');
  const canScan = typeof globalThis.BarcodeDetector === 'function';
  if (scan) {
    scan.hidden = !canScan;
    const picker = el('input');
    picker.type = 'file'; picker.accept = 'image/*'; picker.setAttribute('capture', 'environment');
    picker.hidden = true; picker.style.display = 'none'; picker.id = 'scan-send-file'; picker.tabIndex = -1; picker.setAttribute('aria-hidden', 'true');
    document.body.append(picker);
    scan.onclick = () => { clearError(); picker.value = ''; picker.click(); };
    picker.onchange = async () => {
      const file = picker.files && picker.files[0];
      if (!file) return;
      try {
        const current = currentForm();
        const bitmap = await createImageBitmap(file);
        const detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
        const codes = await detector.detect(bitmap).finally(() => bitmap.close());
        if (!current()) return;
        const raw = codes && codes[0] && codes[0].rawValue;
        if (!raw) throw new Error('No QR code found in that picture. Try again closer, with the whole code in view.');
        applyPaymentText(raw);
        showToast('QR code read');
      } catch (error) { showError(error); }
    };
  }

  // ── Transaction details ──────────────────────────────────────────────────
  const sheet = el('dialog', 'tx-sheet');
  sheet.id = 'tx-detail';
  sheet.setAttribute('aria-labelledby', 'tx-detail-title');
  document.body.append(sheet);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });

  function copyRow(label, value, display) {
    const row = el('div', 'tx-row');
    row.append(el('span', 'tx-label', label));
    const v = el('div', 'tx-value');
    const code = el('code', '', display || value);
    code.title = value;
    const b = el('button', 'tx-copy');
    b.type = 'button'; b.setAttribute('aria-label', 'Copy ' + label.toLowerCase());
    b.append(icon(ICONS.copy, 16));
    b.onclick = () => { void navigator.clipboard.writeText(value).catch((e) => showError(e)); };
    v.append(code, b);
    row.append(v);
    return row;
  }
  function textRow(label, value, cls) {
    const row = el('div', 'tx-row');
    row.append(el('span', 'tx-label', label), el('span', 'tx-value' + (cls ? ' ' + cls : ''), value));
    return row;
  }

  function openTx(d) {
    const net = BigInt(d.net || '0');
    const kas = Number(net) / 1e8;
    sheet.replaceChildren();
    const head = el('div', 'tx-head');
    const kind = d.covenant === '1' ? 'self' : d.dir;
    const badge = el('span', 'tx-icon is-' + (kind || 'self'));
    badge.append(icon(ICONS[kind] || ICONS.self, 22));
    const title = el('h2', '', d.title || 'Transaction');
    title.id = 'tx-detail-title';
    const close = el('button', 'tx-close');
    close.type = 'button'; close.setAttribute('aria-label', 'Close');
    close.append(icon(ICONS.close, 18));
    close.onclick = () => sheet.close();
    head.append(badge, title, close);
    const amount = el('p', 'tx-amount' + (net > 0n ? ' is-in' : ''), formatKas(net, { sign: true }));
    const fiatLine = price ? el('p', 'tx-fiat', usdText(kas, price) + ' at today\u2019s price') : null;
    const list = el('div', 'tx-list');
    const accepted = d.accepted === '1';
    if (d.dir !== 'in') list.append(textRow('Amount shown', 'Net wallet change'));
    list.append(textRow('Status', accepted ? 'Accepted by the network' : 'Pending', accepted ? 'is-ok' : 'is-pending'));
    const t = Number(d.time || 0);
    if (t) list.append(textRow('Time', new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })));
    const book = readAddressBook();
    const cp = d.cp || '';
    const name = cp ? contactName(book, cp) : '';
    if (cp) {
      const label = d.dir === 'in' ? 'From' : 'To';
      if (name) list.append(textRow(label, name, 'is-contact'));
      list.append(copyRow(name ? 'Address' : label, cp, middleTruncate(cp, 14, 10)));
    }
    list.append(copyRow('Transaction ID', d.txid, middleTruncate(d.txid, 12, 10)));

    const actions = el('div', 'tx-actions');
    const explorer = el('a', 'tx-action');
    setExplorerLink(explorer, 'transaction', d.txid, 'mainnet');
    explorer.append(el('span', '', 'View on the explorer'), icon(ICONS.external, 16));
    if (cp && accepted && d.dir !== 'self' && !$('send-form').hidden) {
      const again = el('button', 'tx-action is-primary');
      again.type = 'button';
      again.append(icon(ICONS.send, 16), el('span', '', d.dir === 'in' ? 'Send to this address' : 'Send again'));
      again.onclick = () => {
        sheet.close();
        openView('send');
        if ($('send-form').hidden) return;
        $('send-to').value = cp;
        $('send-amount').value = '';
        $('send-to').dispatchEvent(new Event('input', { bubbles: true }));
        paintSendFiat();
        setTimeout(() => $('send-amount')?.focus({ preventScroll: true }), 140);
      };
      actions.append(again);
    }
    if (cp && !name) {
      const save = el('form', 'tx-save');
      save.hidden = true;
      const input = el('input');
      input.type = 'text'; input.maxLength = 40; input.placeholder = 'Name'; input.autocomplete = 'off';
      input.setAttribute('aria-label', 'Contact name');
      const ok = el('button', 'tx-action is-primary', 'Save');
      ok.type = 'submit';
      save.append(input, ok);
      save.onsubmit = (e) => {
        e.preventDefault();
        try {
          saveAddressBook(addContact(readAddressBook(), { name: input.value, address: cp }));
          showToast('Saved to the address book');
          openTx(d);
        } catch (error) { showError(error); }
      };
      const add = el('button', 'tx-action');
      add.type = 'button';
      add.append(icon(ICONS.person, 16), el('span', '', 'Save to address book'));
      add.onclick = () => { add.hidden = true; save.hidden = false; input.focus(); };
      actions.append(add, save);
    }
    actions.append(explorer);
    sheet.append(head, amount);
    if (fiatLine) sheet.append(fiatLine);
    sheet.append(list, actions);
    if (!sheet.open) sheet.showModal();
    close.focus({ preventScroll: true });
  }

  $('history-list')?.addEventListener('click', (e) => {
    const row = e.target.closest && e.target.closest('.history-row');
    if (!row || !row.dataset.txid) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return; // new tab still opens the explorer
    e.preventDefault();
    openTx({ ...row.dataset, title: row.querySelector('.activity-copy strong')?.textContent || '' });
  });

  return { showToast, openTx, applyPaymentText, get price() { return price; } };
}
