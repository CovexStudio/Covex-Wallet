// approvalContract.js - one deadline and persistence contract for every extension surface.
//
// The page bridge, worker, popup, and Covex site must not invent independent timeout
// numbers. The worker owns the approval decision window. The relay and site receive only
// small, derived grace periods so the worker's explicit timeout reaches the caller first.

export const APPROVAL_DECISION_TIMEOUT_MS = 120_000;
export const APPROVAL_RELAY_GRACE_MS = 10_000;
export const APPROVAL_SITE_GRACE_MS = 5_000;
export const APPROVAL_REQUEST_TIMEOUT_MS = APPROVAL_DECISION_TIMEOUT_MS + APPROVAL_RELAY_GRACE_MS;
export const APPROVAL_SITE_TIMEOUT_MS = APPROVAL_REQUEST_TIMEOUT_MS + APPROVAL_SITE_GRACE_MS;

// Audit W-06: a connect request has its own, longer window, the same 10 minutes the hosted
// wallet gives it, because a first-time owner may have to create a vault and write down words
// before approving. Signing, sending and message requests keep the 120 second window.
export const APPROVAL_CONNECT_DECISION_TIMEOUT_MS = 10 * 60_000;
export const APPROVAL_CONNECT_REQUEST_TIMEOUT_MS = APPROVAL_CONNECT_DECISION_TIMEOUT_MS + APPROVAL_RELAY_GRACE_MS;
export const APPROVAL_CONNECT_SITE_TIMEOUT_MS = APPROVAL_CONNECT_REQUEST_TIMEOUT_MS + APPROVAL_SITE_GRACE_MS;

export const APPROVAL_STORE_KEY = 'covex.pendingApprovals.v2';
export const APPROVAL_STORE_VERSION = 2;
// Definitively rejected records may age out. Any state whose transaction may have reached a
// node is retained until explicit acknowledgement; elapsed time cannot resolve fund movement.
export const SEND_OPERATION_RETENTION_MS = 24 * 60 * 60 * 1000;

export const APPROVAL_TIMEOUT_ERROR = 'The request timed out waiting for approval in the Covex Wallet popup.';
export const APPROVAL_CANCELLED_ERROR = 'The request was cancelled before approval in the Covex Wallet popup.';
export const APPROVAL_INTERRUPTED_ERROR = 'The wallet background restarted before this request was answered. Dismiss it and retry from the page.';

/** The decision window for a request kind. Only connect gets the longer one. */
export function approvalDecisionTimeoutMs(kind) {
  return kind === 'connect' ? APPROVAL_CONNECT_DECISION_TIMEOUT_MS : APPROVAL_DECISION_TIMEOUT_MS;
}

export function approvalExpiresAt(createdAt, kind) {
  return Number(createdAt) + approvalDecisionTimeoutMs(kind);
}

export function approvalRemainingMs(expiresAt, at = Date.now()) {
  return Math.max(0, Number(expiresAt) - Number(at));
}

/**
 * Persist only routing metadata. Transaction bodies and messages remain in the live
 * worker, where the popup can review them. A restarted worker cannot safely reconnect
 * to the page's old response channel, so restored entries are display-and-dismiss only.
 */
export function approvalMetadata(item) {
  return {
    id: String(item.id),
    requestId: String(item.requestId),
    kind: String(item.kind),
    origin: String(item.origin),
    createdAt: Number(item.createdAt),
    expiresAt: Number(item.expiresAt),
  };
}

export function approvalStoreEnvelope(items, sendOperations = []) {
  return {
    version: APPROVAL_STORE_VERSION,
    items: items.map(approvalMetadata),
    // Signed transactions contain no private key. Keeping the exact signed body beside its
    // locally computed id lets a restarted worker rebroadcast the same transaction instead of
    // asking the user to sign a second spend from the same UTXOs.
    sendOperations: sendOperations.map((operation) => structuredClone(operation)),
  };
}

export function readApprovalStoreEnvelope(value) {
  if (!value || value.version !== APPROVAL_STORE_VERSION || !Array.isArray(value.items)) return [];
  return value.items;
}

export function readSendOperations(value) {
  if (!value || value.version !== APPROVAL_STORE_VERSION || !Array.isArray(value.sendOperations)) return [];
  return value.sendOperations;
}

export function createApprovalId(cryptoSource = globalThis.crypto) {
  if (typeof cryptoSource?.randomUUID === 'function') return `approval-${cryptoSource.randomUUID()}`;
  if (typeof cryptoSource?.getRandomValues !== 'function') {
    throw new Error('Secure approval identifiers are unavailable in this browser.');
  }
  const bytes = new Uint8Array(16);
  cryptoSource.getRandomValues(bytes);
  return `approval-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
