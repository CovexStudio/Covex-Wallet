// walletView.js - pure presentation helpers for the Covex Wallet web app.
//
// Nothing here touches keys, the vault, signing or the origin checks. It formats amounts and
// addresses, reads the public transaction history into rows, keeps the address book (public
// addresses only) and lists the sites this wallet has connected. Graded by
// frontend/src/wallet/hosted/__tests__/walletViewLogic.test.js.

import { decodeKaspaAddress } from '../../frontend/src/lib/multiparty/kaspaAddress.js';

const SOMPI_PER_KAS = 100000000n;

function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0n;
    return BigInt(Math.trunc(value));
  }
  const text = String(value ?? '').trim();
  if (!/^-?\d+$/.test(text)) return 0n;
  return BigInt(text);
}

/** Exact KAS text for a sompi amount: thousands grouped, trailing zeros dropped, never rounded. */
export function formatKas(sompi, { sign = false, unit = true } = {}) {
  const value = toBigInt(sompi);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = (abs / SOMPI_PER_KAS).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % SOMPI_PER_KAS).toString().padStart(8, '0').replace(/0+$/, '');
  const prefix = negative ? '-' : (sign && abs > 0n ? '+' : '');
  return `${prefix}${whole}${frac ? `.${frac}` : ''}${unit ? ' KAS' : ''}`;
}

/** Keep the start and the end of an address, which are the parts people compare. */
export function middleTruncate(text, head = 12, tail = 8) {
  const s = String(text ?? '');
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

/** An address split into groups of four after its prefix, for reading aloud or comparing. */
export function groupAddress(address) {
  const s = String(address ?? '');
  const at = s.indexOf(':');
  const prefix = at >= 0 ? s.slice(0, at + 1) : '';
  const body = at >= 0 ? s.slice(at + 1) : s;
  return `${prefix}${body.match(/.{1,4}/g)?.join(' ') || ''}`;
}

export function isKaspaAddress(address) {
  try {
    decodeKaspaAddress(String(address ?? '').trim());
    return true;
  } catch {
    return false;
  }
}

/**
 * Rows for the history list from the public node's full-transactions answer (read with
 * resolve_previous_outpoints=light). Net is outputs to this wallet minus inputs from it.
 */
export function historyRows(transactions, myAddresses) {
  const mine = new Set((myAddresses || []).filter(Boolean));
  const list = Array.isArray(transactions) ? transactions : [];
  const rows = [];
  for (const tx of list) {
    if (!tx || typeof tx !== 'object') continue;
    const txid = String(tx.transaction_id || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txid)) continue;
    let fromMe = 0n;
    let toMe = 0n;
    let toOthers = 0n;
    let counterparty = '';
    for (const input of Array.isArray(tx.inputs) ? tx.inputs : []) {
      if (mine.has(input?.previous_outpoint_address)) fromMe += toBigInt(input.previous_outpoint_amount);
      else if (!counterparty && input?.previous_outpoint_address) counterparty = String(input.previous_outpoint_address);
    }
    for (const output of Array.isArray(tx.outputs) ? tx.outputs : []) {
      const address = output?.script_public_key_address;
      if (mine.has(address)) toMe += toBigInt(output.amount);
      else {
        toOthers += toBigInt(output?.amount);
        if (fromMe > 0n && address) counterparty = String(address);
      }
    }
    const net = toMe - fromMe;
    const direction = fromMe === 0n ? 'in' : (toOthers === 0n ? 'self' : 'out');
    const outputs = Array.isArray(tx.outputs) ? tx.outputs : [];
    const covenant = outputs.some((o) => o?.covenant_id) || [...(tx.inputs || [])].some((i) => String(i?.previous_outpoint_address || '').startsWith('kaspa:p'))
      || outputs.some((o) => String(o?.script_public_key_address || '').startsWith('kaspa:p'));
    rows.push({
      txid,
      timeMs: Number(tx.accepting_block_time || tx.block_time || 0) || 0,
      accepted: tx.is_accepted === true,
      direction,
      covenant,
      netSompi: net.toString(),
      counterparty: direction === 'self' ? '' : counterparty,
    });
  }
  rows.sort((a, b) => b.timeMs - a.timeMs);
  return rows;
}

export function historyTitle(row) {
  if (row.covenant) return row.direction === 'in' ? 'Received from a covenant' : 'Covenant transaction';
  if (row.direction === 'in') return 'Received';
  if (row.direction === 'self') return 'Moved within this wallet';
  return 'Sent';
}

/** Short local time: today shows the clock, older days show the date. */
export function shortTime(ms, now = Date.now()) {
  if (!ms) return 'Pending';
  const d = new Date(ms);
  const n = new Date(now);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return `Today ${hh}:${mm}`;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const year = d.getFullYear() === n.getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${months[d.getMonth()]}${year} ${hh}:${mm}`;
}

// ── address book (public addresses only, on this device) ─────────────────────────────────
export const ADDRESS_BOOK_KEY = 'covex.wallet.addressBook.v1';

export function parseAddressBook(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    const address = String(entry?.address || '').trim();
    const name = String(entry?.name || '').trim().slice(0, 40);
    if (!address || !name || seen.has(address) || !isKaspaAddress(address)) continue;
    seen.add(address);
    out.push({ name, address });
  }
  return out;
}

export function addContact(list, { name, address }) {
  const cleanName = String(name ?? '').trim().slice(0, 40);
  const cleanAddress = String(address ?? '').trim();
  if (!cleanName) throw new Error('Give the contact a name.');
  if (!isKaspaAddress(cleanAddress)) throw new Error('That is not a Kaspa address.');
  const rest = (list || []).filter((entry) => entry.address !== cleanAddress);
  return [...rest, { name: cleanName, address: cleanAddress }].sort((a, b) => a.name.localeCompare(b.name));
}

export function removeContact(list, address) {
  return (list || []).filter((entry) => entry.address !== address);
}

export function contactName(list, address) {
  return (list || []).find((entry) => entry.address === address)?.name || '';
}

// ── connected sites ──────────────────────────────────────────────────────────────────────
/** Sites with a live grant in the wallet's connection record. Revoked entries are tombstones. */
export function connectedSites(connections) {
  let value = connections;
  if (typeof connections === 'string') {
    try { value = JSON.parse(connections); } catch { return []; }
  }
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value)
    .filter(([origin, grant]) => /^https?:\/\/[^/?#]+$/.test(origin) && grant && typeof grant === 'object'
      && typeof grant.accountFingerprint === 'string' && grant.accountFingerprint && !grant.revokedAt)
    .map(([origin, grant]) => ({ origin, connectedAt: Number(grant.connectedAt) || 0 }))
    .sort((a, b) => b.connectedAt - a.connectedAt);
}

export function siteLabel(origin) {
  return String(origin || '').replace(/^https:\/\//, '');
}
