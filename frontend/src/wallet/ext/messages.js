// messages.js - the extension's one message protocol, shared by every surface.
//
// Three parties talk: the injected page provider (window.covex, MAIN world), the popup,
// and the service worker that holds the session. Everything crosses as
// { covex: PROTOCOL_VERSION, type, id, payload } and returns
// { covex, type, id, ok, result?, error? }. One envelope, validated at every boundary,
// so a page cannot smuggle a malformed request past the worker by inventing fields.
//
// SECURITY SHAPE: the page provider can only reach the PAGE_* subset. The privileged
// operations (unlock, create, reveal) are POPUP_* and the worker refuses them unless the
// sender is a page on this extension's exact origin (popup or mobile popup tab).
// That check lives in the worker; the constants here are the vocabulary.

export const PROTOCOL_VERSION = 1;

// Page-reachable (window.covex -> content relay -> worker).
export const PAGE_MESSAGES = Object.freeze({
  REQUEST_ACCOUNTS: 'covex.page.requestAccounts',
  GET_ACCOUNTS: 'covex.page.getAccounts',
  // Revoke the browser-reported caller origin in durable wallet storage. The payload is
  // deliberately empty: neither the extension nor the hosted wallet trusts an origin a page
  // claims for itself.
  DISCONNECT: 'covex.page.disconnect',
  GET_NETWORK: 'covex.page.getNetwork',
  GET_BALANCE: 'covex.page.getBalance',
  SIGN_PSKT: 'covex.page.signPskt',
  SEND_KASPA: 'covex.page.sendKaspa',
  // A send that writes a short note into the transaction payload. A separate
  // type on purpose: a wallet that does not know it refuses the call, so a note is never
  // silently dropped from a payment that depends on it.
  SEND_KASPA_WITH_NOTE: 'covex.page.sendKaspaWithNote',
  // Explicitly abandons an in-flight approval by the page request id. The worker
  // still binds cancellation to the sender's real origin, so one site cannot cancel
  // another site's request even if it guesses an id.
  CANCEL_REQUEST: 'covex.page.cancelRequest',
  // KasWare parity: the x-only key behind the connected address. No NEW information crosses
  // the boundary - a version-0 kaspa address IS the x-only key, bech32-encoded - but code
  // written against KasWare probes for the method, and absence reads as "lesser wallet".
  GET_PUBLIC_KEY: 'covex.page.getPublicKey',
  GET_RECEIVE_ADDRESS: 'covex.page.getReceiveAddress',
  // Personal-message signing. Publishing a covenant's public page proves ownership with a
  // signature over a server-issued challenge, so without this the wallet that DEPLOYED a
  // covenant could not publish it.
  SIGN_MESSAGE: 'covex.page.signMessage',
});

// Popup-only (privileged).
export const POPUP_MESSAGES = Object.freeze({
  GET_STATE: 'covex.popup.getState',
  CREATE_WALLET: 'covex.popup.createWallet',
  IMPORT_WALLET: 'covex.popup.importWallet',
  UNLOCK: 'covex.popup.unlock',
  LOCK: 'covex.popup.lock',
  GET_RECEIVE_ADDRESS: 'covex.popup.getReceiveAddress',
  GET_BALANCE: 'covex.popup.getBalance',
  BUILD_SEND: 'covex.popup.buildSend',
  CONFIRM_SEND: 'covex.popup.confirmSend',
  CHECK_SEND_OPERATION: 'covex.popup.checkSendOperation',
  DISMISS_SEND_OPERATION: 'covex.popup.dismissSendOperation',
  // A dapp-requested send is signed, durably journaled, broadcast, and settled entirely in
  // the worker. Splitting those steps across the popup lets popup closure strand a payment.
  CONFIRM_PENDING_SEND: 'covex.popup.confirmPendingSend',
  PREVIEW_PSKT: 'covex.popup.previewPskt',
  CONFIRM_PSKT: 'covex.popup.confirmPskt',
  CONFIRM_MESSAGE: 'covex.popup.confirmMessage',
  GET_SETTINGS: 'covex.popup.getSettings',
  SET_SETTINGS: 'covex.popup.setSettings',
  // Native covenant redeem (the wallet's own /recover): derive the covenant address from
  // a redeem, preview, then sign+broadcast the P2SH claim (wallet/core/covenantSpend.js).
  COVENANT_ADDRESS: 'covex.popup.covenantAddress',
  COVENANT_PREVIEW: 'covex.popup.covenantPreview',
  COVENANT_REDEEM: 'covex.popup.covenantRedeem',
  APPROVE_CONNECT: 'covex.popup.approveConnect',
  APPROVE_SIGN: 'covex.popup.approveSign',
  CANCEL_APPROVAL: 'covex.popup.cancelApproval',
});

// Events the worker broadcasts to connected pages (the provider re-emits them).
export const PROVIDER_EVENTS = Object.freeze({
  ACCOUNTS_CHANGED: 'accountsChanged',
  NETWORK_CHANGED: 'networkChanged',
});

/** Wrap a request. `id` correlates request/response across the relay. */
export function makeRequest(type, payload, id) {
  return { covex: PROTOCOL_VERSION, type, id, payload: payload ?? {} };
}

export function makeResponse(id, result) {
  return { covex: PROTOCOL_VERSION, id, ok: true, result };
}

const TXID_RE = /^[0-9a-f]{64}$/i;

/** Copy only the recovery facts a page needs to avoid a blind retry. Stacks, causes, and
 *  arbitrary error properties never cross the extension boundary. */
function safeErrorMetadata(error) {
  if (!error || typeof error !== 'object') return {};
  const metadata = {};
  if (error.outcomeUnknown === true) metadata.outcomeUnknown = true;
  if (error.signatureOutcomeUnknown === true) metadata.signatureOutcomeUnknown = true;
  if (typeof error.txid === 'string' && TXID_RE.test(error.txid)) {
    metadata.txid = error.txid.toLowerCase();
  }
  if (error.acceptedReceipt === true && metadata.txid) metadata.acceptedReceipt = true;
  return metadata;
}

export function makeError(id, error) {
  const message = String(error?.message || error || 'request failed').slice(0, 1000);
  return { covex: PROTOCOL_VERSION, id, ok: false, error: message, ...safeErrorMetadata(error) };
}

// The page and the relay must agree about the same worker reply. An extra
// result on a failure (or any unrecognized success metadata) is ambiguous.
export function validWorkerResponse(response, type) {
  if (!response || typeof response !== 'object' || response.covex !== PROTOCOL_VERSION ||
      typeof response.id !== 'string' || !response.id || typeof response.ok !== 'boolean') return false;
  const fields = response.ok
    ? ['covex', 'id', 'ok', 'result']
    : ['covex', 'id', 'ok', 'error', 'outcomeUnknown', 'signatureOutcomeUnknown', 'acceptedReceipt', 'txid'];
  if (Object.keys(response).some(key => !fields.includes(key))) return false;
  if (response.ok) {
    return !isSendType(type) || (typeof response.result === 'string' && TXID_RE.test(response.result));
  }
  if (typeof response.error !== 'string' || response.error.length > 1000) return false;
  for (const key of ['outcomeUnknown', 'signatureOutcomeUnknown', 'acceptedReceipt']) {
    if (response[key] !== undefined && response[key] !== true) return false;
  }
  if (response.txid !== undefined && (typeof response.txid !== 'string' || !TXID_RE.test(response.txid))) return false;
  if (response.signatureOutcomeUnknown && !response.outcomeUnknown) return false;
  return !response.acceptedReceipt || (!!response.txid && !response.outcomeUnknown);
}

/** Rebuild the safe worker error shape in the page without trusting arbitrary relay fields. */
export function errorFromResponse(response) {
  const error = new Error(String(response?.error || 'request failed').slice(0, 1000));
  if (response?.outcomeUnknown === true) error.outcomeUnknown = true;
  if (response?.signatureOutcomeUnknown === true) error.signatureOutcomeUnknown = true;
  if (typeof response?.txid === 'string' && TXID_RE.test(response.txid)) {
    error.txid = response.txid.toLowerCase();
  }
  if (response?.acceptedReceipt === true && error.txid) error.acceptedReceipt = true;
  return error;
}

/** Both payment types: a plain send and a send with a payment note share every payment rule. */
export function isSendType(type) {
  return type === PAGE_MESSAGES.SEND_KASPA || type === PAGE_MESSAGES.SEND_KASPA_WITH_NOTE;
}

/** Only these calls can leave an outstanding authorization prompt. */
export function isReviewRequest(type) {
  return type === PAGE_MESSAGES.REQUEST_ACCOUNTS || type === PAGE_MESSAGES.SIGN_PSKT ||
    type === PAGE_MESSAGES.SIGN_MESSAGE || isSendType(type);
}

/** A response channel can disappear after the worker crossed a signing boundary. The page
 *  cannot prove whether that happened, so payment and signature calls fail conservatively. */
export function interruptedRequestError(type, ordinaryMessage) {
  if (isSendType(type)) {
    const error = new Error(
      'Covex Wallet stopped responding after the payment request was submitted. Its outcome is UNKNOWN. Check the wallet activity before retrying.',
    );
    error.outcomeUnknown = true;
    return error;
  }
  if (type === PAGE_MESSAGES.SIGN_PSKT || type === PAGE_MESSAGES.SIGN_MESSAGE) {
    const error = new Error(
      'Covex Wallet stopped responding after the signature request was submitted. Its outcome is UNKNOWN. Reconnect and review the request before retrying.',
    );
    error.outcomeUnknown = true;
    error.signatureOutcomeUnknown = true;
    return error;
  }
  return new Error(ordinaryMessage);
}

const ALL_PAGE_TYPES = new Set(Object.values(PAGE_MESSAGES));
const ALL_POPUP_TYPES = new Set(Object.values(POPUP_MESSAGES));

/** Validate an inbound envelope at a trust boundary. Returns a refusal string or null. */
export function envelopeDefect(msg, { pageOnly = false } = {}) {
  if (!msg || typeof msg !== 'object') return 'not an object';
  if (msg.covex !== PROTOCOL_VERSION) return `unknown protocol version ${msg.covex}`;
  if (typeof msg.type !== 'string') return 'missing type';
  const known = ALL_PAGE_TYPES.has(msg.type) || (!pageOnly && ALL_POPUP_TYPES.has(msg.type));
  if (!known) return pageOnly && ALL_POPUP_TYPES.has(msg.type)
    ? 'privileged message from a page context'
    : `unknown type ${msg.type}`;
  if (msg.id !== undefined && typeof msg.id !== 'string' && typeof msg.id !== 'number') {
    return 'id must be a string or number';
  }
  if (msg.payload !== undefined && (typeof msg.payload !== 'object' || msg.payload === null)) {
    return 'payload must be an object';
  }
  return null;
}
