// walletExtrasLogic.js - pure helpers for the features taken from other Kaspa wallets.
// No DOM, no keys. Graded by
// frontend/src/wallet/hosted/__tests__/walletExtrasLogic.test.js.

import { isKaspaAddress } from './walletView.js';

/**
 * Read text that was pasted or scanned into the Send form. Accepts a plain address or a
 * payment link in the kaspa: URI form "kaspa:qr...?amount=1.5" (the form this wallet's own
 * Receive screen makes). Returns { address, amount } or { error }.
 * amount is a decimal KAS string with at most 8 decimals, or '' when the link has none.
 */
export function parsePaymentText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { error: 'Nothing to read.' };
  const [base, query = ''] = text.split('?');
  let address = base.trim();
  if (/^kaspa:/i.test(address)) address = 'kaspa:' + address.slice(6).toLowerCase();
  if (!isKaspaAddress(address)) return { error: 'That is not a Kaspa address.' };
  let amount = '';
  if (query) {
    const params = new URLSearchParams(query);
    const a = (params.get('amount') || '').trim();
    if (params.getAll('amount').length > 1 || (params.has('amount') && !a) || text.split('?').length > 2) {
      return { error: 'Check the amount in the payment link. Use one positive amount.' };
    }
    if (a) {
      if (!/^\d{1,11}(\.\d{1,8})?$/.test(a) || /^0+(\.0+)?$/.test(a)) return { error: 'The amount in that payment link is not valid.' };
      amount = a;
    }
  }
  return { address, amount };
}

/** A KAS number read from text such as "2,240.35 KAS". Returns null when there is none. */
export function kasNumberFromText(text) {
  const m = String(text ?? '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

/** Price in US dollars from the public Kaspa API answer to /info/price. */
export function priceFromAnswer(body) {
  const n = Number(body && typeof body === 'object' ? body.price : body);
  return Number.isFinite(n) && n > 0 && n < 1e6 ? n : null;
}

/** "$188.64" for an amount of KAS at a price. Two decimals; four under one dollar cent range. */
export function usdText(kas, price) {
  if (!Number.isFinite(kas) || !Number.isFinite(price) || price <= 0) return '';
  const v = Math.abs(kas * price);
  const digits = v > 0 && v < 0.01 ? 4 : 2;
  const s = v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (kas < 0 ? '-' : '') + '$' + s;
}

/** First letter of a name for a round avatar, or K when there is none. */
export function initialOf(name) {
  const ch = String(name ?? '').trim().charAt(0);
  return ch ? ch.toUpperCase() : 'K';
}
