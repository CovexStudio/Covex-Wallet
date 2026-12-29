// hostedRouter.js - the WALLET side of the hosted connection, and its privilege boundary.
//
// It is the mirror of ext/workerRouter.js. That file trusts chrome's sender.origin because a
// page cannot forge what chrome reports about it; this one trusts MessageEvent.origin for the
// same reason - the browser sets it, and no script in the sending page can write it. Every
// other field in an inbound message is treated as a claim by an untrusted caller.
//
// THE SAME TWO RULES THE EXTENSION ROUTER ENFORCES, for the same reasons:
//
//   1. Reads are answered directly; anything that CONNECTS, SPENDS or SIGNS parks in a pending
//      queue and is settled only by this page's own approval UI. A caller can therefore never
//      approve itself, and a request nobody answers times out into an honest refusal rather
//      than hanging the caller forever.
//   2. A connected account is minted in exactly one place - keyring.approveConnection(origin),
//      reached only from an approved CONNECT. Until then getAccounts() answers [] no matter how
//      many times it is asked.
//
// PURE, so vitest grades it: no window, no DOM, no postMessage. The page wires it to those.

import { reviewSnapshot } from '../ext/approvalContract.js';
import { PAGE_MESSAGES } from '../ext/messages.js';
import { isAllowedSiteOrigin, normalizeOrigin } from './protocol.js';
import { decodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';
import { normalizeSendNote } from '../core/sendTx.js';
import { messageOptions, messageBytes, isPlainMessage, assertMessageSignable } from '../core/signMessage.js';

export const HOSTED_APPROVAL_TIMEOUT_MS = 120_000;
// A first-time owner may need to create a vault and record 24 recovery words before approving
// the site's connection. Keep this connect-only; spend and signature requests still expire fast.
export const HOSTED_CONNECT_APPROVAL_TIMEOUT_MS = 10 * 60_000;
export const HOSTED_APPROVAL_KINDS = Object.freeze({
  CONNECT: 'connect',
  SIGN_PSKT: 'signPskt',
  SEND: 'send',
  SIGN_MESSAGE: 'signMessage',
});

// One request of a kind per origin, and a small global cap. A hostile page can loop calls;
// without a bound the queue grows without limit and buries the real request under spam.
const MAX_PENDING_TOTAL = 8;

function unresolvedSendError(txid = null) {
  const error = new Error(
    'Payment confirmation already began, so its outcome is UNKNOWN. Reopen Covex Wallet and check Transaction recovery before sending again.',
  );
  error.outcomeUnknown = true;
  const normalizedTxid = typeof txid === 'string' ? txid.trim().toLowerCase() : '';
  if (/^[0-9a-f]{64}$/.test(normalizedTxid)) error.txid = normalizedTxid;
  return error;
}

function unresolvedSignatureError() {
  const error = new Error(
    'Signature creation already began, so its outcome is UNKNOWN. Reconnect and review the request before retrying.',
  );
  error.outcomeUnknown = true;
  error.signatureOutcomeUnknown = true;
  return error;
}

function normalizedSendPayload(raw, withNote = false) {
  const toAddress = String(raw?.toAddress ?? '').trim();
  try { decodeKaspaAddress(toAddress); } catch (error) {
    throw new Error('sendKaspa needs a checksum-valid mainnet recipient address.', { cause: error });
  }
  const rawSompi = raw?.sompi;
  const sompiTypeIsSafe = typeof rawSompi === 'bigint'
    || (typeof rawSompi === 'number' && Number.isSafeInteger(rawSompi))
    || (typeof rawSompi === 'string' && /^[0-9]+$/.test(rawSompi.trim()));
  let sompi;
  try { sompi = BigInt(rawSompi); } catch { sompi = 0n; }
  if (!sompiTypeIsSafe || sompi <= 0n) {
    throw new Error('sendKaspa needs a positive integer sompi amount.');
  }
  if (!withNote) return { toAddress: toAddress.toLowerCase(), sompi: sompi.toString() };
  const note = normalizeSendNote(raw?.note);
  if (!note) throw new Error('sendKaspaWithNote needs a non-empty note.');
  return { toAddress: toAddress.toLowerCase(), sompi: sompi.toString(), note };
}

/**
 * @param {object} cfg
 * @param {object} cfg.keyring                 - createSessionKeyring instance
 * @param {(address:string)=>Promise<bigint>} [cfg.fetchBalanceSompi]
 * @param {string[]} cfg.allowedOrigins        - site origins permitted to drive this wallet
 *                                             (REQUIRED; see the note in protocol.js)
 * @param {boolean} [cfg.allowHttpsOrigins]    - also accept any https origin after user approval
 * @param {()=>void} [cfg.onPendingChange]     - called whenever the pending queue changes
 * @param {()=>number} [cfg.now]
 */
export function createHostedRouter(cfg) {
  const { keyring } = cfg || {};
  if (!keyring) throw new Error('createHostedRouter needs the session keyring');
  const fetchBalanceSompi = cfg.fetchBalanceSompi;
  const allowedOrigins = cfg.allowedOrigins;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) {
    throw new Error('createHostedRouter needs a non-empty allowedOrigins list; it is the whole trust boundary.');
  }
  const allowHttpsOrigins = cfg.allowHttpsOrigins === true;
  const onPendingChange = cfg.onPendingChange || (() => {});
  const now = cfg.now || (() => Date.now());
  const approvalTimeoutMs = cfg.approvalTimeoutMs ?? HOSTED_APPROVAL_TIMEOUT_MS;
  // Audit W-06: connect has its own window. It never falls back to the signing override.
  const connectApprovalTimeoutMs = cfg.connectApprovalTimeoutMs ?? HOSTED_CONNECT_APPROVAL_TIMEOUT_MS;

  const pending = new Map(); // id -> { id, kind, origin, payload, resolve, reject, createdAt, timer }
  const originAuthorizationTails = new Map();
  const revokingOrigins = new Map();
  const originAuthorizationEpochs = new Map();
  let nextId = 1;

  /** Serialize connection approval, final signature creation, and revoke for one origin. This
   *  prevents an already-started approval from reminting permission after disconnect acks. */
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

  function assertAdmissionCurrent(origin, expectedEpoch) {
    if (revokingOrigins.has(origin) || authorizationEpoch(origin) !== expectedEpoch) {
      throw new Error('Covex Wallet disconnected this page while the request was starting. Connect again and retry.');
    }
  }

  function pendingList() {
    return [...pending.values()].map(({ id, kind, origin, payload, createdAt, via }) => ({
      id, kind, origin, payload, createdAt, via,
    }));
  }

  function pendingRejection(item, reason, knownResult = null) {
    if (item.kind === HOSTED_APPROVAL_KINDS.SEND && item.confirmationStarted) {
      return unresolvedSendError(knownResult);
    }
    if (item.signatureStarted) return unresolvedSignatureError();
    return reason instanceof Error ? reason : new Error(String(reason));
  }

  // Mobile browsers can stop every timer while hidden. Test the absolute clock at
  // each boundary, including after waiting for the vault or the origin lock.
  function expire(item, reason = 'The request timed out waiting for approval in Covex Wallet.') {
    if (pending.get(item.id) !== item || item.confirmationStarted) return;
    clearTimeout(item.timer);
    pending.delete(item.id);
    item.reject(pendingRejection(item, reason));
    onPendingChange();
  }

  function expirePending() {
    const time = now();
    for (const item of [...pending.values()]) {
      if (time < item.createdAt || time >= item.deadline) expire(item);
    }
  }

  function requireCurrent(id) {
    expirePending();
    const item = pending.get(id);
    if (!item) throw new Error(`No pending request ${id}.`);
    return item;
  }

  function parkForApproval(
    kind,
    origin,
    payload,
    boundAccount = null,
    connectionSnapshot = null,
    authorizationSnapshot = null,
    via = 'message',
    review = null,
  ) {
    expirePending();
    if (review?.cancelled) throw new Error('Review cancelled.');
    for (const p of pending.values()) {
      if (p.origin === origin && p.kind === kind) {
        throw new Error('This page already has the same request waiting in Covex Wallet. Answer it there first.');
      }
    }
    if (pending.size >= MAX_PENDING_TOTAL) {
      throw new Error('Too many requests are waiting in Covex Wallet. Answer them there first.');
    }
    const id = `hosted-${nextId++}`;
    return new Promise((resolve, reject) => {
      const createdAt = now();
      const budget = kind === HOSTED_APPROVAL_KINDS.CONNECT ? connectApprovalTimeoutMs : approvalTimeoutMs;
      const deadline = Math.min(createdAt + budget, review?.deadline ?? Infinity);
      if (deadline <= createdAt) throw new Error('The review has expired. Start a new request.');
      const pendingItem = {
        id, kind, origin, payload: Object.freeze(payload), boundAccount, connectionSnapshot, authorizationSnapshot,
        via: via === 'link' ? 'link' : 'message',
        resolve, reject, createdAt, deadline, review,
      };
      pendingItem.timer = setTimeout(() => expire(pendingItem), deadline - createdAt);
      if (review) review.dismiss = (reason) => expire(pendingItem, reason);
      pending.set(id, pendingItem);
      onPendingChange();
    });
  }

  /** Recheck the origin permission and account at the click and signing boundaries. A pending
   *  request belongs to the account that was active when it entered the queue. Replacement
   *  clears connections, and an account mismatch always requires a new connection approval. */
  async function runApprovalBoundary(id, action, markSignatureStarted) {
    const item = requireCurrent(id);
    if (item.kind === HOSTED_APPROVAL_KINDS.CONNECT) return action(null);
    const verifyController = markSignatureStarted && cfg.verifyBuild ? await cfg.verifyBuild() : null;
    requireCurrent(id);
    if (item.review && markSignatureStarted) {
      if (item.checking || item.signatureStarted) throw new Error('This review is already being processed.');
      item.checking = true;
      try {
        await item.review.confirm();
      } catch (error) {
        expire(item, error);
        throw error;
      } finally { item.checking = false; }
    }
    const beforeKeyUse = (account) => {
      requireCurrent(id);
      if (item.review?.account && item.review.account !== account) {
        const error = new Error('The reviewed account changed. Reconnect and review again.');
        expire(item, error);
        throw error;
      }
      if (markSignatureStarted) {
        if (item.used) throw new Error('This review has already been used.');
        // A send confirmation may await the journal lock after the UI timeout
        // has been disarmed. A timer suspension cannot extend signing consent.
        const time = now();
        if (time < item.createdAt || time >= item.deadline) throw new Error('Payment review expired. Review it again.');
        verifyController?.();
        item.used = true;
      }
    };
    return withOriginAuthorization(item.origin, async () => {
      requireCurrent(id);
      const signing = item.kind === HOSTED_APPROVAL_KINDS.SIGN_PSKT
        || item.kind === HOSTED_APPROVAL_KINDS.SIGN_MESSAGE;
      if (typeof keyring.withConnectedAccount === 'function') {
        const expectedBinding = item.authorizationSnapshot || item.boundAccount;
        return keyring.withConnectedAccount(item.origin, expectedBinding, async (account) => {
          beforeKeyUse(account);
          if (!item.boundAccount) item.boundAccount = account;
          if (signing && markSignatureStarted) item.signatureStarted = true;
          return action(account);
        });
      }
      if (!(await keyring.isConnected(item.origin))) {
        throw new Error('This wallet or connection changed while the request was waiting. Decline it, reconnect the page, and request the action again.');
      }
      const accounts = await keyring.accountsFor(item.origin);
      if (accounts.length === 0) {
        throw new Error('The wallet is locked. Unlock it before approving this request.');
      }
      const currentAccount = String(accounts[0] || '').trim().toLowerCase();
      const boundAccount = String(item.boundAccount || '').trim().toLowerCase();
      if (!currentAccount || (boundAccount && currentAccount !== boundAccount)) {
        throw new Error('The active wallet account changed while the request was waiting. Decline it, reconnect the page, and request the action again.');
      }
      beforeKeyUse(accounts[0]);
      if (!item.boundAccount) item.boundAccount = accounts[0];
      if (signing && markSignatureStarted) item.signatureStarted = true;
      return action(accounts[0]);
    });
  }

  async function runApprovalCurrent(id, action = (account) => account) {
    return runApprovalBoundary(id, action, true);
  }

  async function assertApprovalCurrent(id) {
    return runApprovalBoundary(id, (account) => account, false);
  }

  /** The approval UI settles a parked request. Approving a CONNECT is the ONE path that mints
   *  a connection, and it does so through the keyring, never by writing state here. */
  async function settleApproval(id, approved, result) {
    const item = requireCurrent(id);
    if (!approved) {
      clearTimeout(item.timer);
      pending.delete(id);
      onPendingChange();
      item.reject(pendingRejection(item, 'The request was declined in Covex Wallet.'));
      return { settled: true, approved: false };
    }
    if (item.kind === HOSTED_APPROVAL_KINDS.CONNECT) {
      return withOriginAuthorization(item.origin, async () => {
        try {
          requireCurrent(id);
          await keyring.approveConnection(item.origin, item.connectionSnapshot);
          const accounts = await keyring.accountsFor(item.origin);
          if (accounts.length === 0) throw new Error('The approved wallet account is unavailable. Reconnect and try again.');
          clearTimeout(item.timer);
          pending.delete(id);
          onPendingChange();
          item.resolve(accounts);
          return { settled: true, approved: true };
        } catch (error) {
          clearTimeout(item.timer);
          pending.delete(id);
          onPendingChange();
          item.reject(error);
          throw error;
        }
      });
    }
    try {
      // Revalidate and consume under the same origin + cross-tab vault critical section. A
      // sibling tab can therefore revoke either before this boundary (which rejects UNKNOWN
      // after signing began) or after the result was delivered, never between the final check
      // and delivery. This also guarantees a failed final check cannot strand a confirmed SEND
      // after beginSendApproval has intentionally removed its ordinary timeout.
      return await runApprovalBoundary(id, () => {
        requireCurrent(id);
        clearTimeout(item.timer);
        pending.delete(id);
        onPendingChange();
        item.resolve(result);
        return { settled: true, approved: true };
      }, false);
    } catch (error) {
      if (pending.get(id) === item) {
        clearTimeout(item.timer);
        pending.delete(id);
        onPendingChange();
        item.reject(pendingRejection(item, error, result));
      }
      throw error;
    }
  }

  /** A SEND approval deadline limits how long an untouched card may wait. Once the user has
   *  confirmed a payment, that ordinary approval timeout must never race signing, durable
   *  journaling, or POST and falsely tell the site it is safe to retry. The site transport has
   *  its own request bound and reports an unresolved posted SEND as UNKNOWN. */
  function beginSendApproval(id) {
    const item = requireCurrent(id);
    if (item.kind !== HOSTED_APPROVAL_KINDS.SEND) {
      throw new Error('Only a payment request can enter send confirmation.');
    }
    clearTimeout(item.timer);
    item.timer = null;
    item.confirmationStarted = true;
    return { started: true };
  }

  /** End a parked request with the precise wallet-side failure. This is used when durable
   * recovery finds an UNKNOWN send: the site must receive its txid and explorer instruction
   *  immediately rather than wait two minutes for an unrelated approval-timeout message. */
  function rejectApproval(id, reason) {
    const item = pending.get(id);
    if (!item) throw new Error(`No pending request ${id}.`);
    clearTimeout(item.timer);
    pending.delete(id);
    onPendingChange();
    const error = reason instanceof Error ? reason : new Error(String(reason || 'The wallet rejected this request.'));
    item.reject(error);
    return { settled: true, approved: false };
  }

  /** Reject everything still waiting (the window is closing, or the wallet locked). */
  function cancelAll(reason = 'Covex Wallet closed before the request was answered.') {
    for (const item of [...pending.values()]) {
      clearTimeout(item.timer);
      pending.delete(item.id);
      item.reject(pendingRejection(item, reason));
    }
    onPendingChange();
  }

  /** Revoke one site's unanswered requests after its durable permission is gone. A payment
   *  whose confirmation already started remains UNKNOWN, because disconnecting cannot prove
   *  that its broadcast did not begin. */
  function cancelOrigin(origin, reason = 'Covex Wallet disconnected this page before the request was answered.') {
    let changed = false;
    for (const item of [...pending.values()]) {
      if (item.origin !== origin) continue;
      clearTimeout(item.timer);
      pending.delete(item.id);
      item.reject(pendingRejection(item, reason));
      changed = true;
    }
    if (changed) onPendingChange();
  }

  /**
   * Handle one provider call from a site. `origin` MUST be the browser-reported
   * MessageEvent.origin; passing anything a caller supplied would dissolve the boundary.
   *
   * @returns {Promise<unknown>} the provider result, or throws with a caller-readable reason
   */
  function originPermitted(origin) {
    if (isAllowedSiteOrigin(origin, allowedOrigins)) return true;
    if (!allowHttpsOrigins) return false;
    const normalized = normalizeOrigin(origin);
    return normalized.startsWith('https://');
  }

  // Audit W-03: meta.via is 'link' when the request came in the wallet's own address (a same
  // tab or phone trip) rather than from a browser-stamped MessageEvent. The card then shows the
  // origin as a link the wallet opened, never as a request the site itself sent.
  async function handleRequest(type, payload, origin, meta = null) {
    const via = meta && meta.via === 'link' ? 'link' : 'message';
    if (!originPermitted(origin)) {
      throw new Error(`${origin || 'This site'} is not allowed to connect to Covex Wallet.`);
    }
    const p = reviewSnapshot(payload || {});
    const requestEpoch = authorizationEpoch(origin);
    switch (type) {
      case PAGE_MESSAGES.GET_NETWORK:
        // Static and public: this wallet is mainnet only and says so without a connection.
        return 'mainnet';

      case PAGE_MESSAGES.GET_ACCOUNTS:
        // The SILENT probe. [] until a connection exists and the wallet is unlocked; never
        // prompts, never parks, and never reveals an address to a site that has not been
        // approved for it.
        return keyring.accountsFor(origin);

      case PAGE_MESSAGES.DISCONNECT: {
        // `origin` is MessageEvent.origin, never a payload claim. A positive response means the
        // durable permission is gone and a silent account probe confirms no account remains.
        beginRevoke(origin);
        try {
          return await withOriginAuthorization(origin, async () => {
            // Remove queued work first. A CONNECT approval already waiting on this same origin
            // queue rechecks the map and cannot grant access after this operation completes.
            cancelOrigin(origin);
            await keyring.revokeConnection(origin);
            if (await keyring.isConnected(origin)) {
              throw new Error('Covex Wallet could not verify that this page was disconnected. Try again.');
            }
            const accounts = await keyring.accountsFor(origin);
            if (accounts.length > 0) {
              throw new Error('Covex Wallet still exposes an account to this page. The disconnect was not confirmed.');
            }
            return { revoked: true };
          });
        } finally {
          endRevoke(origin);
        }
      }

      case PAGE_MESSAGES.REQUEST_ACCOUNTS: {
        const existing = await keyring.accountsFor(origin);
        assertAdmissionCurrent(origin, requestEpoch);
        if (existing.length > 0) return existing;
        const connectionSnapshot = typeof keyring.connectionApprovalSnapshot === 'function'
          ? await keyring.connectionApprovalSnapshot(origin)
          : null;
        assertAdmissionCurrent(origin, requestEpoch);
        return parkForApproval(HOSTED_APPROVAL_KINDS.CONNECT, origin, {}, null, connectionSnapshot, null, via);
      }

      case PAGE_MESSAGES.GET_PUBLIC_KEY: {
        // Connected origins only, like every account read. The key IS the address (a version-0
        // kaspa address is the bech32-encoded x-only key), so nothing new is revealed - but an
        // unconnected site still learns nothing, not even that a wallet exists.
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length === 0) {
          if (await keyring.isConnected(origin)) {
            throw new Error('The wallet is locked. Unlock it in the Covex Wallet window.');
          }
          throw new Error('Not connected. Call requestAccounts first.');
        }
        return keyring.publicKeyFor(origin);
      }

      case PAGE_MESSAGES.GET_RECEIVE_ADDRESS: {
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length === 0) {
          if (await keyring.isConnected(origin)) {
            throw new Error('The wallet is locked. Unlock it in the Covex Wallet window.');
          }
          throw new Error('Not connected. Call requestAccounts first.');
        }
        if (typeof keyring.stealthReceiveFor === 'function') {
          return keyring.stealthReceiveFor(origin);
        }
        return accounts[0];
      }

      case PAGE_MESSAGES.GET_BALANCE: {
        const accounts = await keyring.accountsFor(origin);
        if (accounts.length === 0) {
          // Reads cannot park (there is nothing to approve), but the reason must be the TRUE
          // one: a locked wallet and an unconnected site need different next moves.
          if (await keyring.isConnected(origin)) {
            throw new Error('The wallet is locked. Unlock it in the Covex Wallet window.');
          }
          throw new Error('Not connected. Call requestAccounts first.');
        }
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
        if (typeof p.message !== 'string' || !p.message) {
          throw new Error('signMessage needs a message string.');
        }
        const msgOptions = messageOptions(p.options);
        messageBytes(p.message, msgOptions);
        // Guard fix 2026-12-16: a message that starts like a transaction signature hash is
        // refused HERE, before anything is parked, so the site gets the refusal at once and no
        // approval card opens. Before, the card showed the refusal with Approve disabled and
        // never answered the site, so the call hung until the approval timed out.
        assertMessageSignable(p.message, msgOptions);
        assertAdmissionCurrent(origin, requestEpoch);
        const authorizationSnapshot = typeof keyring.connectionAuthorizationSnapshot === 'function'
          ? await keyring.connectionAuthorizationSnapshot(origin)
          : null;
        const accounts = await keyring.accountsFor(origin);
        assertAdmissionCurrent(origin, requestEpoch);
        return parkForApproval(
          HOSTED_APPROVAL_KINDS.SIGN_MESSAGE,
          origin,
          { message: p.message, ...(isPlainMessage(msgOptions) ? {} : { options: msgOptions }) },
          accounts[0] || authorizationSnapshot?.accountFingerprint || null,
          null,
          authorizationSnapshot,
          via,
          meta?.review,
        );
      }

      case PAGE_MESSAGES.SIGN_PSKT: {
        // CONNECTED is a fact in storage; UNLOCKED is a fact in page memory - and conflating
        // them here produced the product's worst error. accountsFor answers [] for BOTH cases,
        // so a user whose wallet had merely auto-locked was told "Not connected. Call
        // requestAccounts first." and their deploy DIED, mid-flow, while the connection they
        // had approved sat right there in storage. The two cases now part ways: a site that
        // was never approved is refused as before, but an APPROVED site's signing request
        // PARKS - the approval card renders its locked state ("unlock the wallet above"),
        // unlocking re-renders it answerable, and the deploy continues instead of dying.
        if (!(await keyring.isConnected(origin))) {
          throw new Error('Not connected. Call requestAccounts first.');
        }
        if (typeof p.txJsonString !== 'string' || !p.txJsonString) {
          throw new Error('signPskt needs a txJsonString.');
        }
        assertAdmissionCurrent(origin, requestEpoch);
        const authorizationSnapshot = typeof keyring.connectionAuthorizationSnapshot === 'function'
          ? await keyring.connectionAuthorizationSnapshot(origin)
          : null;
        const accounts = await keyring.accountsFor(origin);
        assertAdmissionCurrent(origin, requestEpoch);
        return parkForApproval(HOSTED_APPROVAL_KINDS.SIGN_PSKT, origin, {
          txJsonString: p.txJsonString,
          options: p.options && typeof p.options === 'object' ? p.options : {},
        }, accounts[0] || authorizationSnapshot?.accountFingerprint || null, null, authorizationSnapshot, via, meta?.review);
      }

      case PAGE_MESSAGES.SEND_KASPA:
      case PAGE_MESSAGES.SEND_KASPA_WITH_NOTE: {
        // Same split as SIGN_PSKT above: approved-but-locked parks (the card asks for the
        // unlock), never-approved refuses.
        if (!(await keyring.isConnected(origin))) {
          throw new Error('Not connected. Call requestAccounts first.');
        }
        const sendPayload = normalizedSendPayload(p, type === PAGE_MESSAGES.SEND_KASPA_WITH_NOTE);
        assertAdmissionCurrent(origin, requestEpoch);
        const authorizationSnapshot = typeof keyring.connectionAuthorizationSnapshot === 'function'
          ? await keyring.connectionAuthorizationSnapshot(origin)
          : null;
        const accounts = await keyring.accountsFor(origin);
        assertAdmissionCurrent(origin, requestEpoch);
        return parkForApproval(
          HOSTED_APPROVAL_KINDS.SEND,
          origin,
          sendPayload,
          accounts[0] || authorizationSnapshot?.accountFingerprint || null,
          null,
          authorizationSnapshot,
          via,
        );
      }

      default:
        throw new Error(`Covex Wallet does not support ${type}.`);
    }
  }

  return {
    handleRequest, pendingList, expirePending, assertApprovalCurrent, runApprovalCurrent,
    beginSendApproval, settleApproval, rejectApproval, cancelAll,
    pendingCount: () => pending.size,
  };
}
