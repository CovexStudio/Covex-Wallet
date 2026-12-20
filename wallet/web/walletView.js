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

function exactUint(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (!['number', 'string', 'bigint'].includes(typeof value) || !/^\d{1,20}$/.test(String(value))) return null;
  const n = BigInt(value);
  return n <= 0xffffffffffffffffn ? n : null;
}

// A recent browser can supply the original JSON token. Older engines must
// reject unsafe numbers instead of displaying a silently rounded debit.
export function parseActivity(text) {
  const data = JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source ? context.source : value);
  if (!Array.isArray(data)) throw new Error('The activity service did not return a transaction list.');
  return data;
}

export function acceptanceStatus(txid, tx, virtual) {
  if (!/^[\da-f]{64}$/.test(txid) || String(tx?.transaction_id).toLowerCase() !== txid ||
      tx.is_accepted !== true) return null;
  const accepted = exactUint(tx.accepting_block_blue_score);
  const current = exactUint(virtual?.blueScore);
  if (!accepted || !current || current < accepted) return { advanced: false, text: 'Accepted. Waiting for the latest blue score.' };
  const delta = current - accepted;
  return { advanced: delta >= 10n, text: `Accepted. Blue score has advanced by ${delta}.` };
}

/** The node can list the same transaction for both owned addresses. A
 * payment is one debit even if it spends both public and hidden-key coins. */
export function historyRows(transactions, myAddresses) {
  const mine = new Set((myAddresses || []).filter(Boolean));
  const rows = new Map();
  function amount(raw) {
    const value = exactUint(raw);
    if (value === null) throw new Error('Activity contains an imprecise or missing amount.');
    return value;
  }
  for (const tx of Array.isArray(transactions) ? transactions : []) {
    const txid = String(tx?.transaction_id || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txid)) continue;
    const inputs = tx.inputs ?? [];
    const outputs = tx.outputs;
    if (!Array.isArray(inputs) || !Array.isArray(outputs)) throw new Error('Incomplete activity.');
    let fromMe = 0n;
    let toMe = 0n;
    let toOthers = 0n;
    const senders = new Set();
    const recipients = new Set();
    for (const input of inputs) {
      if (mine.has(input?.previous_outpoint_address)) fromMe += amount(input.previous_outpoint_amount);
      else senders.add(input?.previous_outpoint_address);
    }
    for (const output of outputs) {
      const address = output?.script_public_key_address;
      if (mine.has(address)) toMe += amount(output.amount);
      else {
        toOthers += amount(output?.amount);
        recipients.add(address);
      }
    }
    if (!fromMe && !toMe) continue;
    const net = toMe - fromMe;
    const direction = fromMe === 0n ? 'in' : (toOthers === 0n ? 'self' : 'out');
    // Multiple external outputs may be different recipients or a payee
    // and a script. Never pick the last one as a Send again destination.
    const parties = direction === 'out' ? recipients : senders;
    const row = {
      txid,
      timeMs: Number(tx.accepting_block_time || tx.block_time || 0) || 0,
      accepted: tx.is_accepted === true,
      direction,
      covenant: outputs.some(o => o?.covenant_id) || inputs.some(i => i?.previous_outpoint_covenant_id),
      netSompi: net.toString(),
      counterparty: direction === 'self' || parties.size !== 1 ? '' : String([...parties][0] || ''),
    };
    const seen = rows.get(txid);
    if (seen && (seen.netSompi !== row.netSompi || seen.accepted !== row.accepted || seen.counterparty !== row.counterparty)) {
      throw new Error('The activity records disagree. Refresh to check again.');
    }
    rows.set(txid, row);
  }
  return [...rows.values()].sort((a, b) => b.timeMs - a.timeMs);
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
