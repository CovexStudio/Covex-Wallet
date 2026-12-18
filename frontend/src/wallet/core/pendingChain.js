// Mainnet only. Keep spendable hints in memory. Persist only short-lived
// reservations so a reload or second tab cannot turn an uncertain send into
// a second payment. Storage can block a spend, never authorize one.
const JOURNAL = 'covex.mainnet.outpoints.v1';
const ID = /^[a-f0-9]{64}$/;
const POINT = /^[a-f0-9]{64}:[0-9]{1,10}$/;
const MAX_ENTRIES = 64;
const UNKNOWN_MS = 300000;
const keyOf = (id, index) => String(id).toLowerCase() + ':' + index;
function spentBy(tx) {
  const keys = tx.inputs.map(({ previousOutpoint: p }) => {
    const key = keyOf(p?.transactionId, Number(p?.index));
    if (!POINT.test(key) || !/^[0-9]+$/.test(String(p.index)) || !Number.isInteger(Number(p.index)) || Number(p.index) > 0xffffffff) {
      throw new Error('Invalid input outpoint. Rebuild the transaction.');
    }
    return key;
  });
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate input. A coin can only be spent once.');
  return keys;
}

export function createPendingChain({ now = Date.now, ttl = 90000, storage = null, locks = null } = {}) {
  const parents = new Map();
  const inflight = new Set();
  function prune() {
    const time = now();
    for (const [id, p] of parents) if (p.until <= time && !inflight.has(id)) parents.delete(id);
  }
  function journal() {
    if (!storage) return [];
    try {
      const entries = JSON.parse(storage.getItem(JOURNAL) || '[]');
      return entries.slice(-MAX_ENTRIES).filter(p => p && ID.test(p.id) && p.until > now() &&
        p.until <= now() + UNKNOWN_MS && Array.isArray(p.spent) && p.spent.every(k => POINT.test(k)));
    } catch { return []; }
  }
  function save(id, reservation) {
    if (!storage) return;
    try {
      const rows = journal().filter(p => p.id !== id);
      if (reservation) rows.push({ id, spent: reservation.spent, until: reservation.until });
      storage.setItem(JOURNAL, JSON.stringify(rows.slice(-MAX_ENTRIES)));
    } catch { /* private browsing can disable storage */ }
  }
  function accepted(id, tx) {
    if (!ID.test(id) || !tx?.inputs?.length || !Array.isArray(tx.outputs)) return;
    const spent = spentBy(tx);
    const outputs = [];
    tx.outputs.forEach(({ scriptPublicKey: spk, amount, covenant }, index) => {
      if (Number(spk?.version) !== 0 || !/^[1-9]\d*$/.test(String(amount)) ||
          (typeof amount === 'number' && !Number.isSafeInteger(amount))) return;
      const scriptHex = String(spk.scriptPublicKey || spk.script || '').toLowerCase();
      if (!/^(?:[0-9a-f]{2})+$/.test(scriptHex)) return;
      outputs.push({ txid: id, index, scriptHex, amountSompi: String(amount), daaScore: null, pending: true,
        ...(covenant ? { covenantId: covenant.covenantId } : {}) });
    });
    prune();
    const row = { spent, outputs, until: now() + ttl };
    if (parents.size < MAX_ENTRIES || parents.has(id)) parents.set(id, row);
    save(id, row);
  }
  function invalidate(id) {
    // Drop descendants as well. Keep their spending reservations until expiry
    // because losing sight of a parent does not establish a definitive failure.
    const unavailable = new Set([id]);
    for (const [key, p] of parents) {
      if (unavailable.has(key) || p.spent.some(k => unavailable.has(k.split(':')[0]))) {
        unavailable.add(key);
        p.outputs = [];
      }
    }
  }
  function spentKeys() {
    prune();
    const keys = new Map();
    for (const p of journal()) for (const key of p.spent) keys.set(key, p.id);
    for (const [id, p] of parents) for (const key of p.spent) keys.set(key, id);
    return keys;
  }
  function ensureFree(spent) {
    const taken = spentKeys();
    for (const key of spent) {
      const prior = taken.get(key);
      if (prior) {
        const err = new Error('This coin is already in use. Check transaction ' + prior + ' before signing again.');
        err.txid = prior;
        err.outcomeUnknown = true;
        throw err;
      }
    }
    if (parents.size >= MAX_ENTRIES || journal().length >= MAX_ENTRIES) {
      throw new Error('Too many recent payments. Wait for the wallet to refresh before sending.');
    }
  }
  function reserve(id, spent) {
    ensureFree(spent);
    const row = { spent, outputs: [], until: now() + UNKNOWN_MS };
    inflight.add(id);
    parents.set(id, row);
    save(id, row);
  }
  async function submit(id, tx, send) {
    const spent = spentBy(tx);
    if (!spent.length) return send();
    if (locks?.request) {
      await locks.request(JOURNAL, { ifAvailable: true }, lock => {
        if (!lock) throw new Error('Another tab is reserving coins. Check your wallet before retrying.');
        reserve(id, spent);
      });
    } else reserve(id, spent);
    try {
      const result = await send();
      // Never turn a network acceptance into a failed payment due to local bookkeeping.
      try { accepted(id, tx); } catch { /* reservation remains */ }
      return result;
    } catch (e) {
      if (!e?.outcomeUnknown) {
        parents.delete(id);
        save(id, null);
        if (e?.code === 'coin_moved') for (const key of spent) invalidate(key.split(':')[0]);
      }
      throw e;
    } finally { inflight.delete(id); }
  }
  function merge(scriptHex, confirmed, { includePending = true } = {}) {
    const spent = spentKeys();
    const coins = new Map();
    for (const p of parents.values()) {
      if (includePending) for (const coin of p.outputs) {
        if (coin.scriptHex === scriptHex) coins.set(keyOf(coin.txid, coin.index), { ...coin });
      }
    }
    for (const coin of confirmed) {
      const key = keyOf(coin.txid, coin.index);
      const parent = parents.get(String(coin.txid).toLowerCase());
      if (parent) parent.outputs = parent.outputs.filter(c => c.index !== Number(coin.index));
      if (coin.scriptHex && coin.scriptHex !== scriptHex) { coins.delete(key); continue; }
      coins.set(key, coin);
    }
    for (const key of spent.keys()) coins.delete(key);
    return [...coins.values()];
  }
  function assertAvailable(inputs) {
    const tx = { inputs: inputs.map(input => ({ previousOutpoint: input.previousOutpoint || input })) };
    ensureFree(spentBy(tx));
  }
  return { accepted, merge, submit, invalidate, assertAvailable };
}

let storage;
try { storage = globalThis.localStorage; } catch { /* private browsing */ }
export const pendingChain = createPendingChain({ storage, locks: globalThis.navigator?.locks });
