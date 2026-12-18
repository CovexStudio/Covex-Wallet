// Tab-local hints for rapid covenant moves. Only a matching, node-acknowledged
// transaction enters here. No keys, unsigned plans or rejected broadcasts.
export function createPendingChain({ now = Date.now, ttl = 90000 } = {}) {
  const parents = new Map();
  function prune() {
    const time = now();
    for (const [id, p] of parents) if (p.until <= time) parents.delete(id);
    while (parents.size > 64) parents.delete(parents.keys().next().value);
  }
  function accepted(id, tx) {
    if (!/^[a-f0-9]{64}$/.test(id) || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return;
    const spent = tx.inputs.map(({ previousOutpoint: p }) => p.transactionId.toLowerCase() + ':' + p.index);
    const outputs = [];
    tx.outputs.forEach(({ scriptPublicKey: spk, amount }, index) => {
      if (Number(spk?.version) !== 0 || !/^[1-9]\d*$/.test(String(amount))) return;
      const scriptHex = String(spk.scriptPublicKey || spk.script || '').toLowerCase();
      outputs.push({ txid: id, index, scriptHex, amountSompi: String(amount), daaScore: null, pending: true });
    });
    parents.set(id, { spent, outputs, until: now() + ttl });
    prune();
  }
  function merge(scriptHex, confirmed) {
    prune();
    const spent = new Set();
    const coins = new Map();
    for (const p of parents.values()) {
      for (const key of p.spent) spent.add(key);
      for (const coin of p.outputs) {
        if (coin.scriptHex === scriptHex) coins.set(coin.txid + ':' + coin.index, { ...coin });
      }
    }
    for (const coin of confirmed) {
      const key = String(coin.txid).toLowerCase() + ':' + coin.index;
      coins.set(key, coin);
      // A confirmed coin must never reappear as pending after a later spend.
      const parent = parents.get(String(coin.txid).toLowerCase());
      if (parent) parent.outputs = parent.outputs.filter(c => c.index !== Number(coin.index));
    }
    for (const key of spent) coins.delete(key);
    return [...coins.values()];
  }
  return { accepted, merge };
}

export const pendingChain = createPendingChain();
