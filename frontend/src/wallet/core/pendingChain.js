// Mainnet only. Keep spendable hints in memory. Persist only public outpoints
// and IDs plus scoped fingerprints. A clock can expire a hint, never a
// possibly dispatched payment.
import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { decodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';

// Only a caller that has checked the signing account may supply this scope.
// It filters local display. It cannot grant access, unlock a coin, or serve
// as evidence that the payment belongs to the account.
function ownerOf(account) {
  if (account == null) return undefined;
  try {
    if (decodeKaspaAddress(account).prefix === 'kaspa') {
      return bytesToHex(sha256(new TextEncoder().encode('covex.mainnet.outpoints.v2:' + account.trim().toLowerCase())));
    }
  } catch { /* malformed or wrong network */ }
  throw new Error('Review the active mainnet account before submitting.');
}

// Initial funding from ordinary wallet coins can be repeated after a lost
// response with a new funding coin. The genesis id, fee and change can all
// differ. Match only a single contract output with optional change back to
// this account. Never merge successor spends or unrelated multi-payments.
function fundingIntent(tx, account, owner, review = false) {
  if (!owner || tx?.version !== 1 || !tx.inputs?.length ||
      !Array.isArray(tx.outputs) || tx.outputs.length < 1 || tx.outputs.length > 2) return;
  const [target, change] = tx.outputs;
  if (target?.covenant?.authorizingInput !== 0 ||
      typeof target.covenant.covenantId !== 'string' || !ID.test(target.covenant.covenantId)) return;
  function lock(output) {
    const spk = output?.scriptPublicKey;
    if (review) return typeof spk === 'string' && spk.startsWith('0000') ? spk.slice(4).toLowerCase() : '';
    return spk?.version === 0 && typeof spk.scriptPublicKey === 'string' ? spk.scriptPublicKey.toLowerCase() : '';
  }
  const script = lock(target);
  if (!/^aa20[0-9a-f]{64}87$/.test(script)) return;
  const payer = decodeKaspaAddress(account);
  if (payer.version !== 0) return;
  const ownLock = '20' + bytesToHex(payer.payload) + 'ac';
  if (review) {
    const firstLock = tx.inputs[0]?.utxo?.scriptPublicKey;
    if (typeof firstLock !== 'string' || !/^000020[0-9a-f]{64}ac$/i.test(firstLock) ||
        !tx.inputs.every(i => i.utxo?.scriptPublicKey === firstLock)) return;
    if (firstLock.toLowerCase() !== '0000' + ownLock) {
      throw new Error('The funding account changed. Review the initial payment again.');
    }
  } else if (!tx.inputs.every(i => typeof i.signatureScript === 'string' && /^41[0-9a-f]{130}$/i.test(i.signatureScript))) return;
  if (change && (change.covenant || lock(change) !== ownLock)) return;
  const amount = String(review ? target.value : target.amount);
  const payload = tx.payload ?? '';
  if (!/^[1-9][0-9]*$/.test(amount) || typeof payload !== 'string' || !/^(?:[0-9a-f]{2})*$/i.test(payload)) return;
  const material = ['covex.mainnet.initial-funding.v1', owner, script, amount, payload.toLowerCase()];
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(material))));
}

const LEGACY = 'covex.mainnet.outpoints.v1';
export const OUTPOINT_JOURNAL = 'covex.mainnet.outpoints.v2';
const ID = /^[a-f0-9]{64}$/;
const POINT = /^[a-f0-9]{64}:(?:0|[1-9][0-9]{0,9})$/;
const MAX_ENTRIES = 64;
const DISPLACED = 'covex.mainnet.outpoints.displaced.v1:';
const keyOf = (id, index) => String(id).toLowerCase() + ':' + index;
function spentBy(tx) {
  const keys = tx.inputs.map(({ previousOutpoint: p }) => {
    if (typeof p?.transactionId !== 'string' || !['number','string','bigint'].includes(typeof p.index)) {
      throw new Error('Invalid input outpoint. Rebuild the transaction.');
    }
    const key = keyOf(p.transactionId,p.index);
    if (!POINT.test(key) || Number(p.index) > 0xffffffff) {
      throw new Error('Invalid input outpoint. Rebuild the transaction.');
    }
    return key;
  });
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate input. A coin can only be spent once.');
  return keys;
}

// A rejected reservation for B can carry an unknown verdict for A. Keep
// A guarded, but let the caller discard a provisional output of B. Only
// a local rejection can establish this, never a field from a relay.
const conflicts = new WeakMap();
export function reservationBlocked(error, attemptedId) {
  return typeof attemptedId === 'string' && conflicts.get(error) === attemptedId;
}

// This marker is only for local failures before the first network write.
// Once dispatch begins the adapter must instead report an explicit verdict.
export function beforeDispatchError(error) {
  if (error?.outcomeUnknown) return error;
  return Object.assign(new Error(error?.message || 'Payment cancelled before submission.', { cause:error }),
    { beforeDispatch:true, name:error?.name || 'Error' });
}

// Each adapter still requires its own affirmative ID field and success shape.
// Any second ID or contradictory outcome must agree with the accepted receipt.
export function consistentSubmission(reply, id) {
  return consistentReceipt(reply,id,false);
}

function consistentReceipt(reply, id, indexed) {
  return !!reply && typeof reply === 'object' && !Array.isArray(reply) &&
    (reply.network === undefined || reply.network === 'mainnet') &&
    ['transactionId','transaction_id','tx_id','txid','txId','submitted_tx_id','submittedTxId']
      .every(key => !(key in reply) || (typeof reply[key] === 'string' &&
        (indexed ? reply[key].toLowerCase() : reply[key]) === id)) &&
    ['ok','accepted','is_accepted','isAccepted','success','submitted','checked','may_submit','maySubmit']
      .every(key => !(key in reply) || reply[key] === true) &&
    ['unknown','outcomeUnknown','outcome_unknown','pending','rejected','duplicate','contention','unavailable',
      'check_only','checkOnly','reorged','evicted','replaced','orphaned']
      .every(key => !(key in reply) || reply[key] === false) &&
    !reply.error && !reply.reason &&
    (reply.status === undefined || ['accepted','success'].includes(reply.status) ||
      (indexed && reply.status === 'confirmed'));
}

function storageError(cause) {
  return new Error('Cannot verify the payment journal. Check browser storage and your transaction history before sending.', { cause });
}

// A lookup must identify the consumer itself and every input. An indexer miss,
// a negative result, or a stale/displaced transaction cannot release a guard.
export function matchesIndexedSpend(id, spent, tx) {
  if (typeof id !== 'string' || !ID.test(id) || !Array.isArray(spent) || !spent.length ||
      tx?.is_accepted !== true || typeof tx.transaction_id !== 'string' ||
      !consistentReceipt(tx,id,true) || !Array.isArray(tx.inputs) || tx.inputs.length !== spent.length) return false;
  try {
    const observed = spentBy({ inputs: tx.inputs.map(input => ({
      previousOutpoint: { transactionId: input.previous_outpoint_hash, index: input.previous_outpoint_index },
    })) });
    const expected = new Set(spent);
    return observed.every(key => expected.has(key));
  } catch { return false; }
}

export function createPendingChain({
  now = Date.now, ttl = 90000, storage = null, locks = null, requireDurable = false,
} = {}) {
  const parents = new Map();
  const inflight = new Set();
  const invalid = new Map();

  function prune() {
    const time = now();
    for (const [id, p] of parents) if (p.until !== null && p.until <= time && !inflight.has(id)) parents.delete(id);
    for (const [id, until] of invalid) if (until <= time) invalid.delete(id);
  }

  function journal() {
    if (!storage) {
      if (requireDurable) throw storageError();
      return [];
    }
    try {
      const current = storage.getItem(OUTPOINT_JOURNAL);
      const legacy = storage.getItem(LEGACY);
      const rows = new Map();
      for (const [text, old] of [[current, false], [legacy, true]]) {
        if (text == null) continue;
        const entries = JSON.parse(text);
        if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw storageError();
        for (const p of entries) {
          if (!p || typeof p.id !== 'string' || !ID.test(p.id) || !Array.isArray(p.spent) || !p.spent.length ||
              !p.spent.every(key => typeof key === 'string' && POINT.test(key) && Number(key.slice(65)) <= 0xffffffff) ||
              new Set(p.spent).size !== p.spent.length || !(p.until === null || Number.isSafeInteger(p.until)) ||
              (!old && p.owner !== undefined && (typeof p.owner !== 'string' || !ID.test(p.owner))) ||
              (!old && p.intent !== undefined && (!p.owner || p.until !== null ||
                typeof p.intent !== 'string' || !ID.test(p.intent))) ||
              (!old && (!Number.isSafeInteger(p.createdAt) || rows.has(p.id)))) throw storageError();
          if (old && rows.has(p.id)) continue;
          // Old code wrote only an expiry and no outcome. Keep ambiguous
          // legacy receipts until independently checked, even after expiry.
          rows.set(p.id, {id:p.id, spent:p.spent, createdAt:old ? 0 : p.createdAt, until:old ? null : p.until,
            ...(!old && p.intent ? {intent:p.intent} : {}),
            ...(!old && p.owner ? {owner:p.owner} : {}),
            ...(!old && p.checkOnly === true ? {checkOnly:true} : {})});
        }
      }
      // Another tab can complete an explicit check. Update a local unresolved
      // guard only on positive evidence, never merely because storage is empty.
      for (const row of rows.values()) {
        const local = parents.get(row.id);
        if (row.until !== null && local?.until === null && !inflight.has(row.id) &&
            local.spent.join('|') === row.spent.join('|')) {
          local.until = row.until;
        }
      }
      prune();
      return [...rows.values()].filter(p => p.until === null || p.until > now());
    } catch (error) { throw storageError(error); }
  }

  function save(id, reservation) {
    if (!storage) {
      if (requireDurable) throw storageError();
      return;
    }
    const rows = journal().filter(p => p.id !== id);
    if (reservation) rows.push({id, spent:reservation.spent, createdAt:reservation.createdAt, until:reservation.until,
      ...(reservation.intent ? {intent:reservation.intent} : {}),
      ...(reservation.owner ? {owner:reservation.owner} : {}),
      ...(reservation.checkOnly ? {checkOnly:true} : {})});
    if (rows.length > MAX_ENTRIES) throw storageError();
    const previous = [];
    function write(key, text) {
      previous.push([key, storage.getItem(key)]);
      storage.setItem(key, text);
      if (storage.getItem(key) !== text) throw storageError();
    }
    try {
      write(OUTPOINT_JOURNAL, JSON.stringify(rows));
      // Preserve the short-lived mirror read by older open tabs. Its expiry
      // does not modify v2. Both versions use the same Web Lock.
      if (requireDurable) write(LEGACY, JSON.stringify(rows.map(p => ({
        id:p.id, spent:p.spent, until:p.until ?? now() + 300000,
      }))));
    } catch (error) {
      // Restore under the same lock, including storage that wrote then threw.
      for (const [key, prior] of previous.reverse()) {
        try {
          if (prior === null && storage.removeItem) storage.removeItem(key);
          else storage.setItem(key, prior ?? '[]');
        } catch { /* A remaining reservation is conservative. */ }
      }
      throw storageError(error);
    }
  }

  function locked(work) {
    if (!locks?.request) {
      if (requireDurable) throw new Error('Cross-tab payment locking is unavailable. Nothing was submitted.');
      return work();
    }
    return locks.request(LEGACY, { ifAvailable:true }, lock => {
      if (!lock) throw new Error('Another tab is updating payments. Check your wallet before retrying.');
      return work();
    });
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
      outputs.push({txid:id,index,scriptHex,amountSompi:String(amount),daaScore:null,pending:true,
        ...(covenant ? {covenantId:covenant.covenantId} : {})});
    });
    prune();
    const row = {spent, outputs, createdAt:now(), until:now() + ttl, owner:parents.get(id)?.owner};
    if (spent.some(key => isInvalid(key.slice(0,64),key.slice(65)))) invalidate(id);
    if (isInvalid(id)) row.outputs = [];
    if (parents.size < MAX_ENTRIES || parents.has(id)) parents.set(id, row);
    // Browser writers can only transition a durable guard under its lock.
    if (!requireDurable || inflight.has(id)) save(id, row);
  }

  // The reservation journal never authorizes a hint. A separate, short-lived
  // negative observation must also survive reload and reach a sibling tab
  // before that tab can display or spend a displaced child. Each public
  // outpoint has its own key, so independent observers never rewrite the
  // same array or race a reservation write under the Web Lock.
  function blocked(point) {
    if (invalid.get(point) > now()) return true;
    if (!requireDurable || !storage) return false;
    try {
      const raw = storage.getItem(DISPLACED + point);
      if (raw == null) return false;
      const until = Number(raw);
      if (!Number.isSafeInteger(until) || String(until) !== raw || until < 1) return true;
      if (until <= now()) return false;
      invalid.set(point,until);
      return true;
    } catch (error) { throw storageError(error); }
  }

  function isInvalid(id,index) {
    const txid = String(id).toLowerCase();
    return blocked(txid) || (index !== undefined && blocked(keyOf(txid,index)));
  }

  function displaced(id,spent) {
    return isInvalid(id) || spent.some(key => isInvalid(key.slice(0,64),key.slice(65)));
  }

  function invalidate(id,index) {
    prune();
    const txid = String(id).toLowerCase();
    if (!ID.test(txid)) return;
    const root = index === undefined ? txid : keyOf(txid,index);
    if (index !== undefined && (!POINT.test(root) || Number(index) > 0xffffffff)) return;
    const until = now() + ttl;
    const queue = [root];
    const seen = new Set();
    const rows = new Map(parents);
    // In a different tab, the only evidence of a child may be its spent
    // outpoint record. Follow those links even for an in-flight child.
    for (const row of journal()) rows.set(row.id,row);
    for (const point of queue) {
      if (seen.has(point)) continue;
      seen.add(point);
      invalid.set(point,until);
      const local = parents.get(point.slice(0,64));
      if (local) local.outputs = local.outputs.filter(c => point !== c.txid && point !== keyOf(c.txid,c.index));
      for (const [child,p] of rows) {
        if (p.spent.some(prev => prev === point || prev.slice(0,64) === point)) queue.push(child);
      }
    }
    // Never fill storage with unrelated entries from a provider response.
    if (!requireDurable || !storage || (!rows.has(txid) && seen.size === 1)) return;
    try {
      for (const point of seen) {
        const key = DISPLACED + point;
        storage.setItem(key,String(until));
        const saved = Number(storage.getItem(key));
        if (!Number.isSafeInteger(saved) || saved < until) throw storageError();
      }
      for (let n = storage.length - 1; n >= 0; n--) {
        const key = storage.key(n);
        if (key?.startsWith(DISPLACED) && Number(storage.getItem(key)) <= now()) storage.removeItem(key);
      }
    } catch (error) { throw storageError(error); }
  }

  function spentKeys(replayId, owner, intent) {
    prune();
    const keys = new Map();
    const uncertain = new Set();
    const collect = (id, p) => {
      if (p.until === null) uncertain.add(id);
      if (replayId === id && p.checkOnly && p.until === null) return;
      if (intent && p.until === null && owner === p.owner && intent === p.intent) {
        throw Object.assign(new Error('Initial funding is unresolved. Check transaction ' + id + ' before signing again.'),
          {txid:id, outcomeUnknown:true});
      }
      for (const key of p.spent) keys.set(key, {id,owner:p.owner});
    };
    for (const p of journal()) collect(p.id, p);
    for (const [id,p] of parents) collect(id, p);
    return {keys,uncertain};
  }

  function ensureFree(spent, replayId, owner, intent, attemptedId) {
    const {keys:taken,uncertain} = spentKeys(replayId, owner, intent);
    for (const key of spent) {
      const prior = taken.get(key);
      if (prior) {
        const visible = !prior.owner || prior.owner === owner;
        const err = new Error(visible
          ? 'This coin is already in use. Check transaction ' + prior.id + ' before signing again.'
          : 'This coin is already in use. Check the original wallet before signing again.');
        if (visible) err.txid = prior.id;
        if (attemptedId && prior.id !== attemptedId && !uncertain.has(attemptedId)) {
          conflicts.set(err, attemptedId);
        }
        err.outcomeUnknown = true;
        throw err;
      }
      if (uncertain.has(key.slice(0,64)) || isInvalid(key.slice(0,64),key.slice(65))) throw new Error('This output changed. Refresh its status before signing.');
    }
    if (parents.size >= MAX_ENTRIES || journal().length >= MAX_ENTRIES) {
      throw new Error('Too many recent payments. Check unresolved transactions before sending.');
    }
  }

  function reserve(id, spent, owner, intent) {
    ensureFree(spent,undefined,owner,intent,id);
    const row = {spent, outputs:[], createdAt:now(), until:null, owner, intent};
    save(id, row);
    inflight.add(id);
    parents.set(id, row);
  }

  // A replay request is never an instruction to submit. If the relay
  // nevertheless claims a possible submission, quarantine all inputs.
  // Rechecking the same ID cannot resolve this guard or create outputs.
  function quarantineCheck(id, tx, accountAddress) {
    const spent = spentBy(tx);
    if (!ID.test(id) || !spent.length) throw new Error('Invalid transaction identifier.');
    return locked(() => {
      // A possible dispatch has already been reported. Even a vanished
      // account must leave a durable guard for manual inspection.
      let owner;
      try { owner = ownerOf(accountAddress); } catch { /* unbound */ }
      const intent = fundingIntent(tx,accountAddress,owner);
      ensureFree(spent,undefined,owner,intent);
      const row = {spent, outputs:[], createdAt:now(), until:null, checkOnly:true, owner, intent};
      save(id, row);
      parents.set(id, row);
    });
  }

  function assertReplayAvailable(id, tx, accountAddress) {
    const owner = ownerOf(accountAddress);
    ensureFree(spentBy(tx), id, owner, fundingIntent(tx,accountAddress,owner));
  }

  async function submit(id, tx, send, accountAddress) {
    const spent = spentBy(tx);
    if (!spent.length) {
      if (requireDurable) throw new Error('A payment must have at least one input.');
      return send();
    }
    if (!ID.test(id)) throw new Error('Invalid transaction identifier.');
    try {
      const owner = ownerOf(accountAddress);
      const intent = fundingIntent(tx,accountAddress,owner);
      await locked(() => reserve(id, spent, owner, intent));
    } catch (error) {
      throw beforeDispatchError(error);
    }
    try {
      // A displaced input can be observed while the reservation promise
      // settles. Check again synchronously at the transport boundary.
      try {
        if (displaced(id,spent)) {
          throw new Error('This output changed. Refresh its status before signing.');
        }
      } catch (error) { throw beforeDispatchError(error); }
      const result = await send();
      // On bookkeeping failure the previous unresolved guard remains.
      try { await locked(() => accepted(id,tx)); } catch { /* check by ID */ }
      return result;
    } catch (e) {
      if (e?.outcomeUnknown) throw e;
      if (e?.nodeVerdict !== true && e?.beforeDispatch !== true) {
        throw Object.assign(new Error('Payment status unknown. Check the transaction before retrying.', {cause:e}),
          {outcomeUnknown:true, txid:id});
      }
      if (e?.code === 'coin_moved') {
        for (const key of spent) invalidate(key.slice(0,64),key.slice(65));
      }
      try {
        await locked(() => { save(id,null); parents.delete(id); });
      } catch { /* Keep the pre-dispatch guard. */ }
      throw e;
    } finally { inflight.delete(id); }
  }

  function unresolvedEntries() {
    const rows = storage || requireDurable ? journal() : [...parents].map(([id,p]) => ({id,...p}));
    return rows.filter(p => p.until === null);
  }

  // No argument is the internal, all-account view. Explicit null selects
  // legacy or otherwise unbound records. Never widen a malformed filter.
  function unresolved(accountAddress) {
    const all = arguments.length === 0;
    let owner;
    if (!all) {
      if (accountAddress === undefined) return [];
      try { owner = ownerOf(accountAddress); } catch { return []; }
    }
    return unresolvedEntries().filter(p => all || p.owner === owner)
      .map(({id,spent,createdAt}) => ({id,spent:[...spent],createdAt}));
  }

  async function reconcile(id, observed) {
    return locked(() => {
      if (inflight.has(id)) throw new Error('Wait for the current transaction check to finish.');
      const current = unresolvedEntries().find(row => row.id === id);
      if (!current) return false;
      if (!matchesIndexedSpend(id,current.spent,observed)) {
        throw new Error('Check transaction history. The indexed transaction does not match all reserved inputs.');
      }
      // An indexer can still show the old branch after another tab saw a
      // displacement. Keep the durable guard until a fresh, consistent check.
      if (displaced(id,current.spent)) {
        throw new Error('The transaction or an input changed. Check your transaction history again after the network updates.');
      }
      const row = {spent:current.spent, owner:current.owner, createdAt:current.createdAt, outputs:[], until:now() + ttl};
      save(id,row);
      parents.set(id,row);
      return true;
    });
  }

  function merge(scriptHex, confirmed, {includePending = true} = {}) {
    const {keys:spent, uncertain} = spentKeys();
    const coins = new Map();
    for (const p of parents.values()) {
      if (includePending) for (const coin of p.outputs) {
        if (coin.scriptHex === scriptHex && !uncertain.has(coin.txid) && !isInvalid(coin.txid,coin.index)) coins.set(keyOf(coin.txid, coin.index), {...coin});
      }
    }
    for (const coin of confirmed) {
      const key = keyOf(coin.txid,coin.index);
      const id = String(coin.txid).toLowerCase();
      const parent = parents.get(id);
      if (parent) parent.outputs = parent.outputs.filter(c => c.index !== Number(coin.index));
      if (uncertain.has(id) || isInvalid(id,coin.index) || (coin.scriptHex && coin.scriptHex !== scriptHex)) { coins.delete(key); continue; }
      coins.set(key,coin);
    }
    for (const key of spent.keys()) coins.delete(key);
    return [...coins.values()];
  }

  function assertAvailable(inputs, { accountAddress, reviewedTransaction } = {}) {
    const tx = {inputs:inputs.map(input => ({previousOutpoint:input.previousOutpoint || input}))};
    const owner = ownerOf(accountAddress);
    ensureFree(spentBy(tx), undefined, owner, fundingIntent(reviewedTransaction,accountAddress,owner,true));
  }
  return {accepted, merge, submit, quarantineCheck, assertReplayAvailable, invalidate, isInvalid, assertAvailable, unresolved, reconcile};
}

let storage;
let locks;
try { storage = globalThis.localStorage; } catch { /* checked before dispatch */ }
try { locks = globalThis.navigator?.locks; } catch { /* checked before dispatch */ }
export const pendingChain = createPendingChain({
  // MV3 workers have no localStorage. Their worker router owns the durable chrome.storage journal.
  storage, locks, requireDurable: typeof window !== 'undefined',
});
