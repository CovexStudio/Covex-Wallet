// Pure navigation helpers shared by Covex, the hosted wallet and the extension.
// No storage lookup, remote check, tracking parameters or automatic navigation.
import { decodeKaspaAddress, encodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';

import { explorerBase, explorerTxUrl } from './explorerTx.js';
export { explorerBase, explorerOutpoint, explorerTxUrl } from './explorerTx.js';

const hash = /^[a-fA-F0-9]{64}$/;
export function explorerBlockUrl(value, network) {
  const base = explorerBase(network);
  return base && typeof value === 'string' && hash.test(value) ? base + '/blocks/' + value.toLowerCase() : undefined;
}

export function explorerAddressUrl(value, network) {
  const base = explorerBase(network);
  if (!base || typeof value !== 'string' || value.length > 120 || value.trim() !== value) return undefined;
  try {
    const { prefix, version, payload } = decodeKaspaAddress(value);
    const canonical = encodeKaspaAddress(payload, { prefix, version });
    // The verified address path uses a literal colon. Reject percent escapes,
    // extra fields and non-canonical payloads instead of encoding them again.
    if (prefix === 'kaspa' && canonical === value.toLowerCase()) return base + '/addresses/' + canonical;
  } catch { /* Invalid addresses are never link destinations. */ }
  return undefined;
}

// An anchor can be reused across account switches. Clear its previous
// destination if the new value is unavailable. Receipt text stays independent.
export function setExplorerLink(anchor, kind, value, network) {
  const url = kind === 'address' ? explorerAddressUrl(value, network)
    : kind === 'transaction' ? explorerTxUrl(value, network) : undefined;
  anchor.hidden = !url;
  if (!url) {
    anchor.removeAttribute('href');
    return;
  }
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
}
