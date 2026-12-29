// Hosted payments. Persist only the intended action and public receipt.
// A signed body belongs to one active click and never survives a reload.
// A saved signed marker alone predates any POST. A broadcasting marker
// becomes unknown after a restart. Neither can initiate a second POST.

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { matchesIndexedSpend, pendingChain, reservationBlocked } from '../core/pendingChain.js';
import { explorerTxUrl } from '../core/explorer.js';
import { broadcastTransaction, transactionIdFor } from '../core/broadcast.js';
import { decodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';

export const HOSTED_SEND_JOURNAL_KEY = 'covex.hostedSendJournal.v1';

const JOURNAL_VERSION = 3;
const JOURNAL_LOCK_NAME = 'covex.hostedSendJournal.v1.lock';
const MAX_OPERATIONS = 24;
const MAX_SIGNED_TRANSACTION_CHARS = 256_000;
const TXID_RE = /^[0-9a-f]{64}$/;
const STATES = new Set(['signed', 'broadcasting', 'accepted', 'unknown', 'interrupted']);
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

function fingerprint(value) {
  return bytesToHex(sha256(new TextEncoder().encode(value)));
}

function paymentNote(raw) {
  const note = String(raw?.note ?? '').trim();
  return note ? { noteDigest: fingerprint(note) } : {};
}

function exactAmount(value) {
  if ((typeof value === 'number' && !Number.isSafeInteger(value)) ||
      !['number','string','bigint'].includes(typeof value) || !/^[0-9]{1,20}$/.test(String(value))) return 0n;
  const amount = BigInt(value);
  return amount <= 0xffffffffffffffffn ? amount : 0n;
}

function normalizedIntent(raw) {
  const origin = String(raw?.origin ?? '').trim();
  const fromAddress = canonicalKaspaAddress(raw?.fromAddress, 'sender');
  const toAddress = canonicalKaspaAddress(raw?.toAddress, 'recipient');
  const sompi = exactAmount(raw?.sompi);
  let parsed;
  try { parsed = new URL(origin); } catch { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.origin !== origin) {
    throw new Error('A hosted send needs the browser-reported http(s) origin.');
  }
  if (sompi <= 0n) {
    throw new Error('A hosted send needs sender, recipient, and a positive integer sompi amount.');
  }
  return { origin, fromAddress, toAddress, sompi: sompi.toString(), ...paymentNote(raw) };
}

function intentKey(intent) {
  // A payment note (t184u) is part of what was paid for, so it separates records; a send with
  // no note keeps exactly its old key.
  const base = `${intent.origin}\n${intent.fromAddress}\n${intent.toAddress}\n${intent.sompi}`;
  return intent.noteDigest ? `${base}\n${intent.noteDigest}` : base;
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
  const sompi = exactAmount(raw?.sompi);
  let parsed;
  try { parsed = new URL(origin); } catch { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.origin !== origin || sompi <= 0n) {
    return null;
  }
  return { origin, toAddress, sompi: sompi.toString(), ...paymentNote(raw) };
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
  const broadcast = cfg.broadcast ?? broadcastTransaction;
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
  let needsMigration = false;

  function reportChange() {
    try { onChange(); } catch { /* rendering cannot weaken the journal */ }
  }

  // Detect accidental record corruption, including changes to the status.
  // Local storage is never evidence of a chain result.
  function receiptDigest(record) {
    return fingerprint(JSON.stringify([record.id, intentKey(record.intent), record.txid, record.inputKey,
      record.operationType, record.state, record.createdAt, record.updatedAt]));
  }

  function validStoredOperation(raw, version) {
    if (!raw || typeof raw !== 'object' || !STATES.has(raw.state)) return null;
    const id = typeof raw.id === 'string' && raw.id.length <= 200 ? raw.id : null;
    const createdAt = Number(raw.createdAt);
    const updatedAt = Number(raw.updatedAt);
    if (!id || ![createdAt, updatedAt].every(Number.isFinite) || updatedAt < createdAt) return null;
    const txid = String(raw.txid ?? '').toLowerCase();
    if (!TXID_RE.test(txid)) return null;
    let intent;
    let computedInputKey;
    try {
      intent = normalizedIntent(raw.intent);
      if (version === JOURNAL_VERSION) {
        if (raw.restTransaction !== undefined || raw.intent.note !== undefined ||
            raw.receiptDigest !== receiptDigest(raw)) return null;
        if (raw.intent.noteDigest !== undefined) {
          if (!TXID_RE.test(raw.intent.noteDigest)) return null;
          intent.noteDigest = raw.intent.noteDigest;
        }
        computedInputKey = canonicalInputKey(raw.inputKey);
      } else {
        // Validate legacy signed records without ever using them to send.
        if (JSON.stringify(raw.restTransaction).length > MAX_SIGNED_TRANSACTION_CHARS ||
            computeTransactionId(raw.restTransaction) !== txid) return null;
        computedInputKey = transactionInputKey(raw.restTransaction);
      }
    } catch { return null; }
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
      state: raw.state === 'broadcasting' ? 'unknown' : raw.state === 'signed' ? 'interrupted' : raw.state,
      createdAt,
      updatedAt,
      error: null,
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
      if (!value || ![1, 2, JOURNAL_VERSION].includes(value.version) || !Array.isArray(value.operations)) {
        throw new Error('The saved transaction journal has an unsupported format.');
      }
      if (value.operations.length > MAX_OPERATIONS) {
        throw new Error('The saved transaction journal exceeds its bounded operation count.');
      }
      const restored = new Map();
      const restoredIntents = new Set();
      const restoredInputs = [];
      for (const raw of value.operations) {
        const operation = validStoredOperation(raw, value.version);
        if (!operation || restored.has(operation.id)
          || restoredIntents.has(operation.intentKey)
          || restoredInputs.some((inputKey) => inputKeysOverlap(inputKey, operation.inputKey))) {
          throw new Error('The saved transaction journal contains an invalid active record.');
        }
        restored.set(operation.id, operation);
        restoredIntents.add(operation.intentKey);
        restoredInputs.push(operation.inputKey);
      }
      needsMigration = value.version !== JOURNAL_VERSION ||
        value.operations.some(row => row.state === 'signed' || row.state === 'broadcasting');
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
        receiptDigest: receiptDigest(operation),
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
      })),
    };
  }

  function persist() {
    if (storageFailure) throw storageFailure;
    if (!lockHeld) throw new Error('Transaction journal writes require the cross-tab wallet lock.');
    try {
      const text = JSON.stringify(snapshot());
      storage.setItem(HOSTED_SEND_JOURNAL_KEY, text);
      if (storage.getItem(HOSTED_SEND_JOURNAL_KEY) !== text) throw new Error('Journal write was not retained.');
      needsMigration = false;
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
        && operation.intent.noteDigest === request.noteDigest)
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
          if (needsMigration) persist();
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

  async function runLocked(operation, signed, accountAddress) {
    if (!lockHeld) throw new Error('Transaction recovery must run under the cross-tab wallet lock.');
    if (operation.state === 'accepted') return operation.txid;
    if (operation.state === 'unknown') throw unknownOutcome(operation);
    if (!signed || operation.state !== 'signed') {
      throw new Error('An interrupted review cannot send. Check Transaction recovery before starting a new review.');
    }
    const current = tasks.get(operation.id);
    if (current) return current;

    const task = (async () => {
      operation.state = 'broadcasting';
      operation.updatedAt = now();
      try {
        // Commit the possible-dispatch marker before any network call.
        persist();
      } catch (error) {
        operation.state = 'interrupted';
        operation.updatedAt = now();
        reportChange();
        throw new Error('Could not record the payment. Nothing was broadcast. Check Transaction recovery.', { cause:error });
      }
      reportChange();

      try {
        const returned = String(await broadcast(signed, {accountAddress})).toLowerCase();
        if (returned !== operation.txid) {
          throw unknownOutcome(operation, `A node returned a different transaction id (${returned}).`);
        }
        await recordOutcome(operation, 'accepted');
        return operation.txid;
      } catch (failure) {
        // A local conflict can report uncertainty for a different payment.
        // Only the reservation guard can prove that this ID never reached transport.
        const error = reservationBlocked(failure, operation.txid)
          ? Object.assign(new Error(`This payment was not submitted. ${failure.message}`), { beforeDispatch: true })
          : failure;
        if (error?.outcomeUnknown || (!error?.nodeVerdict && !error?.beforeDispatch)) {
          await recordOutcome(operation, 'unknown', error);
          throw unknownOutcome(operation, safeError(error));
        }
        // Persist a local refusal or definitive rejection before releasing the review.
        operations.delete(operation.id);
        try {
          persist();
        } catch (persistError) {
          operation.state = 'unknown';
          operation.updatedAt = now();
          const result = error.beforeDispatch ? 'Submission stopped locally' : 'The node rejected this transaction';
          const detail = `${result}, but the wallet could not safely record that result`;
          operation.error = `${detail}: ${safeError(persistError)}`;
          operations.set(operation.id, operation);
          reportChange();
          throw unknownOutcome(operation, `${detail}.`);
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
    accountAddress,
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
      const previous = [...operations.values()].find(operation => operation.intentKey === intentKey(intent));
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

      if (operations.size >= MAX_OPERATIONS) {
        throw new Error('Too many transaction records are retained. Clear checked terminal receipts before sending again.');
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
      const createdAt = now();
      const operation = {
        id,
        intent,
        intentKey: intentKey(intent),
        txid,
        inputKey,
        operationType,
        state: 'signed',
        createdAt,
        updatedAt: createdAt,
        error: null,
        restored: false,
      };
      operations.set(id, operation);
      try {
        // Record intent, input identities and deterministic ID before network I/O.
        persist();
      } catch (error) {
        operations.delete(id);
        reportChange();
        throw new Error('The wallet could not safely save the signed transaction. Nothing was broadcast.', { cause: error });
      }
      reportChange();
      return runLocked(operation, signed, accountAddress);
    });
  }

  async function resume(operation) {
    const wantedId = String(operation?.id ?? '');
    return withJournalLock(async () => {
      const current = operations.get(wantedId);
      if (!current || operation.txid !== current.txid ||
          operation.intent?.fromAddress !== current.intent.fromAddress ||
          intentKey(operation.intent) !== current.intentKey) {
        throw new Error('This transaction recovery record changed in another wallet tab.');
      }
      return runLocked(current);
    });
  }

  async function recover() {
    // The locked read migrates legacy records. Loading the wallet never
    // dispatches, looks up a transaction or prompts for approval.
    return withJournalLock(async () => list());
  }

  async function reconcile(id, observed) {
    return withJournalLock(async () => {
      const current = operations.get(String(id));
      if (!current || current.state !== 'unknown' ||
          !matchesIndexedSpend(current.txid, current.inputKey.split('|'), observed)) {
        throw new Error('Check transaction history. The indexed payment does not match the saved inputs.');
      }
      await pendingChain.reconcile(current.txid, observed);
      await recordOutcome(current, 'accepted');
      assertReady();
      return current.txid;
    });
  }

  async function dismiss(id) {
    return withJournalLock(async () => {
      const operation = operations.get(String(id));
      if (!operation) return false;
      if (operation.state !== 'accepted' && operation.state !== 'interrupted') {
        throw new Error('Check the transaction first. An unresolved payment cannot be cleared.');
      }
      operations.delete(operation.id);
      try {
        // Removing a receipt is itself a money boundary. If this write fails, restore the record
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
    reconcile,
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
