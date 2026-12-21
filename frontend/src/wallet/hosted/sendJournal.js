// sendJournal.js - durable, idempotent broadcast recovery for hosted-wallet sends.
//
// A browser can suspend or kill wallet.covex.studio after the node accepts a transaction but
// before the page receives the answer. The only safe recovery is to retain and replay the exact
// signed transaction. Signing a replacement can pay twice. This module owns that boundary:
//
//   signed       exact body + deterministic txid stored, no network I/O has started
//   broadcasting durable marker stored before the first POST
//   accepted     a node returned this same deterministic txid
//   unknown      a POST may have succeeded, so a fresh signature is blocked
//
// Only public transaction data is stored. Seed material and private keys never enter this file.

import { explorerTxUrl } from '../core/explorer.js';
import { broadcastTransaction, transactionIdFor } from '../core/broadcast.js';
import { decodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';

export const HOSTED_SEND_JOURNAL_KEY = 'covex.hostedSendJournal.v1';

const JOURNAL_VERSION = 2;
const JOURNAL_LOCK_NAME = 'covex.hostedSendJournal.v1.lock';
const MAX_OPERATIONS = 24;
const MAX_SIGNED_TRANSACTION_CHARS = 256_000;
const TXID_RE = /^[0-9a-f]{64}$/;
const STATES = new Set(['signed', 'broadcasting', 'accepted', 'unknown']);
const OPERATION_TYPES = new Set(['send', 'covenant']);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalKaspaAddress(raw, label) {
  const address = String(raw ?? '').trim();
  try { decodeKaspaAddress(address); } catch (error) {
    throw new Error(`The ${label} is not a valid mainnet Kaspa address.`, { cause: error });
  }
  // Kaspa cashaddr treats an all-uppercase and all-lowercase spelling as the same address.
  // Keys must do the same or case alone can bypass a retained accepted/UNKNOWN record.
  return address.toLowerCase();
}

function normalizedIntent(raw) {
  const origin = String(raw?.origin ?? '').trim();
  const fromAddress = canonicalKaspaAddress(raw?.fromAddress, 'sender');
  const toAddress = canonicalKaspaAddress(raw?.toAddress, 'recipient');
  let sompi;
  try { sompi = BigInt(String(raw?.sompi ?? '').trim()); } catch { sompi = 0n; }
  let parsed;
  try { parsed = new URL(origin); } catch { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.origin !== origin) {
    throw new Error('A hosted send needs the browser-reported http(s) origin.');
  }
  if (sompi <= 0n) {
    throw new Error('A hosted send needs sender, recipient, and a positive integer sompi amount.');
  }
  const note = String(raw?.note ?? '').trim();
  return { origin, fromAddress, toAddress, sompi: sompi.toString(), ...(note ? { note } : {}) };
}

function intentKey(intent) {
  // A payment note (t184u) is part of what was paid for, so it separates records; a send with
  // no note keeps exactly its old key.
  const base = `${intent.origin}\n${intent.fromAddress}\n${intent.toAddress}\n${intent.sompi}`;
  return intent.note ? `${base}\n${intent.note}` : base;
}

/** Stable identity for the coins a transaction will spend, independent of signature bytes. */
export function hostedInputKey(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('A recoverable transaction must spend at least one input.');
  }
  const outpoints = inputs.map((input, index) => {
    const outpoint = input?.previousOutpoint || input;
    const txid = String(outpoint?.transactionId ?? outpoint?.txid ?? '').trim().toLowerCase();
    const rawOutputIndex = outpoint?.index ?? input?.outputIndex;
    const outputIndexTypeIsSafe = typeof rawOutputIndex === 'bigint'
      || (typeof rawOutputIndex === 'number' && Number.isSafeInteger(rawOutputIndex))
      || (typeof rawOutputIndex === 'string' && /^[0-9]+$/.test(rawOutputIndex.trim()));
    let outputIndex;
    try { outputIndex = BigInt(rawOutputIndex); } catch { outputIndex = -1n; }
    if (!TXID_RE.test(txid)
      || !outputIndexTypeIsSafe
      || outputIndex < 0n || outputIndex > 0xffffffffn) {
      throw new Error(`Transaction input ${index} has an invalid outpoint.`);
    }
    return `${txid}:${outputIndex.toString()}`;
  }).sort();
  if (new Set(outpoints).size !== outpoints.length) {
    throw new Error('A recoverable transaction contains the same outpoint more than once.');
  }
  return outpoints.join('|');
}

function canonicalInputKey(inputValue) {
  if (Array.isArray(inputValue)) return hostedInputKey(inputValue);
  if (typeof inputValue !== 'string' || inputValue.length === 0) {
    throw new Error('A recoverable transaction needs a canonical input key.');
  }
  const inputs = inputValue.split('|').map((entry, index) => {
    const match = /^([0-9a-fA-F]{64}):([0-9]+)$/.exec(entry);
    if (!match) throw new Error(`Input key entry ${index} is malformed.`);
    let outputIndex;
    try { outputIndex = BigInt(match[2]); } catch { outputIndex = -1n; }
    if (outputIndex < 0n || outputIndex > 0xffffffffn) {
      throw new Error(`Input key entry ${index} has an invalid output index.`);
    }
    return {
      previousOutpoint: { transactionId: match[1].toLowerCase(), index: outputIndex.toString() },
    };
  });
  return hostedInputKey(inputs);
}

function inputKeysOverlap(left, right) {
  const leftSet = new Set(canonicalInputKey(left).split('|'));
  return canonicalInputKey(right).split('|').some((outpoint) => leftSet.has(outpoint));
}

function transactionInputKey(restTransaction) {
  return hostedInputKey(restTransaction?.transaction?.inputs);
}

function normalizedRequest(raw) {
  const origin = String(raw?.origin ?? '').trim();
  let toAddress;
  try { toAddress = canonicalKaspaAddress(raw?.toAddress, 'recipient'); } catch { return null; }
  let sompi;
  try { sompi = BigInt(String(raw?.sompi ?? '').trim()); } catch { sompi = 0n; }
  let parsed;
  try { parsed = new URL(origin); } catch { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.origin !== origin || sompi <= 0n) {
    return null;
  }
  const note = String(raw?.note ?? '').trim();
  return { origin, toAddress, sompi: sompi.toString(), ...(note ? { note } : {}) };
}

function unknownOutcome(operation, detail = operation.error) {
  const prefix = detail || 'The node did not return a final verdict.';
  const error = new Error(
    `${prefix} The broadcast outcome is UNKNOWN for transaction ${operation.txid}. `
      + `Check ${explorerTxUrl(operation.txid, 'mainnet')} before sending again.`,
  );
  error.outcomeUnknown = true;
  error.txid = operation.txid;
  return error;
}

function acceptedReceiptError(operation) {
  const error = new Error(
    `A matching transaction was already accepted as ${operation.txid}. `
      + 'Use its saved receipt, or clear that receipt after checking the explorer before creating a new transaction.',
  );
  error.acceptedReceipt = true;
  error.txid = operation.txid;
  return error;
}

function safeError(error) {
  return String(error?.message || error || 'Unknown broadcast error').slice(0, 1000);
}

/** Refuse to sign if the transaction rebuilt at click time is not the one shown to the user. */
export function assertSendPreviewUnchanged(expected, rebuilt) {
  const before = String(expected?.binding ?? '');
  const after = String(rebuilt?.binding ?? '');
  if (!TXID_RE.test(before) || !TXID_RE.test(after) || before !== after) {
    throw new Error('The spendable inputs or transaction changed after the preview. Review it again before signing.');
  }
  return true;
}

/**
 * @param {object} [cfg]
 * @param {Storage} [cfg.storage] localStorage in production; injectable for pure tests
 * @param {(tx:object)=>Promise<string>} [cfg.broadcast]
 * @param {(tx:object)=>string} [cfg.computeTransactionId]
 * @param {()=>number} [cfg.now]
 * @param {()=>string} [cfg.newId]
 * @param {()=>void} [cfg.onChange]
 * @param {{request(name:string, callback:Function):Promise<any>}} [cfg.lockManager]
 */
export function createHostedSendJournal(cfg = {}) {
  let storage = cfg.storage;
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch { storage = null; }
  }
  const broadcast = cfg.broadcast ?? ((transaction) => broadcastTransaction(transaction));
  const computeTransactionId = cfg.computeTransactionId ?? transactionIdFor;
  const now = cfg.now ?? (() => Date.now());
  const newId = cfg.newId ?? (() => globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  const onChange = cfg.onChange ?? (() => {});
  let lockManager = cfg.lockManager;
  if (lockManager === undefined) {
    try { lockManager = globalThis.navigator?.locks; } catch { lockManager = null; }
  }
  const operations = new Map();
  const tasks = new Map();
  let storageFailure = null;
  let lockHeld = false;

  function reportChange() {
    try { onChange(); } catch { /* rendering cannot weaken the journal */ }
  }

  function validStoredOperation(raw) {
    if (!raw || typeof raw !== 'object' || !STATES.has(raw.state)) return null;
    const id = typeof raw.id === 'string' && raw.id.length <= 200 ? raw.id : null;
    const createdAt = Number(raw.createdAt);
    const updatedAt = Number(raw.updatedAt);
    if (!id || ![createdAt, updatedAt].every(Number.isFinite) || updatedAt < createdAt) return null;
    let intent;
    let restTransaction;
    let computed;
    let computedInputKey;
    try {
      intent = normalizedIntent(raw.intent);
      restTransaction = clone(raw.restTransaction);
      if (JSON.stringify(restTransaction).length > MAX_SIGNED_TRANSACTION_CHARS) return null;
      computed = computeTransactionId(restTransaction);
      computedInputKey = transactionInputKey(restTransaction);
    } catch { return null; }
    const txid = String(raw.txid ?? '').toLowerCase();
    if (!TXID_RE.test(txid) || computed !== txid) return null;
    if (raw.inputKey !== undefined && raw.inputKey !== computedInputKey) return null;
    const operationType = raw.operationType === undefined ? 'send' : String(raw.operationType);
    if (!OPERATION_TYPES.has(operationType)) return null;
    return {
      id,
      intent,
      intentKey: intentKey(intent),
      txid,
      inputKey: computedInputKey,
      operationType,
      state: raw.state,
      restTransaction,
      createdAt,
      updatedAt,
      error: raw.error ? String(raw.error).slice(0, 1000) : null,
      restored: true,
    };
  }

  function reloadFromStorage() {
    if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
      storageFailure = new Error('Durable transaction recovery storage is unavailable.');
      return;
    }
    try {
      const text = storage.getItem(HOSTED_SEND_JOURNAL_KEY);
      if (text == null) {
        operations.clear();
        return;
      }
      const value = JSON.parse(text);
      // v1 records carried a wall-clock expiresAt field. Time never proves a submitted
      // transaction was rejected, so retain those records and simply ignore that field.
      if (!value || ![1, JOURNAL_VERSION].includes(value.version) || !Array.isArray(value.operations)) {
        throw new Error('The saved transaction journal has an unsupported format.');
      }
      if (value.operations.length > MAX_OPERATIONS) {
        throw new Error('The saved transaction journal exceeds its bounded operation count.');
      }
      const restored = new Map();
      const restoredIntents = new Set();
      const restoredInputs = [];
      for (const raw of value.operations) {
        const operation = validStoredOperation(raw);
        if (!operation || restored.has(operation.id)
          || restoredIntents.has(operation.intentKey)
          || restoredInputs.some((inputKey) => inputKeysOverlap(inputKey, operation.inputKey))) {
          throw new Error('The saved transaction journal contains an invalid active record.');
        }
        restored.set(operation.id, operation);
        restoredIntents.add(operation.intentKey);
        restoredInputs.push(operation.inputKey);
      }
      operations.clear();
      for (const operation of restored.values()) operations.set(operation.id, operation);
    } catch (error) {
      storageFailure = new Error('Durable transaction recovery storage could not be read.', { cause: error });
    }
  }

  function snapshot() {
    return {
      version: JOURNAL_VERSION,
      operations: [...operations.values()].map((operation) => ({
        id: operation.id,
        intent: operation.intent,
        txid: operation.txid,
        inputKey: operation.inputKey,
        operationType: operation.operationType,
        state: operation.state,
        restTransaction: operation.restTransaction,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
        error: operation.error,
      })),
    };
  }

  function persist() {
    if (storageFailure) throw storageFailure;
    if (!lockHeld) throw new Error('Transaction journal writes require the cross-tab wallet lock.');
    try {
      storage.setItem(HOSTED_SEND_JOURNAL_KEY, JSON.stringify(snapshot()));
    } catch (error) {
      storageFailure = new Error('Durable transaction recovery storage could not be written.', { cause: error });
      throw storageFailure;
    }
  }

  function find(intentValue) {
    let intent;
    try { intent = normalizedIntent(intentValue); } catch { return null; }
    const key = intentKey(intent);
    return [...operations.values()]
      .filter((operation) => operation.intentKey === key)
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  }

  // A restarted hosted wallet is locked and deliberately does not derive its address until the
  // user unlocks. This partial lookup is therefore discovery only: it may explain that durable
  // recovery exists, but it must never authorize returning a receipt. Wallet replacement keeps
  // public receipts, so only findRequestForSender can bind one to the currently unlocked wallet.
  function findRequest(requestValue) {
    const request = normalizedRequest(requestValue);
    if (!request) return null;
    return [...operations.values()]
      .filter((operation) => operation.intent.origin === request.origin
        && operation.intent.toAddress === request.toAddress
        && operation.intent.sompi === request.sompi
        && (operation.intent.note || '') === (request.note || ''))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  }

  function findRequestForSender(requestValue, fromAddress) {
    const request = normalizedRequest(requestValue);
    if (!request) return null;
    try {
      return find({ ...request, fromAddress });
    } catch {
      return null;
    }
  }

  function findInputs(inputValue) {
    let key;
    try { key = canonicalInputKey(inputValue); } catch { return null; }
    return [...operations.values()]
      .filter((operation) => inputKeysOverlap(operation.inputKey, key))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  }

  function list() {
    return [...operations.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((operation) => clone({
        id: operation.id,
        intent: operation.intent,
        txid: operation.txid,
        inputKey: operation.inputKey,
        operationType: operation.operationType,
        state: operation.state,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
        error: operation.error,
        restored: operation.restored,
      }));
  }

  function status() {
    return {
      available: !storageFailure,
      error: storageFailure?.message || null,
      operations: list(),
    };
  }

  function assertReady() {
    if (storageFailure) {
      throw new Error(
        'Covex Wallet cannot safely store transaction recovery data. Nothing was signed or broadcast. Reload the wallet and try again.',
        { cause: storageFailure },
      );
    }
  }

  async function withJournalLock(fn) {
    assertReady();
    if (!lockManager || typeof lockManager.request !== 'function') {
      storageFailure = new Error('Cross-tab transaction locking is unavailable in this browser.');
      reportChange();
      assertReady();
    }
    let entered = false;
    try {
      return await lockManager.request(JOURNAL_LOCK_NAME, async () => {
        entered = true;
        lockHeld = true;
        try {
          // Another tab may have changed the journal while this context waited. The locked
          // storage snapshot, never the stale in-memory map, decides whether signing is allowed.
          reloadFromStorage();
          assertReady();
          return await fn();
        } finally {
          lockHeld = false;
        }
      });
    } catch (error) {
      if (!entered) {
        storageFailure = new Error('Cross-tab transaction locking failed. Nothing was signed or broadcast.', { cause: error });
        reportChange();
        assertReady();
      }
      throw error;
    }
  }

  async function recordOutcome(operation, state, error = null) {
    operation.state = state;
    operation.updatedAt = now();
    operation.error = error ? safeError(error) : null;
    try { persist(); } catch {
      // The pre-I/O `broadcasting` record is still on disk. A reload will treat any later
      // rejection as UNKNOWN, which is the safe outcome. In this page, storageFailure blocks
      // every new signature while the known result remains visible.
    }
    reportChange();
  }

  async function runLocked(operation) {
    if (!lockHeld) throw new Error('Transaction recovery must run under the cross-tab wallet lock.');
    if (operation.state === 'accepted') return operation.txid;
    if (operation.state === 'unknown') throw unknownOutcome(operation);
    const current = tasks.get(operation.id);
    if (current) return current;

    const task = (async () => {
      const priorState = operation.state;
      const priorAttemptMayHaveRun = priorState === 'broadcasting';
      operation.state = 'broadcasting';
      operation.updatedAt = now();
      try {
        // This durable transition happens before POST. If it cannot be written, no request is
        // issued now, but the exact signed transaction stays in the earlier recoverable state.
        persist();
      } catch (error) {
        // A reload will recover that earlier record and can submit it later. Calling this a safe
        // failure would let the owner create a replacement before exact recovery runs.
        operation.state = priorState;
        operation.updatedAt = now();
        operation.error = `No POST ran in this wallet session, but the signed transaction remains queued for exact recovery and may be submitted after reload: ${safeError(error)}`;
        reportChange();
        throw unknownOutcome(operation, operation.error);
      }
      reportChange();

      try {
        const returned = String(await broadcast(operation.restTransaction)).toLowerCase();
        if (returned !== operation.txid) {
          throw unknownOutcome(operation, `A node returned a different transaction id (${returned}).`);
        }
        await recordOutcome(operation, 'accepted');
        return operation.txid;
      } catch (error) {
        if (error?.outcomeUnknown || priorAttemptMayHaveRun) {
          await recordOutcome(operation, 'unknown', error);
          throw unknownOutcome(operation, safeError(error));
        }
        // A brand-new operation reached the node once and received a definitive rejection.
        // It is safe to allow another reviewed attempt only if that result can be persisted.
        operations.delete(operation.id);
        try {
          persist();
        } catch (persistError) {
          operation.state = 'unknown';
          operation.updatedAt = now();
          operation.error = `The node rejected this transaction, but the wallet could not safely record that result: ${safeError(persistError)}`;
          operations.set(operation.id, operation);
          reportChange();
          throw unknownOutcome(operation, 'The node rejected this transaction, but the wallet could not safely record that result.');
        }
        reportChange();
        throw error;
      }
    })().finally(() => tasks.delete(operation.id));
    tasks.set(operation.id, task);
    return task;
  }

  async function submit({
    intent: rawIntent,
    restTransaction,
    sign,
    operationType = 'send',
    inputKey: expectedInputKey,
  }) {
    const intent = normalizedIntent(rawIntent);
    const expectedCanonicalInputKey = expectedInputKey === undefined
      ? undefined
      : canonicalInputKey(expectedInputKey);
    if (!OPERATION_TYPES.has(operationType)) throw new Error(`Unknown transaction recovery type ${operationType}.`);
    if ((typeof sign === 'function') === (restTransaction !== undefined)) {
      throw new Error('Transaction recovery needs exactly one signed transaction or signing callback.');
    }
    return withJournalLock(async () => {
      const previous = find(intent);
      if (previous) {
        if (previous.state === 'accepted') throw acceptedReceiptError(previous);
        return runLocked(previous);
      }
      if (expectedCanonicalInputKey !== undefined) {
        const previousInputs = findInputs(expectedCanonicalInputKey);
        if (previousInputs) {
          if (previousInputs.state === 'accepted') throw acceptedReceiptError(previousInputs);
          return runLocked(previousInputs);
        }
      }

      // The callback executes only after this tab owns the cross-context lock and has re-read
      // storage. A second tab therefore cannot create a second signature around a newly stored
      // in-flight or UNKNOWN transaction.
      const signedResult = typeof sign === 'function' ? await sign() : restTransaction;
      const suppliedTransaction = signedResult?.restTransaction ?? signedResult;
      let serialized;
      let signed;
      try {
        signed = clone(suppliedTransaction);
        serialized = JSON.stringify(signed);
      } catch (error) {
        throw new Error('The signed transaction could not be serialized for safe recovery.', { cause: error });
      }
      if (serialized.length > MAX_SIGNED_TRANSACTION_CHARS) {
        throw new Error('The signed transaction is too large for safe browser recovery. Nothing was submitted.');
      }
      const txid = computeTransactionId(signed);
      const inputKey = transactionInputKey(signed);
      if (expectedCanonicalInputKey !== undefined && inputKey !== expectedCanonicalInputKey) {
        throw new Error('The signed transaction inputs changed after the recovery check. Nothing was broadcast.');
      }
      const previousInputs = findInputs(inputKey);
      if (previousInputs) {
        if (previousInputs.state === 'accepted') throw acceptedReceiptError(previousInputs);
        return runLocked(previousInputs);
      }
      const id = String(newId());
      if (!id || id.length > 200 || operations.has(id)) {
        throw new Error('Could not create a unique transaction recovery record. Nothing was submitted.');
      }
      if (operations.size >= MAX_OPERATIONS) {
        throw new Error('Too many transaction records are retained. Clear checked terminal receipts before sending again.');
      }
      const createdAt = now();
      const operation = {
        id,
        intent,
        intentKey: intentKey(intent),
        txid,
        inputKey,
        operationType,
        state: 'signed',
        restTransaction: signed,
        createdAt,
        updatedAt: createdAt,
        error: null,
        restored: false,
      };
      operations.set(id, operation);
      try {
        // Money boundary: exact signed bytes and local txid are durable before network I/O.
        persist();
      } catch (error) {
        operations.delete(id);
        reportChange();
        throw new Error('The wallet could not safely save the signed transaction. Nothing was broadcast.', { cause: error });
      }
      reportChange();
      return runLocked(operation);
    });
  }

  async function resume(operation) {
    const wantedId = String(operation?.id ?? '');
    return withJournalLock(async () => {
      const current = operations.get(wantedId);
      if (!current) throw new Error('This transaction recovery record was cleared in another wallet tab.');
      return runLocked(current);
    });
  }

  async function recover() {
    return withJournalLock(async () => {
      const recoverable = [...operations.values()]
        .filter((operation) => operation.state === 'signed' || operation.state === 'broadcasting');
      const results = [];
      for (const operation of recoverable) {
        try { results.push({ status: 'fulfilled', value: await runLocked(operation) }); }
        catch (reason) { results.push({ status: 'rejected', reason }); }
      }
      return results;
    });
  }

  async function dismiss(id) {
    return withJournalLock(async () => {
      const operation = operations.get(String(id));
      if (!operation) return false;
      if (operation.state !== 'accepted' && operation.state !== 'unknown') {
        throw new Error('A transaction can be cleared only after it reaches a terminal result.');
      }
      operations.delete(operation.id);
      try {
        // Removing UNKNOWN is itself a money boundary. If this write fails, restore the record
        // in memory and keep new signing disabled, so a click can never clear only the pixels.
        persist();
      } catch (error) {
        operations.set(operation.id, operation);
        reportChange();
        throw new Error('The transaction record could not be cleared safely. It remains active.', { cause: error });
      }
      reportChange();
      return true;
    });
  }

  async function sync() {
    try {
      return await withJournalLock(async () => {
        // withJournalLock re-reads the complete durable snapshot while this context owns the
        // same lock writers use. A storage-event listener can call sync so receipts written by a
        // sibling wallet tab become visible without permitting an unlocked, stale partial read.
        reportChange();
        return status();
      });
    } catch (error) {
      reportChange();
      throw error;
    }
  }

  reloadFromStorage();
  if (!storageFailure && (!lockManager || typeof lockManager.request !== 'function')) {
    storageFailure = new Error('Cross-tab transaction locking is unavailable in this browser.');
  }
  return {
    submit,
    recover,
    resume,
    find,
    findRequest,
    findRequestForSender,
    findInputs,
    list,
    status,
    sync,
    assertReady,
    dismiss,
  };
}
