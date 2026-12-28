// workerRouter.js - the service worker's message router, as a pure testable module.
//
// THIS IS THE PRIVILEGE BOUNDARY. Two classes of sender exist:
// - the extension's own pages (popup or popup.html in a tab): sender.id matches
//     AND sender.origin/url is the exact origin of our bundled page;
// - content scripts relaying for web pages: sender.id matches but a tab is present -
//     may call PAGE_* ONLY, and their origin is taken from sender.origin/sender.url,
//     NEVER from the message body (a page could write any origin it likes into a
//     message; it cannot forge what chrome reports about the sender).
//
// Page requests that need consent (connect, sign, send) do not resolve directly: they
// park in a pending queue and the popup is summoned. The POPUP approves or denies by id,
// which resolves the page's promise. A page can therefore never approve itself, and a
// dead popup leaves an honest timeout, not a silent grant.
//
// chrome.* never appears here: the worker entry injects { runtimeId, openApprovalUi }.

import { explorerTxUrl } from '../core/explorer.js';
import { PAGE_MESSAGES, POPUP_MESSAGES, isReviewRequest, envelopeDefect, makeResponse, makeError } from './messages.js';
import {
  APPROVAL_CANCELLED_ERROR,
  APPROVAL_DECISION_TIMEOUT_MS,
  APPROVAL_INTERRUPTED_ERROR,
  APPROVAL_STORE_VERSION,
  APPROVAL_TIMEOUT_ERROR,
  approvalExpiresAt,
  approvalMetadata,
  approvalRemainingMs,
  approvalStoreEnvelope,
  createApprovalId,
  readApprovalStoreEnvelope,
  readSendOperations,
  sendReceipt,
  reviewSnapshot,
  SEND_OPERATION_RETENTION_MS,
} from './approvalContract.js';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { assertRecentSpend } from '../core/index.js';
import { matchesIndexedSpend, pendingChain, reservationBlocked } from '../core/pendingChain.js';
import { broadcastTransaction, transactionIdFor } from '../core/broadcast.js';
import { decodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';
import { messageOptions, messageBytes, isPlainMessage, assertMessageSignable } from '../core/signMessage.js';

export const APPROVAL_TIMEOUT_MS = APPROVAL_DECISION_TIMEOUT_MS;
export const APPROVAL_KINDS = Object.freeze({ CONNECT: 'connect', SIGN_PSKT: 'signPskt', SEND: 'send', SIGN_MESSAGE: 'signMessage' });

export function createWorkerRouter({
  keyring,
  runtimeId,
  extensionUrl = `chrome-extension://${runtimeId}/`,
  openApprovalUi,
  fetchBalanceSompi,
  lookupTransaction,
  approvalStore = null,
  now = () => Date.now(),
  newApprovalId = () => createApprovalId(),
  onPersistenceError = () => {},
  broadcastSignedTransaction = broadcastTransaction,
  computeTransactionId = transactionIdFor,
  // Development builds only. The shipped extension never sets it, so http pages are refused.
  allowDevHttp = false,
}) {
  if (!keyring) throw new Error('createWorkerRouter needs the session keyring');

  // Firefox uses a generated moz-extension UUID as its URL host. That host is not
  // chrome.runtime.id (the add-on ID), so obtain it from runtime.getURL('/') instead.
  // URL.origin is "null" for extension schemes; compare parsed protocol + host.
  function extensionOrigin(raw) {
    try {
      const url = new URL(raw);
      return ['chrome-extension:', 'moz-extension:'].includes(url.protocol)
        ? `${url.protocol}//${url.host}` : null;
    } catch { return null; }
  }
  const ownOrigin = extensionOrigin(extensionUrl);
  if (!ownOrigin) throw new Error('createWorkerRouter needs a valid extension URL');

  // id -> live approval, or restored metadata marked interrupted. A restored entry
  // never has a resolver or payload, and can only be dismissed. That prevents a
  // stale popup from approving a new request after an MV3 worker restart.
  const pending = new Map();
  // A grant removed from durable storage is still revocable until the
  // synchronous hand-off to signing. Never expose it as a second prompt.
  const consuming = new Map();
  const requesterOf = sender => JSON.stringify([sender.tab?.id, sender.frameId, sender.documentId]);
  // A page can cancel while an account read is still in progress. Bind that
  // cancellation to an existing admission only, never to a future attempt.
  const admitting = new Map();
  const admissionKey = (origin, id) => JSON.stringify([origin, String(id)]);
  const sendOperations = new Map();
  const sendReviews = new Map();
  const originAuthorizationTails = new Map();
  const revokingOrigins = new Map();
  const originAuthorizationEpochs = new Map();
  const knownKinds = new Set(Object.values(APPROVAL_KINDS));
  const knownSendStates = new Set(['signed', 'broadcasting', 'accepted', 'unknown', 'rejected', 'interrupted']);
  const MAX_SEND_OPERATIONS = 32;
  const MAX_SIGNED_TRANSACTION_CHARS = 256_000;
  let approvalPersistenceError = null;
  let persistence = Promise.resolve();

  /** Serialize connection approval, final signature creation, and durable revoke for one
   *  browser-reported origin. A queued old approval can never run after a revoke ack. */
  async function withOriginAuthorization(origin, task) {
    const prior = originAuthorizationTails.get(origin) || Promise.resolve();
    let release;
    const tail = new Promise((resolve) => { release = resolve; });
    originAuthorizationTails.set(origin, tail);
    await prior;
    try {
      return await task();
    } finally {
      release();
      if (originAuthorizationTails.get(origin) === tail) originAuthorizationTails.delete(origin);
    }
  }

  function beginRevoke(origin) {
    originAuthorizationEpochs.set(origin, (originAuthorizationEpochs.get(origin) || 0) + 1);
    revokingOrigins.set(origin, (revokingOrigins.get(origin) || 0) + 1);
  }

  function endRevoke(origin) {
    const remaining = (revokingOrigins.get(origin) || 1) - 1;
    if (remaining > 0) revokingOrigins.set(origin, remaining);
    else revokingOrigins.delete(origin);
  }

  function authorizationEpoch(origin) {
    return originAuthorizationEpochs.get(origin) || 0;
  }

  function assertAdmissionCurrent(origin, admission) {
    if (admission.cancelled) throw new Error(APPROVAL_CANCELLED_ERROR);
    if (revokingOrigins.has(origin) || authorizationEpoch(origin) !== admission.epoch) {
      throw new Error('Covex Wallet disconnected this site while the request was starting. Connect again and retry.');
    }
  }

  function reportPersistenceError(error) {
    try { onPersistenceError(error); } catch { /* reporting must not break routing */ }
  }

  // Audit W-01: the same scheme rule as the hosted wallet. A plain http page can be rewritten by
  // anyone on the network path, so it is not a page origin. A development build may opt in to
  // http on the loopback hosts only.
  function permittedPageScheme(parsed) {
    if (parsed.protocol === 'https:') return true;
    return allowDevHttp === true && parsed.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  }

  function safePageOrigin(raw) {
    try {
      const value = String(raw);
      const parsed = new URL(value);
      return permittedPageScheme(parsed) && parsed.origin === value ? value : null;
    } catch { return null; }
  }

  function validRestoredApproval(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id.length <= 200 ? raw.id : null;
    const requestId = (typeof raw.requestId === 'string' || typeof raw.requestId === 'number')
      && String(raw.requestId).length <= 200 ? String(raw.requestId) : null;
    const origin = safePageOrigin(raw.origin);
    const createdAt = Number(raw.createdAt);
    const expiresAt = raw.expiresAt === null || raw.expiresAt === undefined
      ? null
      : Number(raw.expiresAt);
    if (!id || !requestId || !origin || !knownKinds.has(raw.kind)) return null;
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return null;
    if (expiresAt !== approvalExpiresAt(createdAt, raw.kind) || approvalRemainingMs(expiresAt, now()) <= 0) return null;
    return {
      id, requestId, kind: raw.kind, origin, createdAt, expiresAt,
      interrupted: true, payload: null, resolve: null, reject: null, timer: null,
    };
  }

  function normalizedSendIntent(raw) {
    let toAddress = typeof raw?.toAddress === 'string' ? raw.toAddress.trim() : '';
    let sompi;
    try { sompi = BigInt(String(raw?.sompi ?? raw?.amountSompi ?? '').trim()); } catch { sompi = 0n; }
    if (!toAddress || sompi <= 0n) throw new Error('A send needs a recipient and a positive integer sompi amount.');
    if (/^covenant:[0-9a-f]{64}$/i.test(toAddress)) {
      toAddress = toAddress.toLowerCase();
    } else {
      // Kaspa cashaddr treats wholly upper/lower strings as the same address. Persist one
      // canonical spelling so changing case cannot bypass UNKNOWN or accepted-receipt blocks.
      decodeKaspaAddress(toAddress);
      toAddress = toAddress.toLowerCase();
    }
    return { toAddress, sompi: sompi.toString() };
  }

  function ownerTag(account) {
    return account ? bytesToHex(sha256(new TextEncoder().encode('mainnet:' + account.toLowerCase()))) : null;
  }

  function activeOwner() {
    if (keyring.locked()) return null;
    return ownerTag(keyring.receiveAddress().signingAddress);
  }

  function requireOwner(operation) {
    const current = activeOwner();
    if (!current || (operation.owner && operation.owner !== current)) {
      throw new Error('Unlock the wallet that made this payment to review it.');
    }
  }

  function signedByCurrentWallet(sign) {
    const owner = activeOwner();
    if (!owner) throw new Error('The wallet is locked. Unlock it before approving this request.');
    return { ...sign(), owner };
  }

  // These one-use reviews are deliberately memory-only. Restarting a worker
  // requires a fresh preview, even if the popup is still open.
  function previewPayment(params, kind = 'send') {
    const { preview } = kind === 'send' ? keyring.buildSend(params) : keyring.covenantPreview(params);
    const reviewId = createApprovalId();
    if (sendReviews.size >= 32) sendReviews.delete(sendReviews.keys().next().value);
    const reviewedAt = now();
    sendReviews.set(reviewId, {
      createdAt: reviewedAt, kind, binding: preview.binding, approvalId: params.approvalId ?? null,
      selected: kind === 'send' ? canonicalInputKey(preview.inputs) : requestedInputKey(params),
    });
    return { preview, reviewId, reviewedAt };
  }

  function consumeReview(params, kind, approvalId = null) {
    const review = sendReviews.get(params.reviewId);
    sendReviews.delete(params.reviewId);
    const current = now();
    const age = review ? current - review.createdAt : Infinity;
    if (!review || !Number.isFinite(age) || age < 0 || age >= APPROVAL_TIMEOUT_MS ||
        review.kind !== kind || review.approvalId !== approvalId || params.observedAt < review.createdAt) {
      throw new Error('Payment review expired or changed. Review it again before signing.');
    }
    const { preview } = kind === 'send' ? keyring.buildSend(params) : keyring.covenantPreview(params);
    assertRecentSpend(params.observedAt, current);
    if (!review.binding || preview.binding !== review.binding) {
      throw new Error('The amount, fee, recipient or inputs changed. Review the new payment before signing.');
    }
    return preview;
  }

  function confirmPayment(params, approvalId = null) {
    const preview = consumeReview(params, 'send', approvalId);
    // A wallet can have more coins than this payment selected. Guard exactly
    // the reviewed subset, independently of the order of the available pool.
    const selected = canonicalInputKey(preview.inputs);
    refuseInputConflict(blockingInputOperation(selected));
    return { ...signedByCurrentWallet(() => keyring.confirmSend(params)), selected };
  }

  function sendIntentKey(origin, intent) {
    return `${origin}\n${intent.toAddress}\n${intent.sompi}`;
  }

  function canonicalInputKey(inputs) {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('A payment must spend at least one input.');
    const outpoints = inputs.map((input, index) => {
      const outpoint = input?.previousOutpoint || input;
      const txid = String(outpoint?.transactionId ?? outpoint?.txid ?? '').trim().toLowerCase();
      const rawOutputIndex = outpoint?.index ?? input?.outputIndex;
      const outputIndexTypeIsSafe = typeof rawOutputIndex === 'bigint'
        || (typeof rawOutputIndex === 'number' && Number.isSafeInteger(rawOutputIndex))
        || (typeof rawOutputIndex === 'string' && /^[0-9]+$/.test(rawOutputIndex.trim()));
      let outputIndex;
      try { outputIndex = BigInt(rawOutputIndex); } catch { outputIndex = -1n; }
      if (!/^[0-9a-f]{64}$/.test(txid)
        || !outputIndexTypeIsSafe
        || outputIndex < 0n || outputIndex > 0xffffffffn) {
        throw new Error(`Payment input ${index} has an invalid outpoint.`);
      }
      return `${txid}:${outputIndex.toString()}`;
    }).sort();
    if (new Set(outpoints).size !== outpoints.length) {
      throw new Error('A payment contains the same outpoint more than once.');
    }
    return outpoints.join('|');
  }

  function transactionInputKey(restTransaction) {
    return canonicalInputKey(restTransaction?.transaction?.inputs);
  }

  function requestedInputKey(params) {
    return canonicalInputKey(params?.utxos);
  }

  function inputKeysOverlap(left, right) {
    const leftSet = new Set(String(left).split('|'));
    return String(right).split('|').some((outpoint) => leftSet.has(outpoint));
  }

  // Detect accidental corruption of a receipt before trusting any state or expiry.
  function receiptChecksum(operation) {
    return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(sendReceipt(operation)))));
  }

  function validRestoredSendOperation(raw) {
    if (!raw || typeof raw !== 'object' || !knownSendStates.has(raw.state)) return null;
    const id = typeof raw.id === 'string' && raw.id.length <= 200 ? raw.id : null;
    const approvalId = typeof raw.approvalId === 'string' && raw.approvalId.length <= 200 ? raw.approvalId : null;
    const requestId = (typeof raw.requestId === 'string' || typeof raw.requestId === 'number')
      && String(raw.requestId).length <= 200 ? String(raw.requestId) : null;
    const origin = safePageOrigin(raw.origin) || (raw.origin === ownOrigin ? ownOrigin : null);
    const createdAt = Number(raw.createdAt);
    const updatedAt = Number(raw.updatedAt);
    const expiresAt = Number(raw.expiresAt);
    if (!id || !approvalId || !requestId || !origin) return null;
    if (![createdAt, updatedAt].every(Number.isFinite)
      || createdAt < 0
      || updatedAt < createdAt) return null;
    if (raw.state === 'rejected') {
      if (!Number.isFinite(expiresAt)
        || expiresAt <= updatedAt
        || expiresAt > updatedAt + SEND_OPERATION_RETENTION_MS) return null;
    }
    let intent;
    let inputKey;
    const txid = typeof raw.txid === 'string' ? raw.txid.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(txid)) return null;
    try {
      intent = normalizedSendIntent(raw.intent);
      if (raw.format === 3) {
        if (raw.checksum !== receiptChecksum(raw) || raw.inputKey.length > MAX_SIGNED_TRANSACTION_CHARS ||
            (raw.owner !== null && !/^[0-9a-f]{64}$/.test(raw.owner))) return null;
        inputKey = canonicalInputKey(raw.inputKey.split('|').map(point => {
          const [transactionId, index] = point.split(':');
          return { transactionId, index };
        }));
      } else {
        // Migrate old bodies only after validating their ID and every outpoint.
        if (raw.format !== undefined || !raw.restTransaction || raw.state === 'interrupted' ||
            JSON.stringify(raw.restTransaction).length > MAX_SIGNED_TRANSACTION_CHARS ||
            computeTransactionId(raw.restTransaction) !== txid) return null;
        inputKey = transactionInputKey(raw.restTransaction);
      }
    } catch { return null; }
    if (raw.inputKey !== undefined && raw.inputKey !== inputKey) return null;
    return {
      id,
      approvalId,
      requestId,
      origin,
      intent,
      intentKey: sendIntentKey(origin, intent),
      owner: raw.format === 3 ? raw.owner : null,
      inputKey,
      txid,
      state: raw.state === 'broadcasting' ? 'unknown' : raw.state === 'signed' ? 'interrupted' : raw.state,
      createdAt,
      updatedAt,
      // Legacy builds attached a wall-clock expiry to every state. Preserve a deadline only
      // for a definitive rejection; time cannot settle a submitted transaction.
      expiresAt: raw.state === 'rejected' ? expiresAt : null,
      error: null,
      restored: true,
    };
  }

  function storedSnapshot() {
    return approvalStoreEnvelope(
      [...pending.values()].map(approvalMetadata),
      [...sendOperations.values()].map(item => ({ ...item, checksum: receiptChecksum(item) })),
    );
  }

  function persistPending() {
    if (!approvalStore) return Promise.resolve();
    const snapshot = storedSnapshot();
    const operation = persistence.catch(() => {}).then(() => approvalStore.save(snapshot));
    persistence = operation;
    return operation;
  }

  const initialized = (async () => {
    if (!approvalStore) return;
    try {
      const envelope = await approvalStore.load();
      if (envelope !== undefined && envelope !== null && (
        typeof envelope !== 'object'
        || envelope.version !== APPROVAL_STORE_VERSION
        || !Array.isArray(envelope.items)
        || !Array.isArray(envelope.sendOperations)
      )) {
        throw new Error('The durable approval store has an invalid envelope.');
      }
      const restoredPending = new Map();
      const restoredSendOperations = new Map();
      const restoredIntentKeys = new Set();
      const restoredInputKeys = [];
      const stored = readApprovalStoreEnvelope(envelope);
      for (const raw of stored) {
        const item = validRestoredApproval(raw);
        if (item && !restoredPending.has(item.id)) restoredPending.set(item.id, item);
      }
      const storedSendOperations = readSendOperations(envelope);
      if (storedSendOperations.length > MAX_SEND_OPERATIONS) {
        throw new Error('The durable send journal exceeds its bounded operation count.');
      }
      for (const raw of storedSendOperations) {
        // A known-expired record can be discarded. Anything else that cannot be verified
        // may represent a transaction already submitted before a storage/schema fault, so
        // dropping it would allow a replacement payment to be signed.
        const operation = validRestoredSendOperation(raw);
        if (operation?.state === 'rejected' && operation.expiresAt <= now()) continue;
        if (!operation || restoredSendOperations.has(operation.id)
          || (operation.state !== 'rejected' && (
            restoredIntentKeys.has(operation.owner + ':' + operation.intentKey)
            || restoredInputKeys.some((inputKey) => inputKeysOverlap(inputKey, operation.inputKey))
          ))) {
          throw new Error('The durable send journal contains an invalid active record.');
        }
        restoredSendOperations.set(operation.id, operation);
        if (operation.state !== 'rejected') {
          restoredIntentKeys.add(operation.owner + ':' + operation.intentKey);
          restoredInputKeys.push(operation.inputKey);
        }
      }
      // Publish restored state only after the complete envelope validates. A partial map could
      // otherwise overwrite and erase the malformed record before the user can recover it.
      for (const item of restoredPending.values()) pending.set(item.id, item);
      for (const operation of restoredSendOperations.values()) sendOperations.set(operation.id, operation);
      // Rewrite once so malformed and expired records cannot live forever.
      await persistPending();
    } catch (error) {
      pending.clear();
      sendOperations.clear();
      approvalPersistenceError = new Error('Secure approval recovery storage is unavailable. Reload the extension before approving a request.');
      reportPersistenceError(error);
    }
  })();

  function senderKind(sender) {
    if (!sender || sender.id !== runtimeId) return 'foreign';
    // The privileged surface is OUR OWN extension origin - the action popup AND
    // popup.html opened in a tab (the first cut keyed on "has a tab" and refused its own
    // UI the moment the e2e opened the popup as a tab; a real user can do exactly that).
    // A content script relaying for a web page reports the PAGE'S http(s) origin, which
    // a page cannot forge, so extension-origin vs anything-else is the whole boundary.
    const reportedOrigin = sender.origin && sender.origin !== 'null' ? sender.origin : null;
    const urlOrigin = sender.url ? extensionOrigin(sender.url) : null;
    if (
      (reportedOrigin ? extensionOrigin(reportedOrigin) === ownOrigin : urlOrigin === ownOrigin)
      && (!sender.url || urlOrigin === ownOrigin)
    ) return 'popup';
    // A sender with no origin is never enough to authorize POPUP_* even if the
    // browser omitted its tab metadata. Content scripts must remain unprivileged.
    return sender.tab ? 'page' : 'foreign';
  }

  function senderOrigin(sender) {
    // chrome sets sender.origin (MV3) or sender.url; both are unforgeable by the page.
    try {
      const raw = sender.origin || (sender.url ? new URL(sender.url).origin : '');
      if (!/^https?:\/\//.test(raw)) return null;
      return permittedPageScheme(new URL(raw)) ? raw : null;
    } catch { return null; }
  }

  // A hostile page can loop request calls; without bounds that grows the pending map
  // without limit and buries the real request under spam (critic finding). One request
  // of a kind per origin, and a small global cap - a legitimate dapp never needs more.
  const MAX_PENDING_TOTAL = 8;

  function pruneSendOperations() {
    let changed = false;
    for (const [id, operation] of sendOperations) {
      if (operation.state !== 'rejected'
        || !Number.isFinite(operation.expiresAt)
        || operation.expiresAt > now()) continue;
      sendOperations.delete(id);
      changed = true;
    }
    return changed;
  }

  function makeSendOperationRoom() {
    pruneSendOperations();
    if (sendOperations.size < MAX_SEND_OPERATIONS) return;
    const removable = [...sendOperations.values()]
      .filter((operation) => operation.state === 'rejected')
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (sendOperations.size >= MAX_SEND_OPERATIONS && removable.length > 0) {
      sendOperations.delete(removable.shift().id);
    }
    if (sendOperations.size >= MAX_SEND_OPERATIONS) {
      throw new Error('Too many wallet broadcast records are being retained. Check and dismiss completed receipts before starting another payment.');
    }
  }

  function pruneExpired() {
    let changed = pruneSendOperations();
    for (const [id, item] of pending) {
      if (approvalRemainingMs(item.expiresAt, now()) > 0) continue;
      clearTimeout(item.timer);
      pending.delete(id);
      item.reject?.(new Error(APPROVAL_TIMEOUT_ERROR));
      changed = true;
    }
    if (changed) persistPending().catch(reportPersistenceError);
  }

  async function expireApproval(id) {
    const item = pending.get(String(id));
    if (!item || approvalRemainingMs(item.expiresAt, now()) > 0) return;
    clearTimeout(item.timer);
    pending.delete(item.id);
    item.reject?.(new Error(APPROVAL_TIMEOUT_ERROR));
    try { await persistPending(); } catch (error) { reportPersistenceError(error); }
  }

  async function parkForApproval(
    kind,
    origin,
    payload,
    requestId,
    admission,
    boundAccount = null,
    connectionSnapshot = null,
    authorizationSnapshot = null,
  ) {
    await initialized;
    if (approvalPersistenceError) throw approvalPersistenceError;
    assertAdmissionCurrent(origin, admission);
    pruneExpired();
    for (const p of [...pending.values(), ...consuming.values()]) {
      if (p.origin === origin && p.kind === kind) {
        throw new Error(p.interrupted
          ? APPROVAL_INTERRUPTED_ERROR
          : 'This site already has the same request waiting in the Covex Wallet popup. Answer it there first.');
      }
    }
    if (pending.size + consuming.size >= MAX_PENDING_TOTAL) {
      throw new Error('Too many requests are waiting in the Covex Wallet popup. Answer them there first.');
    }
    let resolvePage;
    let rejectPage;
    const result = new Promise((resolve, reject) => {
      resolvePage = resolve;
      rejectPage = reject;
    });
    const id = String(newApprovalId());
    if (!id || id.length > 200 || pending.has(id) || consuming.has(id)) throw new Error('Could not create a unique approval request. Try again.');
    const createdAt = now();
    const expiresAt = approvalExpiresAt(createdAt, kind);
    const item = {
      id, requestId: String(requestId), kind, origin, payload, createdAt, expiresAt,
      boundAccount, connectionSnapshot, authorizationSnapshot, admission,
      interrupted: false, resolve: resolvePage, reject: rejectPage, timer: null,
    };
    item.timer = setTimeout(() => { void expireApproval(id); }, approvalRemainingMs(expiresAt, now()));
    pending.set(id, item);
    admission.parked = true;
    // Cancellation may reject the page while this first write is awaiting
    // storage. Observe that rejection now, and forward the same result below.
    result.catch(() => {});
    try {
      // Store the origin-bound metadata before showing an approval surface. If trusted
      // durable storage fails, do not leave an untracked signing request alive.
      await persistPending();
    } catch (error) {
      clearTimeout(item.timer);
      pending.delete(id);
      reportPersistenceError(error);
      rejectPage(new Error('The wallet could not safely remember this approval request. Reload the extension and try again.'));
      return result;
    }
    if (pending.get(id) !== item) return result;
    // Fire-and-forget: summoning the UI must not block the queue.
    try {
      Promise.resolve(openApprovalUi?.()).catch(() => {});
    } catch { /* the timeout carries the honest failure */ }
    return result;
  }

  function armApprovalTimer(item) {
    if (item.interrupted) return;
    item.timer = setTimeout(() => { void expireApproval(item.id); }, approvalRemainingMs(item.expiresAt, now()));
  }

  function withdraw(item, error) {
    if (consuming.get(item.id) !== item) return;
    clearTimeout(item.timer);
    consuming.delete(item.id);
    item.withdrawn = error;
    item.reject?.(error);
    item.reject = null;
  }

  function assertBeforeUse(item) {
    if (item.withdrawn) throw item.withdrawn;
    if (consuming.get(item.id) !== item) throw new Error(APPROVAL_CANCELLED_ERROR);
    if (now() < item.createdAt || approvalRemainingMs(item.expiresAt, now()) <= 0) throw new Error(APPROVAL_TIMEOUT_ERROR);
    assertAdmissionCurrent(item.origin, item.admission);
  }

  // This callback runs inside the existing current-account check. After
  // this boundary a signed payment may already exist, so a late cancel
  // must never claim that signing or submission was stopped.
  function useOnce(item, action) {
    assertBeforeUse(item);
    clearTimeout(item.timer);
    consuming.delete(item.id);
    return action();
  }

  /** Consume an approval in trusted storage before performing the privileged action. */
  async function takeApproval(id, { kind = null, allowInterrupted = false } = {}) {
    await initialized;
    const p = pending.get(String(id));
    if (!p) throw new Error(`No pending request ${id} (already settled or timed out).`);
    if (kind && p.kind !== kind) throw new Error(`Request ${id} is not a ${kind} request.`);
    if (p.interrupted && !allowInterrupted) throw new Error(APPROVAL_INTERRUPTED_ERROR);
    if (approvalRemainingMs(p.expiresAt, now()) <= 0) {
      clearTimeout(p.timer);
      pending.delete(p.id);
      try { await persistPending(); } catch (error) { reportPersistenceError(error); }
      p.reject?.(new Error(APPROVAL_TIMEOUT_ERROR));
      throw new Error(APPROVAL_TIMEOUT_ERROR);
    }
    clearTimeout(p.timer);
    pending.delete(p.id);
    if (kind) {
      consuming.set(p.id, p);
      p.timer = setTimeout(() => withdraw(p, new Error(APPROVAL_TIMEOUT_ERROR)), approvalRemainingMs(p.expiresAt, now()));
    }
    try {
      await persistPending();
    } catch (error) {
      if (kind) {
        if (p.withdrawn) {
          reportPersistenceError(error);
          throw p.withdrawn;
        }
        clearTimeout(p.timer);
        consuming.delete(p.id);
      }
      pending.set(p.id, p);
      armApprovalTimer(p);
      reportPersistenceError(error);
      throw new Error(
        'The wallet could not safely consume this approval. Nothing was granted or signed. Try again.',
        { cause: error },
      );
    }
    if (kind) {
      try { assertBeforeUse(p); }
      catch (error) { withdraw(p, error); throw error; }
    }
    return p;
  }

  async function settleApproval(id, approved, popupResult) {
    const deciding = consuming.get(String(id));
    if (deciding && !approved) {
      withdraw(deciding, new Error(APPROVAL_CANCELLED_ERROR));
      return { settled: deciding.id, kind: deciding.kind, interrupted: false };
    }
    const existing = pending.get(String(id));
    if (existing?.interrupted && approved) throw new Error(APPROVAL_INTERRUPTED_ERROR);
    const p = await takeApproval(id, { allowInterrupted: !approved });
    if (approved) p.resolve?.(popupResult);
    else p.reject?.(new Error('The user declined the request in the Covex Wallet popup.'));
    return { settled: p.id, kind: p.kind, interrupted: !!p.interrupted };
  }

  function pendingOfKind(id, kind) {
    const item = pending.get(String(id));
    if (!item) throw new Error(`No pending request ${id} (already settled or timed out).`);
    if (item.kind !== kind) throw new Error(`Request ${id} is not a ${kind} request.`);
    if (item.interrupted) throw new Error(APPROVAL_INTERRUPTED_ERROR);
    return item;
  }

  function operationForApproval(approvalId) {
    return [...sendOperations.values()].find((operation) => operation.approvalId === String(approvalId)) || null;
  }

  function blockingOperation(origin, intent, observedOwner) {
    if (pruneSendOperations()) persistPending().catch(reportPersistenceError);
    if (sendOperations.size === 0) return null;
    const key = sendIntentKey(origin, intent);
    // Background requests have already read the account through accountsFor.
    // Calling receiveAddress here counts as activity and extends the idle lock.
    const owner = observedOwner === undefined ? activeOwner() : observedOwner;
    return [...sendOperations.values()]
      .filter((operation) => operation.intentKey === key && operation.state !== 'rejected'
        && owner && (!operation.owner || operation.owner === owner))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
  }

  function blockingInputOperation(inputKey) {
    if (pruneSendOperations()) persistPending().catch(reportPersistenceError);
    const other = [...sendOperations.values()]
      .filter((operation) => operation.state !== 'rejected'
        && inputKeysOverlap(operation.inputKey, inputKey))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
    if (other) requireOwner(other);
    return other;
  }

  function operationError(operation, detail = operation.error) {
    const prefix = detail || 'The previous send did not receive a final node verdict.';
    const error = new Error(
      `${prefix} The broadcast outcome is UNKNOWN for transaction ${operation.txid}. `
        + `Check the explorer at ${explorerTxUrl(operation.txid, 'mainnet')} before retrying.`,
    );
    error.outcomeUnknown = true;
    error.txid = operation.txid;
    return error;
  }

  function acceptedReceiptError(operation, detail = null) {
    const error = new Error(detail || (
      `A matching payment receipt is still retained for transaction ${operation.txid}. `
        + 'The wallet cannot tell whether this request is a retry or a separate payment. '
        + `Check ${explorerTxUrl(operation.txid, 'mainnet')} before sending again.`
    ));
    error.acceptedReceipt = true;
    error.txid = operation.txid;
    return error;
  }

  function refuseInputConflict(operation) {
    if (!operation) return;
    if (operation.state === 'accepted') {
      throw acceptedReceiptError(
        operation,
        `A retained accepted transaction already spends these inputs because at least one outpoint overlaps. It was accepted as ${operation.txid}. Check its receipt before building another payment.`,
      );
    }
    throw operationError(
      operation,
      'A retained transaction already spends these inputs because at least one outpoint overlaps, and it may still be recovered or accepted.',
    );
  }

  function persistenceOutcomeError(operation, state, detail) {
    operation.state = state;
    operation.updatedAt = now();
    operation.expiresAt = null;
    operation.error = String(detail || 'The wallet could not save a final payment status.').slice(0, 1000);
    return operationError(operation, operation.error);
  }

  async function finishSendOperation(operation, state, error = null) {
    const settledAt = Math.max(operation.updatedAt, now());
    operation.state = state;
    operation.updatedAt = settledAt;
    // Only a definitive rejection may age out. Acceptance does not prove the caller received
    // its receipt, and UNKNOWN/broadcasting cannot be resolved by elapsed wall-clock time.
    operation.expiresAt = state === 'rejected' ? settledAt + SEND_OPERATION_RETENTION_MS : null;
    operation.error = error ? String(error.message || error).slice(0, 1000) : null;
    try {
      await persistPending();
    } catch (persistError) {
      reportPersistenceError(persistError);
      if (state === 'rejected') {
        // The durable broadcasting record must be replaced even for a local refusal.
        const result = error?.beforeDispatch ? 'Submission stopped locally' : 'The node rejected this transaction';
        throw persistenceOutcomeError(
          operation,
          'unknown',
          `${result}, but the wallet could not safely record that result: ${String(persistError?.message || persistError)}`,
        );
      }
      // ACCEPTED remains an exact known receipt. UNKNOWN already blocks a replacement. In both
      // cases a restarted worker retains its guard without ever replaying a payment.
    }
  }

  async function runSendOperation(operation, signedBody = null) {
    if (operation.state === 'accepted') return operation.txid;
    if (operation.state === 'unknown') throw operationError(operation);
    if (operation.state === 'rejected') throw new Error(operation.error || 'The node rejected this transaction.');
    if (operation.state === 'interrupted') {
      throw new Error('The previous payment stopped before submission. Review and clear it in the wallet first.');
    }
    // Only the active approval owns the ephemeral signed body. Loading a record,
    // a duplicate page request, or opening the popup cannot start a send.
    if (!signedBody || operation.state !== 'signed') throw operationError(operation);

    operation.state = 'broadcasting';
    operation.updatedAt = now();
    try {
      // A waking worker must know network I/O may have started before any POST.
      await persistPending();
    } catch (error) {
      reportPersistenceError(error);
      throw persistenceOutcomeError(
        operation,
        'interrupted',
        'Submission stopped before the network request. The wallet could not save the receipt.',
      );
    }

    try {
      const accountAddress = !keyring.locked() && keyring.receiveAddress().signingAddress;
      if (!accountAddress || ownerTag(accountAddress) !== operation.owner) {
        throw Object.assign(new Error('The active wallet changed before submission.'),{beforeDispatch:true});
      }
      const returned = String(await broadcastSignedTransaction(signedBody,{accountAddress})).toLowerCase();
      if (returned !== operation.txid) {
        throw operationError(operation, `A node returned a different transaction id (${returned}).`);
      }
      await finishSendOperation(operation, 'accepted');
      return operation.txid;
    } catch (failure) {
      // A local conflict can report uncertainty for a different payment.
      // Only the reservation guard can prove that this ID never reached transport.
      const error = reservationBlocked(failure, operation.txid)
        ? Object.assign(new Error(`This payment was not submitted. ${failure.message}`), { beforeDispatch: true })
        : failure;
      if (error?.outcomeUnknown || !(error?.nodeVerdict === true || error?.beforeDispatch === true)) {
        await finishSendOperation(operation, 'unknown', error);
        throw operationError(operation, error.message);
      }
      await finishSendOperation(operation, 'rejected', error);
      throw error;
    }
  }

  async function journalSignedSend({
    id,
    approvalId,
    requestId,
    origin,
    intent,
    signedTransaction,
    expectedInputKey = null,
  }) {
    if (approvalPersistenceError) throw approvalPersistenceError;
    if (!id || sendOperations.has(id)) throw new Error('Could not create a unique wallet broadcast operation. Try again.');
    const { restTransaction, owner } = signedTransaction;
    if (!owner || owner !== activeOwner()) throw new Error('The wallet changed. Nothing was submitted.');
    const serializedLength = JSON.stringify(restTransaction).length;
    if (serializedLength > MAX_SIGNED_TRANSACTION_CHARS) {
      throw new Error('The signed transaction is too large for safe broadcast recovery. Nothing was submitted.');
    }
    const txid = computeTransactionId(restTransaction);
    const inputKey = transactionInputKey(restTransaction);
    if (expectedInputKey !== null && inputKey !== expectedInputKey) {
      throw new Error('The signed payment inputs changed after review. Nothing was broadcast.');
    }
    refuseInputConflict(blockingInputOperation(inputKey));
    makeSendOperationRoom();
    const createdAt = now();
    const operation = {
      id,
      approvalId,
      requestId,
      origin,
      intent,
      intentKey: sendIntentKey(origin, intent),
      inputKey,
      owner,
      txid,
      state: 'signed',
      createdAt,
      updatedAt: createdAt,
      expiresAt: null,
      error: null,
      restored: false,
    };
    sendOperations.set(operation.id, operation);
    try {
      // A receipt must survive worker suspension before any network call.
      await persistPending();
    } catch (error) {
      reportPersistenceError(error);
      throw persistenceOutcomeError(
        operation,
        'interrupted',
        'Submission stopped before the network request. The wallet could not save the receipt.',
      );
    }
    return runSendOperation(operation, restTransaction);
  }

  async function confirmPendingSend(id, params) {
    await initialized;
    if (approvalPersistenceError) throw approvalPersistenceError;
    const queued = pendingOfKind(id, APPROVAL_KINDS.SEND);
    return withOriginAuthorization(queued.origin, async () => {
      const item = pendingOfKind(id, APPROVAL_KINDS.SEND);
      if (approvalRemainingMs(item.expiresAt, now()) <= 0) {
        await expireApproval(item.id);
        throw new Error(APPROVAL_TIMEOUT_ERROR);
      }
      const requested = normalizedSendIntent(item.payload);
      const confirmed = normalizedSendIntent(params);
      if (requested.toAddress !== confirmed.toAddress || requested.sompi !== confirmed.sompi) {
        throw new Error('The send changed after review. Refusing to sign it.');
      }
      const existing = operationForApproval(item.id);
      if (existing) return runSendOperation(existing);
      const expectedInputKey = sendReviews.get(params.reviewId)?.selected ?? requestedInputKey(params);
      refuseInputConflict(blockingInputOperation(expectedInputKey));
      // Consume the approval and clear its deadline durably before signing. The origin queue
      // then holds revoke behind the exact signed operation until its node result is journaled,
      // so disconnect cannot acknowledge and let a payment begin afterward.
      const approved = await takeApproval(item.id, { kind: APPROVAL_KINDS.SEND });
      try {
        const prior = blockingOperation(approved.origin, requested);
        if (prior?.state === 'accepted') throw acceptedReceiptError(prior);
        if (prior) throw operationError(prior);
        refuseInputConflict(blockingInputOperation(expectedInputKey));
        const signedTransaction = await keyring.withConnectedAccount(
          approved.origin,
          approved.authorizationSnapshot || approved.boundAccount,
          () => useOnce(approved, () => confirmPayment(params,approved.id)),
        );
        const txid = await journalSignedSend({
          id: `send-${approved.id}`,
          approvalId: approved.id,
          requestId: approved.requestId,
          origin: approved.origin,
          intent: requested,
          signedTransaction,
          expectedInputKey:signedTransaction.selected,
        });
        approved.resolve?.(txid);
        return txid;
      } catch (error) {
        withdraw(approved, error);
        approved.reject?.(error);
        throw error;
      }
    });
  }

  async function confirmOwnSend(params) {
    await initialized;
    if (approvalPersistenceError) throw approvalPersistenceError;
    const intent = normalizedSendIntent(params);
    const previous = blockingOperation(ownOrigin, intent);
    if (previous) {
      if (previous.state === 'accepted') throw acceptedReceiptError(previous);
      if (previous.state === 'unknown') throw operationError(previous);
      return runSendOperation(previous);
    }
    const expectedInputKey = sendReviews.get(params.reviewId)?.selected ?? requestedInputKey(params);
    refuseInputConflict(blockingInputOperation(expectedInputKey));
    const signedTransaction = await keyring.withCurrentWallet(() => confirmPayment(params));
    const id = `send-${newApprovalId()}`;
    return journalSignedSend({
      id,
      approvalId: id,
      requestId: id,
      origin: ownOrigin,
      intent,
      signedTransaction,
      expectedInputKey:signedTransaction.selected,
    });
  }

  async function confirmOwnCovenant(input) {
    await initialized;
    if (approvalPersistenceError) throw approvalPersistenceError;
    if (pruneSendOperations()) {
      try { await persistPending(); } catch (error) { reportPersistenceError(error); }
    }
    // Refresh the cross-tab vault marker before trusting caller-supplied UTXOs. This is a
    // read-only boundary: no signature is created, and the later signing call rechecks again.
    await keyring.withCurrentWallet(() => null);
    const expectedInputKey = requestedInputKey(input);
    const previousBeforeSign = blockingInputOperation(expectedInputKey);
    if (previousBeforeSign) {
      if (previousBeforeSign.state === 'accepted') throw acceptedReceiptError(previousBeforeSign);
      if (previousBeforeSign.state === 'unknown') throw operationError(previousBeforeSign);
      return runSendOperation(previousBeforeSign);
    }
    const signedTransaction = await keyring.withCurrentWallet(() => {
      consumeReview(input, 'claim');
      refuseInputConflict(blockingInputOperation(expectedInputKey));
      return signedByCurrentWallet(() => keyring.covenantRedeem(input));
    });
    const txid = computeTransactionId(signedTransaction.restTransaction);
    const inputKey = transactionInputKey(signedTransaction.restTransaction);
    if (inputKey !== expectedInputKey) {
      throw new Error('The signed covenant inputs changed after review. Nothing was broadcast.');
    }
    const previous = [...sendOperations.values()].find((operation) => (
      (operation.txid === txid || inputKeysOverlap(operation.inputKey, inputKey))
        && operation.state !== 'rejected'
    ));
    if (previous) {
      if (previous.state === 'accepted') throw acceptedReceiptError(previous);
      if (previous.state === 'unknown') throw operationError(previous);
      return runSendOperation(previous);
    }
    const id = `covenant-${newApprovalId()}`;
    const intent = { toAddress: `covenant:${txid}`, sompi: '1' };
    return journalSignedSend({
      id,
      approvalId: id,
      requestId: id,
      origin: ownOrigin,
      intent,
      signedTransaction,
      expectedInputKey,
    });
  }

  async function cancelPageRequest(origin, requestId, requester) {
    await initialized;
    pruneExpired();
    const wanted = String(requestId ?? '');
    const admission = admitting.get(admissionKey(origin, wanted));
    // A sibling tab, iframe or replacement document at the same origin
    // cannot withdraw a request by repeating its request id.
    if (!admission || admission.requester !== requester) return { cancelled: false };
    let cancelled = false;
    if (!admission.parked) {
      admission.cancelled = true;
      return { cancelled: true };
    }
    for (const item of consuming.values()) {
      if (item.admission !== admission) continue;
      withdraw(item, new Error(APPROVAL_CANCELLED_ERROR));
      return { cancelled: true };
    }
    for (const [id, item] of pending) {
      if (item.admission !== admission) continue;
      clearTimeout(item.timer);
      pending.delete(id);
      const operation = item.kind === APPROVAL_KINDS.SEND ? operationForApproval(item.id) : null;
      if (operation?.state === 'accepted') {
        item.resolve?.(operation.txid);
      } else if (operation) {
        item.reject?.(operationError(
          operation,
          operation.state === 'unknown'
            ? operation.error
            : 'This payment was already signed and its broadcast may be in progress.',
        ));
      } else {
        item.reject?.(new Error(APPROVAL_CANCELLED_ERROR));
      }
      cancelled = true;
    }
    if (cancelled) {
      try { await persistPending(); } catch (error) { reportPersistenceError(error); }
    }
    return { cancelled };
  }

  /** Durably revoke a page origin, then cancel only approvals that have not crossed the
   *  signing boundary. Existing signed payment operations stay in the recovery journal and
   *  keep their ACCEPTED or UNKNOWN result instead of being rewritten as cancellation. */
  async function disconnectPageOrigin(origin) {
    await initialized;
    beginRevoke(origin);
    try {
      return await withOriginAuthorization(origin, async () => {
        const removed = [...pending.values()].filter((item) => item.origin === origin);
        for (const item of removed) {
          clearTimeout(item.timer);
          pending.delete(item.id);
        }
        try {
          // Persist removal before revoking. Otherwise an old CONNECT could reappear after an
          // MV3 restart. Restored approvals are dismiss-only too, but an acknowledgement must
          // still mean the complete origin cleanup is durably recorded.
          if (removed.length > 0) await persistPending();
        } catch (error) {
          for (const item of removed) {
            pending.set(item.id, item);
            armApprovalTimer(item);
          }
          reportPersistenceError(error);
          throw new Error('The wallet could not safely remove this site\'s pending requests. The disconnect was not confirmed.', { cause: error });
        }

        for (const item of removed) {
          const operation = item.kind === APPROVAL_KINDS.SEND ? operationForApproval(item.id) : null;
          if (operation?.state === 'accepted') {
            item.resolve?.(operation.txid);
          } else if (operation) {
            item.reject?.(operationError(
              operation,
              operation.state === 'unknown'
                ? operation.error
                : 'This payment was already signed and its broadcast may be in progress.',
            ));
          } else {
            item.reject?.(new Error('Covex Wallet disconnected this site before the request was answered.'));
          }
        }

        await keyring.revokeConnection(origin);
        if (await keyring.isConnected(origin)) {
          throw new Error('Covex Wallet could not verify that this site was disconnected. Try again.');
        }
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length > 0) {
          throw new Error('Covex Wallet still exposes an account to this site. The disconnect was not confirmed.');
        }
        return { revoked: true };
      });
    } finally {
      endRevoke(origin);
    }
  }

  /** The popup's view of what needs deciding. Payload previews only - never a secret. */
  function pendingList() {
    pruneExpired();
    return [...pending.values()].map((p) => {
      const operation = p.kind === APPROVAL_KINDS.SEND ? operationForApproval(p.id) : null;
      return {
        id: p.id, kind: p.kind, origin: p.origin, createdAt: p.createdAt,
        expiresAt: p.expiresAt, interrupted: !!p.interrupted,
        ...(p.interrupted ? {} : { payload: p.payload }),
        ...(operation ? { sendOperation: {
          state: operation.state,
          txid: operation.txid,
          error: operation.error,
        } } : {}),
      };
    });
  }

  /** Public transaction receipts stay visible until the user acknowledges them. */
  function walletOperationList(state) {
    const owner = !state.locked && state.network === 'mainnet' && ownerTag(state.address);
    if (pruneSendOperations()) persistPending().catch(reportPersistenceError);
    return [...sendOperations.values()]
      .filter(operation => owner && (!operation.owner || operation.owner === owner))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((operation) => ({
        ...(operation.owner ? {} : { unassigned:true }),
        id: operation.id,
        kind: operation.id.startsWith('covenant-')
          ? 'covenant-redeem'
          : operation.origin === ownOrigin ? 'send' : 'dapp-send',
        origin: operation.origin,
        state: operation.state,
        txid: operation.txid,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
        expiresAt: operation.expiresAt,
        error: operation.error,
        explorerUrl: explorerTxUrl(operation.txid, 'mainnet'),
      }));
  }

  async function checkWalletOperation(id) {
    const operation = sendOperations.get(String(id));
    if (operation?.state !== 'unknown') throw new Error('No matching unresolved payment.');
    await keyring.withCurrentWallet(() => requireOwner(operation));
    let observed;
    try {
      observed = await lookupTransaction(operation.txid, globalThis.AbortSignal.timeout(12_000));
    } catch {
      throw new Error('The transaction status is unavailable. Do not send again.');
    }
    if (!matchesIndexedSpend(operation.txid, operation.inputKey.split('|'), observed)) {
      throw new Error('No accepted transaction matching every input yet. Do not send again.');
    }
    await keyring.withCurrentWallet(() => requireOwner(operation));
    await pendingChain.reconcile(operation.txid, observed);
    if (sendOperations.get(operation.id) !== operation || operation.state !== 'unknown') {
      throw new Error('The payment status changed. Refresh the wallet.');
    }
    await finishSendOperation(operation, 'accepted');
    return { txid: operation.txid, state: 'accepted' };
  }

  async function dismissWalletOperation(id) {
    await initialized;
    const operation = sendOperations.get(String(id));
    if (!operation) {
      throw new Error('No retained wallet transaction with that id.');
    }
    await keyring.withCurrentWallet(() => requireOwner(operation));
    if (['signed', 'broadcasting', 'unknown'].includes(operation.state)) {
      throw new Error('This transaction is still being reconciled and cannot be dismissed yet.');
    }
    sendOperations.delete(operation.id);
    try {
      await persistPending();
    } catch (error) {
      sendOperations.set(operation.id, operation);
      reportPersistenceError(error);
      throw new Error('The wallet could not safely dismiss this transaction record. Try again.', { cause: error });
    }
    return { dismissed: operation.id, txid: operation.txid };
  }

  async function routePage(msg, origin, requester) {
    if (msg.type === PAGE_MESSAGES.CANCEL_REQUEST) return cancelPageRequest(origin, msg.payload?.requestId, requester);
    if (!isReviewRequest(msg.type)) return handlePage(msg, origin);
    const key = admissionKey(origin, msg.id);
    if (admitting.has(key)) throw new Error('This wallet request is already in progress.');
    const admission = { requester, epoch: authorizationEpoch(origin), cancelled: false, parked: false };
    admitting.set(key, admission);
    try {
      return await handlePage(msg, origin, admission);
    } finally {
      admitting.delete(key);
    }
  }

  async function handlePage(msg, origin, admission) {
    switch (msg.type) {
      case PAGE_MESSAGES.GET_NETWORK:
        return 'mainnet';
      case PAGE_MESSAGES.DISCONNECT:
        return disconnectPageOrigin(origin);
      case PAGE_MESSAGES.GET_ACCOUNTS:
        // Silent by contract: locked or unconnected = [], never a prompt, never an error.
        return keyring.accountsFor(origin);
      case PAGE_MESSAGES.REQUEST_ACCOUNTS: {
        const existing = await keyring.accountsFor(origin);
        assertAdmissionCurrent(origin, admission);
        if (existing.length > 0) return existing;
        const connectionSnapshot = typeof keyring.connectionApprovalSnapshot === 'function'
          ? await keyring.connectionApprovalSnapshot(origin)
          : null;
        assertAdmissionCurrent(origin, admission);
        await parkForApproval(
          APPROVAL_KINDS.CONNECT,
          origin,
          {},
          msg.id,
          admission,
          null,
          connectionSnapshot,
        );
        // Approval ran keyring.approveConnection + unlock via the popup; re-read.
        return keyring.accountsFor(origin);
      }
      case PAGE_MESSAGES.GET_PUBLIC_KEY: {
        // Same gate as every account read; the key is the address's own payload, so a
        // connected site learns nothing it could not already decode.
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length === 0) throw new Error('Not connected. Call requestAccounts first.');
        return keyring.publicKeyFor(origin);
      }
      case PAGE_MESSAGES.GET_RECEIVE_ADDRESS: {
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length === 0) throw new Error('Not connected. Call requestAccounts first.');
        if (typeof keyring.stealthReceiveFor === 'function') {
          return keyring.stealthReceiveFor(origin);
        }
        return accounts[0];
      }
      case PAGE_MESSAGES.GET_BALANCE: {
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length === 0) throw new Error('Not connected. Call requestAccounts first.');
        // Honestly served, not advertised-and-refused: the worker has read-only access to
        // the public node, so it answers the connected account's balance. Returns sompi as
        // a STRING (chrome messaging cannot carry BigInt) in the KasWare-ish shape.
        if (typeof fetchBalanceSompi !== 'function') {
          throw new Error('Balance lookup is unavailable in this build.');
        }
        const addresses = typeof keyring.spendAddressesFor === 'function'
          ? await keyring.spendAddressesFor(origin)
          : accounts;
        let total = 0n;
        for (const address of addresses) {
          total += BigInt(await fetchBalanceSompi(address));
        }
        return { confirmed: String(total), total: String(total) };
      }
      case PAGE_MESSAGES.SIGN_MESSAGE: {
        // A signature is a signature: approved-but-locked parks (the card asks for the
        // unlock), never-approved refuses. The message is shown in full on the approval
        // card - a message signature is an authorization, and an authorization the user
        // cannot read is one they cannot refuse.
        if (!(await keyring.isConnected(origin))) {
          throw new Error('Not connected. Call requestAccounts first.');
        }
        // `msg.payload`, not `p`. `p` is handlePopup's local (`const p = msg.payload || {}`)
        // and does not exist in this function, so this threw
        // "ReferenceError: p is not defined" on every page-side signMessage call. That is
        // the ownership signature the Studio needs to publish a covenant page, so the one
        // feature this case was added for could never actually run. eslint no-undef had it.
        const message = msg.payload && msg.payload.message;
        if (typeof message !== 'string' || !message) {
          throw new Error('signMessage needs a message string.');
        }
        const options = messageOptions(msg.payload.options);
        messageBytes(message, options);
        // Guard fix 2026-12-16: refuse a message that starts like a transaction signature hash
        // before it is parked, so the page gets the refusal at once and no popup opens.
        assertMessageSignable(message, options);
        assertAdmissionCurrent(origin, admission);
        const authorizationSnapshot = typeof keyring.connectionAuthorizationSnapshot === 'function'
          ? await keyring.connectionAuthorizationSnapshot(origin)
          : null;
        assertAdmissionCurrent(origin, admission);
        return parkForApproval(
          APPROVAL_KINDS.SIGN_MESSAGE,
          origin,
          { message, ...(isPlainMessage(options) ? {} : { options }) },
          msg.id,
          admission,
          authorizationSnapshot?.accountFingerprint || null,
          null,
          authorizationSnapshot,
        );
      }

      case PAGE_MESSAGES.SIGN_PSKT: {
        // Approved-but-locked PARKS (the popup's unlock screen is the recovery); only a site
        // that was never approved is refused. accountsFor alone conflated the two, and the
        // conflation killed real deploys mid-flow with "Not connected" while the user's
        // approved connection sat in storage (see hostedRouter.js, same fix).
        if (!(await keyring.isConnected(origin))) {
          throw new Error('Not connected. Call requestAccounts first.');
        }
        assertAdmissionCurrent(origin, admission);
        const authorizationSnapshot = typeof keyring.connectionAuthorizationSnapshot === 'function'
          ? await keyring.connectionAuthorizationSnapshot(origin)
          : null;
        assertAdmissionCurrent(origin, admission);
        return parkForApproval(APPROVAL_KINDS.SIGN_PSKT, origin, {
          txJsonString: msg.payload.txJsonString,
          options: msg.payload.options,
        }, msg.id, admission, authorizationSnapshot?.accountFingerprint || null, null, authorizationSnapshot);
      }
      case PAGE_MESSAGES.SEND_KASPA_WITH_NOTE:
        throw new Error('The extension cannot send a payment with a note. No payment was submitted.');
      case PAGE_MESSAGES.SEND_KASPA: {
        if (!(await keyring.isConnected(origin))) {
          throw new Error('Not connected. Call requestAccounts first.');
        }
        assertAdmissionCurrent(origin, admission);
        const authorizationSnapshot = typeof keyring.connectionAuthorizationSnapshot === 'function'
          ? await keyring.connectionAuthorizationSnapshot(origin)
          : null;
        const accounts = await keyring.accountsFor(origin);
        assertAdmissionCurrent(origin, admission);
        const intent = normalizedSendIntent(msg.payload);
        const previous = blockingOperation(origin, intent, ownerTag(accounts[0]));
        if (previous) {
          // Amount tuples are not idempotency keys. A later, intentional payment may have
          // the same recipient and amount, so never silently answer it with an old receipt.
          // An uncertain or in-flight payment blocks another attempt.
          if (previous.state === 'accepted') throw acceptedReceiptError(previous);
          if (previous.state === 'unknown') throw operationError(previous);
          return runSendOperation(previous);
        }
        return parkForApproval(
          APPROVAL_KINDS.SEND,
          origin,
          intent,
          msg.id,
          admission,
          accounts[0] || authorizationSnapshot?.accountFingerprint || null,
          null,
          authorizationSnapshot,
        );
      }
      default:
        throw new Error(`unhandled page message ${msg.type}`);
    }
  }

  async function handlePopup(msg) {
    const p = msg.payload || {};
    switch (msg.type) {
      case POPUP_MESSAGES.GET_STATE: {
        await initialized;
        if (approvalPersistenceError) throw approvalPersistenceError;
        const state = await keyring.getState();
        const hasUnresolvedPayment = state.locked && [...sendOperations.values()]
          .some(operation => ['unknown','broadcasting'].includes(operation.state));
        return { ...state, pending: pendingList(), walletOperations: walletOperationList(state), hasUnresolvedPayment };
      }
      case POPUP_MESSAGES.CREATE_WALLET: return keyring.create(p.passphrase, p.words);
      case POPUP_MESSAGES.IMPORT_WALLET: return keyring.importMnemonic(p.mnemonic, p.passphrase);
      case POPUP_MESSAGES.UNLOCK: return keyring.unlock(p.passphrase);
      case POPUP_MESSAGES.LOCK: { sendReviews.clear(); keyring.lock(); return { locked: true }; }
      case POPUP_MESSAGES.GET_RECEIVE_ADDRESS:
        return keyring.withCurrentWallet(() => keyring.receiveAddress());
      case POPUP_MESSAGES.GET_SETTINGS: return keyring.settings();
      case POPUP_MESSAGES.SET_SETTINGS: return keyring.setSettings(p.patch);
      case POPUP_MESSAGES.BUILD_SEND:
        return keyring.withCurrentWallet(() => previewPayment(p));
      case POPUP_MESSAGES.CONFIRM_SEND:
        return { txid: await withOriginAuthorization(ownOrigin, () => confirmOwnSend(p)), state: 'accepted' };
      case POPUP_MESSAGES.CHECK_SEND_OPERATION:
        return checkWalletOperation(p.id);
      case POPUP_MESSAGES.DISMISS_SEND_OPERATION:
        return dismissWalletOperation(p.id);
      case POPUP_MESSAGES.CONFIRM_PENDING_SEND:
        return { txid: await confirmPendingSend(p.id, p.params), state: 'accepted' };
      case POPUP_MESSAGES.PREVIEW_PSKT: {
        const item = pendingOfKind(p.id, APPROVAL_KINDS.SIGN_PSKT);
        return keyring.signPsktSummary(item.payload);
      }
      case POPUP_MESSAGES.CONFIRM_PSKT: {
        const queued = pendingOfKind(p.id, APPROVAL_KINDS.SIGN_PSKT);
        return withOriginAuthorization(queued.origin, async () => {
          const item = pendingOfKind(p.id, APPROVAL_KINDS.SIGN_PSKT);
          const preview = keyring.signPsktSummary(item.payload);
          if (BigInt(preview.summary.feeSompi) < 0n) throw new Error('This transaction has outputs greater than its inputs. Signing refused.');
          if (JSON.stringify(preview.digests) !== JSON.stringify(p.expectedDigests)) {
            throw new Error('Transaction changed since the preview. Review it again before signing.');
          }
          const approved = await takeApproval(p.id, { kind: APPROVAL_KINDS.SIGN_PSKT });
          try {
            const signedJson = await keyring.withConnectedAccount(
              approved.origin,
              approved.authorizationSnapshot || approved.boundAccount,
              () => useOnce(approved, () => keyring.signPskt(approved.payload, p.expectedDigests).signedJson),
            );
            approved.resolve?.(signedJson);
            return { settled: approved.id, kind: approved.kind, interrupted: false };
          } catch (error) {
            withdraw(approved, error);
            approved.reject?.(error);
            throw error;
          }
        });
      }
      case POPUP_MESSAGES.CONFIRM_MESSAGE: {
        const queued = pendingOfKind(p.id, APPROVAL_KINDS.SIGN_MESSAGE);
        return withOriginAuthorization(queued.origin, async () => {
          const item = await takeApproval(p.id, { kind: APPROVAL_KINDS.SIGN_MESSAGE });
          try {
            const signature = await keyring.withConnectedAccount(
              item.origin,
              item.authorizationSnapshot || item.boundAccount,
              () => useOnce(item, () => keyring.signMessage(item.payload)),
            );
            item.resolve?.(signature);
            return { settled: item.id, kind: item.kind, interrupted: false };
          } catch (error) {
            withdraw(item, error);
            item.reject?.(error);
            throw error;
          }
        });
      }
      case POPUP_MESSAGES.COVENANT_ADDRESS: return { covenantAddress: keyring.covenantAddressFor(p.redeemHex) };
      case POPUP_MESSAGES.COVENANT_PREVIEW:
        return keyring.withCurrentWallet(() => previewPayment(p, 'claim'));
      case POPUP_MESSAGES.COVENANT_REDEEM:
        return { txid: await withOriginAuthorization(ownOrigin, () => confirmOwnCovenant(p)), state: 'accepted' };
      case POPUP_MESSAGES.APPROVE_CONNECT: {
        if (!p.approved) return settleApproval(p.id, false, undefined);
        const queued = pendingOfKind(p.id, APPROVAL_KINDS.CONNECT);
        return withOriginAuthorization(queued.origin, async () => {
          // Expiry and trusted pending-store consumption happen BEFORE the durable grant.
          // There is no later persistence step that can fail after the connection exists.
          const item = await takeApproval(p.id, { kind: APPROVAL_KINDS.CONNECT });
          try {
            await useOnce(item, () => keyring.approveConnection(item.origin, item.connectionSnapshot));
          } catch (error) {
            // approveConnection owns commit-or-rollback under the cross-tab keyring lock.
            // A semantic refusal such as a stale generation must never revoke a newer grant.
            withdraw(item, error);
            item.reject?.(error);
            throw error;
          }
          item.resolve?.();
          return { settled: item.id, kind: item.kind, interrupted: false };
        });
      }
      case POPUP_MESSAGES.APPROVE_SIGN: {
        // The popup did the signing work (it holds the user's confirmation and the
        // built result); the router only routes the outcome back to the page. Kind is
        // checked like APPROVE_CONNECT checks its own: settling a CONNECT through the
        // sign path would mint a connection without approveConnection ever running.
        const item = pending.get(String(p.id));
        if (!item) throw new Error(`No pending request ${p.id}.`);
        if (item.interrupted) throw new Error(APPROVAL_INTERRUPTED_ERROR);
        if (
          item.kind !== APPROVAL_KINDS.SIGN_PSKT
          && item.kind !== APPROVAL_KINDS.SEND
          && item.kind !== APPROVAL_KINDS.SIGN_MESSAGE
        ) {
          throw new Error(`Request ${p.id} is not a signing request.`);
        }
        if (p.approved) {
          throw new Error(
            item.kind === APPROVAL_KINDS.SEND
              ? 'Use the reviewed send confirmation to sign, journal, and broadcast this payment.'
              : 'Use the reviewed transaction or message confirmation to approve this signature.',
          );
        }
        return await settleApproval(p.id, !!p.approved, p.result);
      }
      case POPUP_MESSAGES.CANCEL_APPROVAL:
        return await settleApproval(p.id, false, undefined);
      default:
        throw new Error(`unhandled popup message ${msg.type}`);
    }
  }

  /** The chrome.runtime.onMessage entry. Always RESOLVES to an envelope. */
  async function route(msg, sender) {
    const kind = senderKind(sender);
    if (kind === 'foreign') return makeError(msg?.id, 'sender is not this extension');
    const defect = envelopeDefect(msg, { pageOnly: kind === 'page' });
    if (defect) return makeError(msg?.id, `refused: ${defect}`);
    try {
      // Do not duplicate mnemonic or passphrase strings in a review snapshot.
      if (kind === 'page' || ![POPUP_MESSAGES.CREATE_WALLET, POPUP_MESSAGES.IMPORT_WALLET,
        POPUP_MESSAGES.UNLOCK].includes(msg.type)) msg = reviewSnapshot(msg);
      await initialized;
      if (kind === 'page') {
        const origin = senderOrigin(sender);
        if (!origin) return makeError(msg.id, 'refused: page sender has no http(s) origin');
        return makeResponse(msg.id, await routePage(msg, origin, requesterOf(sender)));
      }
      return makeResponse(msg.id, await handlePopup(msg));
    } catch (e) {
      return makeError(msg.id, e || 'request failed');
    }
  }

  return {
    route,
    pendingList,
    ready: () => initialized,
    _pendingSize: () => pending.size,
    _sendOperations: () => [...sendOperations.values()].map((item) => structuredClone(item)),
  };
}
