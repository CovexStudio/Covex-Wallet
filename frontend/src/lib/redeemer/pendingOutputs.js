// An accepted v0 child can advance the in-memory board before the address
// index sees it. The wallet owns reservations. No board, witness, approval
// or raw transaction is recovered from browser storage.
import { invalidatedCoin, pendingCoin } from './coinStatus.js';
import { pendingChain } from '../../wallet/core/pendingChain.js';

const TXID = /^[a-f0-9]{64}$/;
const key = (txid, index) => txid + ':' + index;
const stale = () => Object.assign(new Error('The previous output changed. Refresh the contract before signing again.'), {code:'stale_parent'});

export function createPendingOutputs({ chain = pendingChain, now = Date.now, locks = null } = {}) {
  const edges = new Map();
  const active = new Set();

  function prune() {
    for (const [k,v] of edges) if (now() >= v.until) edges.delete(k);
  }

  function invalidate(id,index) {
    chain.invalidate(id,index);
  }

  function merge(scriptHex, confirmed) {
    prune();
    if (!Array.isArray(confirmed)) throw new Error('Refresh the unspent outputs before signing.');
    const expected = new Map(chain.merge(scriptHex, []).map(c => [key(c.txid,c.index), c]));
    const indexed = [];
    for (const c of confirmed) {
      // Only local in-memory hints may supply pending outputs. Never turn
      // an upstream pending report into a confirmed coin.
      const txid = String(c.txid || '').toLowerCase();
      const point = key(txid,c.index);
      const prior = expected.get(point);
      const script = String(c.scriptHex || '').toLowerCase();
      // A locally spent parent is absent from chain.merge(), even while
      // its unconfirmed grandchildren are spendable. Check its edge too.
      const edge = edges.get(point);
      const expectedScript = prior?.scriptHex ?? edge?.previousScript;
      const expectedValue = prior?.amountSompi ?? edge?.previousValue;
      if (invalidatedCoin(c) ||
          (expectedScript && (expectedScript !== script || c.isCoinbase || c.covenantId || c.covenant_id)) ||
          (expectedValue && expectedValue !== String(c.amountSompi))) {
        // A spent output says nothing about a sibling. A displaced
        // transaction makes every output and its descendants unavailable.
        const removed = c.reorged || c.evicted || c.replaced || c.isAccepted === false || c.is_accepted === false;
        invalidate(txid, removed ? undefined : c.index);
        throw stale();
      }
      if (pendingCoin(c)) continue;
      if (!TXID.test(txid) || !Number.isInteger(c.index) || c.index < 0 || c.index > 0xffffffff ||
          c.isCoinbase || c.covenantId || c.covenant_id || script !== scriptHex || !/^[1-9]\d*$/.test(String(c.amountSompi)) ||
          (typeof c.amountSompi === 'number' && !Number.isSafeInteger(c.amountSompi))) continue;
      indexed.push({ ...c, txid });
    }
    return chain.merge(scriptHex, indexed).filter(c => !c.covenantId);
  }

  // This method can only describe an output already accepted by the wallet.
  function remember(parent, id, index, scriptHex, value, state) {
    prune();
    const seen = chain.merge(scriptHex, []).find(c => c.txid === id && c.index === index);
    if (!seen || seen.covenantId || seen.amountSompi !== String(value) || edges.size >= 64) return;
    edges.set(key(parent.txid, parent.index), {
      parent: parent.txid, previousScript: parent.scriptHex,
      previousValue: String(parent.amountSompi ?? parent.amount ?? ''), id, index, scriptHex,
      state: JSON.stringify(state), until: now() + 90000,
    });
  }

  function next(txid, index, scriptHex) {
    prune();
    const edge = edges.get(key(txid,index));
    if (!edge || edge.previousScript !== scriptHex) return null;
    if (chain.isInvalid(txid,index) || chain.isInvalid(edge.id,edge.index)) {
      edges.delete(key(txid,index));
      return null;
    }
    return { txid:edge.id, index:edge.index, scriptHex:edge.scriptHex, state:JSON.parse(edge.state) };
  }

  // A second tab should not open a second approval on a competing board
  // action. The wallet independently reserves every input just before POST.
  async function review(coin, work) {
    const k = key(coin.txid, coin.index);
    const busy = () => new Error('This action is already awaiting approval. Check your wallet.');
    if (active.has(k)) throw busy();
    active.add(k);
    try {
      if (!locks?.request) return await work();
      return await locks.request('covex:review:' + k, { ifAvailable:true }, lock => {
        if (!lock) throw busy();
        return work();
      });
    } finally { active.delete(k); }
  }
  return { merge, remember, next, invalidate, review };
}

export const pendingOutputs = createPendingOutputs({ locks: globalThis.navigator?.locks });
