// Keep the receipt path independent of address handling. The offline recovery
// bundle shares the transaction code and must retain identical pinned bytes.
const origin = 'https://kaspa.stream';
const hash = /^[a-fA-F0-9]{64}$/;
export function explorerBase(network) {
  return network === 'mainnet' || network === 'mainnet-1' ? origin : undefined;
}

// A transaction page covers every output. Keep the output number in the
// receipt and its copy action, never invent a deep link to an individual coin.
export function explorerOutpoint(value) {
  if (typeof value !== 'string' || value.length > 75) return undefined;
  const match = /^([a-fA-F0-9]{64}):(0|[1-9][0-9]{0,9})$/.exec(value);
  if (!match || Number(match[2]) > 0xffffffff) return undefined;
  return { txid: match[1].toLowerCase(), index: Number(match[2]) };
}

export function explorerTxUrl(value, network) {
  const base = explorerBase(network);
  if (!base || typeof value !== 'string') return undefined;
  const id = hash.test(value) ? value.toLowerCase() : explorerOutpoint(value)?.txid;
  return id ? base + '/transactions/' + id : undefined;
}
