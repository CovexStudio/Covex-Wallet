// connect.js - the dapp-connection surface of the hosted wallet (wallet.covex.studio).
//
// This is what makes Covex Wallet usable from covex.studio with NO EXTENSION, on desktop and in
// ordinary Chrome, Safari, Firefox, and other modern mobile tabs. The site opens this page in
// an isolated frame, and the two speak the graded postMessage protocol in
// frontend/src/wallet/hosted/protocol.js. The privilege decisions all live in hostedRouter.js;
// this file is the wiring plus the approval UI a human reads before anything is signed.
//
// SECURITY, in one line each:
//   - the ONLY inbound origin ever trusted is MessageEvent.origin, set by the browser;
//   - a message is ignored unless it came from the window that opened this one;
//   - nothing that spends or signs happens without a click on this page, on this origin;
//   - the vault never leaves this origin, so the site cannot read it even if the site is broken.
//
// The wallet stays fully usable as a normal wallet while a site is connected; the request card
// appears over whatever screen is showing and disappears when it is answered.

import { feeBasis } from '../../frontend/src/wallet/core/feeMass.js';
import { readIndexedTransaction } from '../../frontend/src/wallet/core/indexedReceipt.js';
import { boundedWalletAction } from './uiLogic.js';
import { setExplorerLink } from '../../frontend/src/wallet/core/explorer.js';
import { createHostedRouter } from '../../frontend/src/wallet/hosted/hostedRouter.js';
import {
  HOSTED_KINDS,
  hostedEnvelopeDefect,
  isAllowedSiteOrigin,
  makeHostedError,
  makeHostedEvent,
  makeHostedResponse,
  makeReady,
  randomRequestId,
  normalizeOrigin,
} from '../../frontend/src/wallet/hosted/protocol.js';
import { PAGE_MESSAGES, PROVIDER_EVENTS } from '../../frontend/src/wallet/ext/messages.js';
import { createRequestFlow } from './requestMode.js';
import { readUrlRequest, makeUrlResponse } from '../../frontend/src/wallet/hosted/returnUrl.js';
import { fetchAddressBalanceSompi, readSpendUtxos, assertRecentSpend, encodeKaspaAddress } from '../../frontend/src/wallet/core/index.js';
import { ADDRESS_VERSION } from '../../frontend/src/lib/multiparty/kaspaAddress.js';
import { utxoPrefetchUsable } from '../../frontend/src/wallet/hosted/utxoPrefetch.js';
import {
  assertSendPreviewUnchanged,
  createHostedSendJournal,
  hostedInputKey,
} from '../../frontend/src/wallet/hosted/sendJournal.js';
import { describeLockingScript } from './scriptReadout.js';
import { reviewSignRequest } from './requestReview.js';
import { originTrust, sealLine, assertReviewedSigner, needsScriptReview, verifyHostedBuild } from './requestTrust.js';
import { messageWords, messageDigest } from '../../frontend/src/wallet/core/signMessage.js';
import { formatKas, middleTruncate } from './walletView.js';
import { schnorrXonlyHexFromAddress } from '../../frontend/src/lib/multiparty/kaspaAddress.js';

// NO FLAT FEE HERE EITHER. This path carried a hardcoded 10000 sompi long after the wallet's
// own send screen had been moved to mass-based pricing, and it is the path a SITE drives - so
// paying for a tier on covex.studio died at the node with "transaction has 10000 fees which is
// under the required amount of 203600 for compute mass 2036", twice, while the wallet showed a
// perfectly ordinary Approve button. A node prices by COMPUTE MASS; a constant cannot.

// ── THE TRUST BOUNDARY, written out in one place ─────────────────────────────────────────────
// The sites this wallet will answer without an extra origin warning. EXACT origins, no
// wildcards and no suffix matching: a suffix test on 'covex.studio' would also accept
// 'evil-covex.studio', which is precisely the shape of attack an allowlist exists to stop
// (isAllowedSiteOrigin is exact, and its test pins that case). Any other https origin may
// still ASK, but only after this page shows that exact origin and the user clicks Connect.
// HTTP is refused except for the loopback entries below, which exist only when this wallet
// document itself is served from a loopback host.
//
// It lives in the wallet build and not in the shared protocol module because frontend/src may
// not carry the production site host as a string literal; see the note in protocol.js.
//
// The localhost entries exist only when this wallet document itself is served from a loopback
// host for development/e2e. They are absent at wallet.covex.studio: a random local web server
// must not become a production-wallet caller merely because it runs on the user's machine.
const localWalletHost = (() => {
  try {
    const host = globalThis.location?.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch { return false; }
})();
const ALLOWED_SITE_ORIGINS = Object.freeze([
  'https://covex.studio',
  'https://www.covex.studio',
  ...(localWalletHost ? ['http://localhost:5173', 'http://localhost:4173'] : []),
]);

export function isPermittedHostedOrigin(origin) {
  if (isAllowedSiteOrigin(origin, ALLOWED_SITE_ORIGINS)) return true;
  const normalized = normalizeOrigin(origin);
  return normalized.startsWith('https://');
}
const EMBEDDED_REQUEST_MESSAGE =
  'Covex Wallet cannot approve requests inside an embedded frame. Open it in its own top-level window or tab, then retry.';

/** A frame's parent controls its visible crop and can draw over it. That makes a framed wallet
 *  unsuitable for any approval, even when the parent origin is allowlisted. */
export function hostedRequestContextError(windowLike = globalThis.window) {
  try {
    if (windowLike && windowLike.top === windowLike) return null;
  } catch { /* an unreadable top context is embedded and therefore refused */ }
  return new Error(EMBEDDED_REQUEST_MESSAGE);
}

export function assertTopLevelWalletApproval(windowLike = globalThis.window) {
  const error = hostedRequestContextError(windowLike);
  if (error) throw error;
  return true;
}

export async function dismissHostedSendOperation(
  sendJournal,
  operationId,
  windowLike = globalThis.window,
) {
  assertTopLevelWalletApproval(windowLike);
  return sendJournal.dismiss(operationId);
}

/**
 * @param {object} deps
 * @param {object} deps.keyring   - the page's createSessionKeyring instance
 * @param {() => void} deps.refresh - re-render the main wallet screens after a state change
 */
export const walletBuild = Object.freeze({
  ...globalThis.__COVEX_WALLET_IDENTITY__,
  shell_hash: '__COVEX_WALLET_SHELL__',
});
export const verifyWalletBuild = () => verifyHostedBuild(walletBuild);

export function startConnectSurface({ keyring, refresh, accounts = null }) {
  // WHO ARE WE ANSWERING? The window that sent the last accepted message - NOT window.opener.
  //
  // This gated on window.opener at first, and that broke exactly when it mattered most. An
  // opener reference dies when the tab that opened this window is closed, so after a user had
  // closed or replaced their Covex tab (which happens constantly across deploys and reloads),
  // the wallet ignored every message from a perfectly legitimate site: the site sat on "approve
  // the connection in your wallet popup" while the wallet showed its ordinary screen with no
  // approval card and no way to produce one. Reported from live use, and correctly reported as
  // "the wallet needs an approve button".
  //
  // The opener check was never the trust boundary anyway. The boundary is (1) the ORIGIN, which
  // the browser stamps on every message and no page can forge, checked against an exact
  // allowlist, and (2) the user's own click on the approval card, without which nothing is
  // connected, signed or sent. Window identity added no security on top of those two and cost
  // the product a working reconnect.
  // EVERY live site window, not one. The first version of this kept a single `peer` and
  // overwrote it on each accepted message, which is wrong in a way that only shows up with two
  // tabs open: the site polls HELLO on a timer until it gets READY, so a second Covex tab can
  // overwrite the peer WHILE a signature sits parked waiting for the user's approval click.
  // The approval then posts the response to the wrong window - the tab that actually asked
  // hangs forever, which is the same "the site just spins" symptom this whole change set exists
  // to kill. A response now goes to the exact window that sent the request (captured per
  // message, below); this set is only for UNSOLICITED events, which every live site gets.
  const peers = new Set(); // of { win, origin, lastAccounts }

  const router = createHostedRouter({
    keyring,
    allowedOrigins: ALLOWED_SITE_ORIGINS,
    verifyBuild: verifyWalletBuild,
    allowHttpsOrigins: true,
    fetchBalanceSompi: (address) => fetchAddressBalanceSompi(address, 'mainnet'),
    onPendingChange: renderPending,
  });

  // opened by a site to answer ONE request (connect). The page shows only the approve
  // card, then closes itself or sends the tab back to the site. See requestMode.js.
  const requestFlow = createRequestFlow({
    win: window,
    allowedOrigins: ALLOWED_SITE_ORIGINS,
    embedded: !!hostedRequestContextError(window),
  });

  const bar = document.getElementById('dapp-bar');
  const card = document.getElementById('dapp-request');
  const recoverySurface = document.getElementById('transaction-recovery');
  const recentActivitySurface = document.getElementById('recent-activity');
  const sendJournal = createHostedSendJournal({
    onChange: renderJournalSurfaces,
  });
  const sendNotices = new Map();
  const replaySettlements = new Set();
  let approvalRestoreFocus = null;
  let activeDecline = null;
  // A site connect/sign can arrive before this device has a vault. Covering Create/Restore
  // with a sheet whose only live button is Decline deadlocks a new user. Hold the request in
  // the router, hide the sheet during setup, and paint it again once the wallet is unlocked.
  let holdApprovalForSetup = false;

  // A locked wallet must not reveal other accounts' payment details.
  function walletAddresses(state) {
    if (!state?.address || state.hasVault !== true || state.locked !== false || state.network !== 'mainnet') return new Set();
    return new Set([state.address, state.receiveAddress, state.kip22Address, state.p2pkAddress]
      .filter(Boolean).map(address => String(address).trim().toLowerCase()));
  }

  let receiptAccounts = new Set();
  function setReceiptAccount(state) {
    receiptAccounts = walletAddresses(state);
    renderJournalSurfaces();
  }

  function ownsReceipt(operation) {
    const owner = operation.operationType === 'covenant' ? operation.intent.toAddress : operation.intent.fromAddress;
    return receiptAccounts.has(owner);
  }

  function renderJournalSurfaces() {
    renderTransactionRecovery();
    renderRecentActivity();
  }

  function appendTransactionLink(parent, txid, label = 'View on the explorer') {
    const link = document.createElement('a');
    setExplorerLink(link, 'transaction', txid, 'mainnet');
    link.textContent = label;
    parent.append(link);
  }

  function renderTransactionRecovery() {
    if (!recoverySurface) return;
    const journalStatus = sendJournal.status();
    // A window a site opened for one request shows that request, not old receipts. Accepted
    // receipts stay in Recent activity on the wallet home; anything still unsettled (result
    // unknown, being checked, ready for recovery) keeps showing here because it guards money.
    const approvalOpen = typeof document !== 'undefined' && document.body
      && document.body.classList.contains('approval-open');
    const requestWindow = typeof document !== 'undefined' && document.body
      && document.body.classList.contains('request-mode');
    const shownOperations = journalStatus.operations.filter(operation =>
      ownsReceipt(operation) && (!requestWindow || operation.state !== 'accepted'));
    const lockedNotice = !receiptAccounts.size && journalStatus.operations.some(operation => operation.state !== 'accepted');
    recoverySurface.textContent = '';
    if (approvalOpen || (!lockedNotice && journalStatus.available && shownOperations.length === 0)) {
      recoverySurface.hidden = true;
      return;
    }
    recoverySurface.hidden = false;
    const heading = document.createElement('h2');
    heading.textContent = 'Transaction recovery';
    heading.tabIndex = -1;
    recoverySurface.append(heading);
    if (lockedNotice) {
      const notice = document.createElement('p');
      notice.textContent = 'Unlock the matching wallet to check an unfinished payment.';
      recoverySurface.append(notice);
    }
    if (!journalStatus.available) {
      const warning = document.createElement('p');
      warning.className = 'warn';
      warning.textContent = `${journalStatus.error} New payments and covenant claims are disabled until the wallet is reloaded with working local storage.`;
      recoverySurface.append(warning);
    }
    for (const operation of shownOperations) {
      const noun = operation.operationType === 'covenant' ? 'Covenant recovery' : 'Payment';
      const item = document.createElement('article');
      item.className = `transaction-record state-${operation.state}`;
      const title = document.createElement('strong');
      title.textContent = operation.state === 'accepted' ? `${noun} accepted`
        : operation.state === 'unknown' ? `${noun} result unknown`
        : operation.state === 'interrupted' ? `${noun} interrupted`
        : `${noun} in progress`;
      const detail = document.createElement('p');
      detail.setAttribute('role','status');
      detail.textContent = operation.state === 'unknown'
        ? 'Do not send again. Checking shares this ID with the public Kaspa index.'
        : operation.state === 'accepted'
          ? 'Accepted. Keep this receipt until you verify settlement.'
          : operation.state === 'interrupted'
            ? 'The wallet stopped before sending. Clear this record to start a new review.'
            : 'Waiting for a response. Do not send again.';
      const txid = document.createElement('code');
      txid.textContent = operation.txid;
      item.append(title, detail, txid);
      appendTransactionLink(item, operation.txid);
      if (operation.state === 'unknown') {
        const check = document.createElement('button');
        check.type = 'button';
        check.className = 'primary transaction-clear';
        check.textContent = 'Check transaction';
        check.onclick = async () => {
          if (check.disabled) return;
          check.disabled = true;
          detail.textContent = 'Checking the transaction and its inputs…';
          try {
            assertTopLevelWalletApproval(window);
            await assertCurrentWalletOwns(operation);
            const observed = await boundedWalletAction(signal =>
              readIndexedTransaction(operation.txid, signal));
            await assertCurrentWalletOwns(operation);
            await sendJournal.reconcile(operation.id, observed);
            recoverySurface.querySelector('h2')?.focus();
          } catch {
            detail.textContent = 'Still unresolved. Check your wallet history and try the lookup later. Do not send again.';
            check.disabled = false;
          }
        };
        item.append(check);
      }
      if (operation.state === 'accepted' || operation.state === 'interrupted') {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'ghost transaction-clear';
        clear.textContent = operation.state === 'accepted' ? 'Clear receipt' : 'Clear interrupted review';
        clear.onclick = async () => {
          clear.disabled = true;
          try {
            await assertCurrentWalletOwns(operation);
            await dismissHostedSendOperation(sendJournal, operation.id, window);
          } catch {
            renderTransactionRecovery();
          }
        };
        item.append(clear);
      }
      recoverySurface.append(item);
    }
  }

  function renderRecentActivity() {
    if (!recentActivitySurface) return;
    const { available, operations: records } = sendJournal.status();
    const operations = records.filter(ownsReceipt);
    recentActivitySurface.textContent = '';
    if (!available) {
      const unavailable = document.createElement('p');
      unavailable.className = 'empty-state';
      unavailable.textContent = 'Activity receipts are unavailable because protected local storage could not be read.';
      recentActivitySurface.append(unavailable);
      return;
    }
    if (operations.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'No transactions yet.';
      recentActivitySurface.append(empty);
      return;
    }
    for (const operation of operations.slice(0, 5)) {
      const row = document.createElement('article');
      row.className = `activity-row state-${operation.state}`;
      const icon = document.createElement('span');
      icon.className = 'activity-icon';
      icon.textContent = operation.operationType === 'covenant' ? 'C' : '↑';
      const copy = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = operation.operationType === 'covenant' ? 'Covenant transaction' : 'Sent KAS';
      const detail = document.createElement('small');
      const stateLabel = operation.state === 'accepted' ? 'Accepted by node'
        : operation.state === 'unknown' ? 'Result needs checking'
        : 'Protected recovery in progress';
      detail.textContent = `${exactKas(operation.intent.sompi).replace(/ \([^)]*\)$/, '')} - ${stateLabel}`;
      copy.append(title, detail);
      const link = document.createElement('a');
      setExplorerLink(link, 'transaction', operation.txid, 'mainnet');
      link.textContent = 'View';
      row.append(icon, copy, link);
      recentActivitySurface.append(row);
    }
  }

  renderJournalSurfaces();
  void sendJournal.recover().catch(() => {}).finally(renderJournalSurfaces);

  /** Remember a live site window. Closed ones are dropped here rather than accumulating. */
  function rememberPeer(win, origin) {
    for (const p of peers) {
      if (p.win === win) {
        if (p.origin !== origin) {
          p.origin = origin;
          p.lastAccounts = null;
        }
        return;
      }
      if (isGone(p.win)) peers.delete(p);
    }
    peers.add({ win, origin, lastAccounts: null });
  }

  /** `closed` is one of the few properties readable on a cross-origin WindowProxy, but a
   *  detached one can still throw. A window we cannot even ask about is gone for our purposes. */
  function isGone(win) {
    try { return !win || win.closed; } catch { return true; }
  }

  // The pending card lives here, never in the address, storage or a worker.
  // Only the original WindowProxy can resume it or confirm it is still wanted.
  const reviews = new Map();
  const interruption = 'The original review is no longer active. Return to the app and review again.';
  function reviewFor(msg, from, origin, reply) {
    const { digest, deadline, account, network } = msg.review;
    if (!from || reviews.size >= 8 || reviews.has(msg.id) || !/^[0-9a-f]{64}$/.test(digest)
        || !Number.isSafeInteger(deadline) || Date.now() >= deadline || network !== 'mainnet'
        || (account !== null && typeof account !== 'string')) throw new Error(interruption);
    const review = {
      from, origin, digest, deadline, account,
      cancel() {
        review.cancelled = true;
        review.finish?.(false);
        review.dismiss?.(interruption);
      },
      // This is a liveness check AFTER a real click. A reply cannot start signing.
      async confirm() {
        const challenge = randomRequestId();
        await new Promise((resolve, reject) => {
          const until = Math.min(deadline, Date.now() + 8000);
          const timer = setTimeout(() => review.finish?.(false), Math.max(0, until - Date.now()));
          review.challenge = challenge;
          review.finish = ok => {
            clearTimeout(timer);
            review.finish = null;
            if (ok && !review.cancelled && Date.now() < until) resolve();
            else reject(new Error(interruption));
          };
          reply(makeHostedEvent('covexReview', { id: msg.id, challenge }));
        });
        const state = await keyring.getState();
        if (state.locked || state.network !== network || !state.address ||
            (account && state.address !== account) || isGone(from)) throw new Error(interruption);
      },
    };
    reviews.set(msg.id, review);
    // Browsers can forget the popup name on reload. Send only a wake-up to
    // the original page handle. Never send the payload or an approval.
    review.wake = setInterval(() => {
      if (Date.now() >= deadline || isGone(from)) {
        clearInterval(review.wake);
        review.cancel();
      } else reply(makeHostedEvent('covexReviewWaiting', { id: msg.id }));
    }, 750);
    return review;
  }

  function reviewControl(control, from, origin, reply) {
    const { id, digest, action, challenge } = control;
    const review = reviews.get(id);
    if (!review || review.from !== from || review.origin !== origin || review.digest !== digest) {
      if (typeof id === 'string' && (action === 'resume' || action === 'status')) {
        reply(makeHostedError(id, new Error(interruption)));
      }
      return;
    }
    if (action === 'cancel' || Date.now() >= review.deadline) review.cancel();
    if (action === 'confirm' && challenge && challenge === review.challenge) review.finish?.(true);
  }

  const checkClock = () => router.expirePending();
  window.addEventListener('focus', checkClock);
  window.addEventListener('pageshow', checkClock);
  document.addEventListener('visibilitychange', checkClock);

  // ── inbound ────────────────────────────────────────────────────────────────
  window.addEventListener('message', async (ev) => {
    // THE GATE: the browser-reported origin must be one this wallet serves. ev.origin is set by
    // the browser and cannot be written by the sending page, so this is the real boundary; every
    // state change behind it still needs the user's click on the approval card.
    const origin = normalizeOrigin(ev.origin);
    if (!isPermittedHostedOrigin(origin)) return;
    const msg = ev.data;
    if (hostedEnvelopeDefect(msg)) return;

    // Reply to whoever actually sent THIS message, at the origin the browser reported for it.
    // Captured in a local, so a second tab arriving mid-approval cannot redirect this reply.
    const from = ev.source;
    const replyTo = (m) => {
      try { from.postMessage(m, origin); } catch { /* that window went away */ }
    };
    const contextError = hostedRequestContextError(window);
    if (from && !contextError) rememberPeer(from, origin);
    // A live conversation means this is not a standalone visit, whatever window.opener says.
    const hint = document.getElementById('standalone-hint');
    if (hint) hint.hidden = true;

    if (!contextError) requestFlow.noteActivity();
    if (msg.kind === HOSTED_KINDS.HELLO) {
      if (!contextError && msg.control) {
        reviewControl(msg.control, from, origin, replyTo);
        return;
      }
      if (!contextError) showBar(origin);
      replyTo({ ...makeReady(), reviewVersion: 1, build: walletBuild });
      return;
    }
    if (msg.kind !== HOSTED_KINDS.REQUEST) return;
    if (contextError) {
      replyTo(makeHostedError(msg.id, contextError));
      return;
    }

    const endsConnectTrip = requestFlow.active && requestFlow.mode === 'popup'
      && msg.type === PAGE_MESSAGES.REQUEST_ACCOUNTS;
    // A payment or signature asked for in the connect popup keeps it open until it is answered.
    const followUp = requestFlow.active && requestFlow.mode === 'popup'
      && msg.type !== PAGE_MESSAGES.REQUEST_ACCOUNTS && requestFlow.holdOpen();
    let review;
    try {
      if (msg.review && (msg.type === PAGE_MESSAGES.SIGN_PSKT || msg.type === PAGE_MESSAGES.SIGN_MESSAGE)) {
        review = reviewFor(msg, from, origin, replyTo);
      }
      const result = await router.handleRequest(msg.type, msg.payload, origin, { review });
      replyTo(makeHostedResponse(msg.id, result));
      if (endsConnectTrip) {
        const first = Array.isArray(result) ? result[0] : null;
        requestFlow.finish({ status: first ? 'ok' : 'no', address: first });
      }
    } catch (e) {
      replyTo(makeHostedError(msg.id, e));
      if (endsConnectTrip) requestFlow.finish({ status: 'no' });
    } finally {
      if (review) {
        clearInterval(review.wake);
        review.finish?.(false);
        reviews.delete(msg.id);
      }
      if (followUp) requestFlow.followUpDone({ pending: router.pendingCount ? router.pendingCount() : 0 });
    }
  });

  // Same-tab connect (a phone, an installed app, a blocked window): there is no opener to talk
  // to, so the wallet asks its own router for the connection on behalf of the site named by the
  // validated return URL, shows the same approve card, and sends the tab back with the answer.
  const urlRequest = requestFlow.active && requestFlow.params.nonce && requestFlow.params.returnUrl
    ? readUrlRequest(window.location.hash) : null;
  let urlRequestOpen = false;
  const deliverUrl = (ok, value) => {
    if (!urlRequestOpen) return;
    urlRequestOpen = false;
    requestFlow.finishUrl(makeUrlResponse({
      nonce: requestFlow.params.nonce, id: urlRequest.id, ok,
      result: ok ? value : undefined, error: ok ? undefined : value,
    }));
  };
  if (urlRequest) {
    try { history.replaceState(history.state, '', window.location.pathname + window.location.search); } catch { /* the fragment stays */ }
    urlRequestOpen = true;
    requestFlow.noteActivity();
    requestFlow.holdOpen();
    router.handleRequest(urlRequest.type, urlRequest.payload, requestFlow.params.siteOrigin, { via: 'link' })
      .then((result) => deliverUrl(true, result), (error) => deliverUrl(false, error));
  }
  const splashClose = document.getElementById('request-splash-close');
  if (splashClose) {
    splashClose.addEventListener('click', () => {
      if (urlRequestOpen) {
        const e = new Error('Request cancelled.');
        e.cancelled = true;
        router.cancelAll(e);
        deliverUrl(false, e);
        return;
      }
      router.cancelAll('Request cancelled.');
      requestFlow.cancelTrip();
    });
  }

  if (requestFlow.active && requestFlow.mode === 'redirect' && !urlRequest) {
    const siteOrigin = requestFlow.params.siteOrigin;
    // Audit W-03: a same-tab connect also arrives without a MessageEvent, so it is a link too.
    router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, siteOrigin, { via: 'link' }).then((accounts) => {
      const first = Array.isArray(accounts) ? accounts[0] : null;
      requestFlow.finish({ status: first ? 'ok' : 'no', address: first });
    }, () => {
      requestFlow.finish({ status: 'no' });
    });
  }

  // Anything still waiting when this window closes gets an honest refusal rather than leaving
  // the site's promise hanging until its own timeout.
  window.addEventListener('pagehide', () => router.cancelAll());

  // ── the connected-site bar ─────────────────────────────────────────────────
  let incomingHoldTimer = null;

  function hideIncomingHold() {
    const hold = document.getElementById('site-request-hold');
    if (hold) hold.hidden = true;
    if (incomingHoldTimer) {
      clearTimeout(incomingHoldTimer);
      incomingHoldTimer = null;
    }
  }

  function showIncomingHold(origin) {
    const hold = document.getElementById('site-request-hold');
    if (!hold) return;
    if (router.pendingList().length > 0) {
      hideIncomingHold();
      return;
    }
    const host = String(origin || '').replace(/^https:\/\//, '');
    hold.hidden = false;
    hold.textContent = host
      ? `Waiting for ${host}`
      : 'Waiting for a request.';
    if (incomingHoldTimer) clearTimeout(incomingHoldTimer);
    incomingHoldTimer = setTimeout(hideIncomingHold, 45_000);
  }

  function showBar(origin) {
    if (!bar) return;
    bar.hidden = false;
    bar.textContent = '';
    const label = document.createElement('span');
    const host = String(origin || '').replace(/^https:\/\//, '');
    label.textContent = host || origin;
    bar.append(label);
    showIncomingHold(origin);
  }

  // ── the approval card ──────────────────────────────────────────────────────
  // Spendable-UTXO reads started while a send card is on screen, keyed by request id. See
  // renderSend: the point is that the network round trip happens WHILE the user reads the
  // request, not after they press Approve. Entries are dropped when the request leaves the
  // queue, so a declined or timed-out request cannot leak one. Whether a recorded read may
  // still be SPENT is decided by utxoPrefetchUsable, which lives in its own pure module so the
  // rule is graded by execution rather than by matching the source of this DOM file.
  const utxoPrefetch = new Map();

  function approvalRisk(item) {
    if (item.kind === 'connect') return {
      tone: 'permission', label: 'Account permission',
      text: 'Shares your public address. Later spends still need your approval.',
    };
    if (item.kind === 'send') {
      let amount;
      try {
        const raw = String(item.payload?.sompi ?? '');
        if (!/^[1-9]\d*$/.test(raw)) throw new Error('invalid send amount');
        amount = exactKas(raw).replace(/ \([^)]*\)$/, '');
      } catch {
        return {
          tone: 'funds', label: 'Invalid payment request',
          text: 'The amount on this request is invalid. Decline it.',
        };
      }
      return {
        tone: 'funds', label: 'Funds will move',
        text: `${amount} leaves this wallet after you approve.`,
      };
    }
    if (item.kind === 'signMessage') return {
      tone: 'signature', label: 'No funds move',
      text: item.payload?.options
        ? 'Signs a message a covenant can check on chain. Read the message before approving.'
        : 'Proves you hold this address. Read the message before approving.',
    };
    return {
      tone: 'funds', label: 'Transaction signature',
      text: 'Read what each output does below before approving.',
    };
  }

  function focusableApprovalControls() {
    if (!card || card.hidden) return [];
    return [...card.querySelectorAll('button:not(:disabled), input:not(:disabled), summary, a[href]')]
      .filter((element) => !element.hidden && element.getClientRects().length > 0);
  }

  function setApprovalBackgroundInert(active) {
    if (!card?.parentElement) return;
    for (const sibling of card.parentElement.children) {
      if (sibling === card) continue;
      if (active) {
        if (!sibling.inert) {
          sibling.inert = true;
          sibling.dataset.approvalInert = 'true';
        }
      } else if (sibling.dataset.approvalInert === 'true') {
        sibling.inert = false;
        delete sibling.dataset.approvalInert;
      }
    }
  }

  function openApprovalDialog(sheet, decline) {
    if (card.hidden) approvalRestoreFocus = document.activeElement;
    card.hidden = false;
    activeDecline = decline;
    setApprovalBackgroundInert(true);
    document.body.classList.add('approval-open');
    renderTransactionRecovery();
    requestAnimationFrame(() => {
      if (!card.hidden && card.contains(sheet)) decline.focus({ preventScroll: true });
    });
  }

  function closeApprovalDialog() {
    if (!card || card.hidden) return;
    card.hidden = true;
    card.textContent = '';
    setApprovalBackgroundInert(false);
    document.body.classList.remove('approval-open');
    renderTransactionRecovery();
    activeDecline = null;
    if (approvalRestoreFocus?.isConnected) approvalRestoreFocus.focus({ preventScroll: true });
    approvalRestoreFocus = null;
  }

  document.addEventListener('keydown', (event) => {
    if (!card || card.hidden) return;
    if (event.key === 'Escape' && activeDecline) {
      event.preventDefault();
      activeDecline.click();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = focusableApprovalControls();
    if (controls.length === 0) {
      event.preventDefault();
      card.focus({ preventScroll: true });
      return;
    }
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  });

  function setupInProgress(state) {
    if (!state || !state.hasVault) return true;
    const screen = document.getElementById('app')?.dataset?.screen;
    return screen === 'fresh' || screen === 'reveal' || screen === 'loading';
  }

  function setSetupHoldNotice(on) {
    const note = document.getElementById('setup-request-hold');
    if (!note) return;
    const screen = document.getElementById('app')?.dataset?.screen;
    note.hidden = !on || (screen !== 'fresh' && screen !== 'reveal');
  }

  let renderPendingGen = 0;

  function renderPending() {
    if (!card) return;
    const items = router.pendingList();
    const live = new Set(items.map((i) => i.id));
    for (const id of [...utxoPrefetch.keys()]) if (!live.has(id)) utxoPrefetch.delete(id);
    for (const id of [...sendNotices.keys()]) if (!live.has(id)) sendNotices.delete(id);
    for (const id of [...replaySettlements]) if (!live.has(id)) replaySettlements.delete(id);
    if (items.length === 0) {
      holdApprovalForSetup = false;
      setSetupHoldNotice(false);
      closeApprovalDialog();
      return;
    }
    hideIncomingHold();
    // Read vault state BEFORE covering the page. Painting Decline+Connect first, then hiding
    // Connect with `.is-locked`, is the new-device deadlock: a first-time visitor only sees
    // Decline, never New wallet, and the site never gets an address to spend with.
    const gen = ++renderPendingGen;
    const queued = items[0];
    keyring.getState().then((state) => {
      if (gen !== renderPendingGen) return;
      const latest = router.pendingList();
      if (latest.length === 0 || latest[0].id !== queued.id) {
        renderPending();
        return;
      }
      if (setupInProgress(state) || (holdApprovalForSetup && !state.hasVault)) {
        holdApprovalForSetup = true;
        setSetupHoldNotice(true);
        closeApprovalDialog();
        return;
      }
      holdApprovalForSetup = false;
      setSetupHoldNotice(false);
      try {
        paintPendingItem(queued, state, latest.length);
      } catch (error) {
        paintUnreadableItem(queued, error);
      }
    }).catch(() => {
      if (gen !== renderPendingGen) return;
      holdApprovalForSetup = true;
      setSetupHoldNotice(true);
      closeApprovalDialog();
    });
  }

  // A card that threw while it was being built used to leave the request window on the
  // "Connecting / Waiting for Covex" splash for good: the error fell into the catch above, which
  // only knows about locked or brand-new wallets, and that notice is hidden on the wallet screen.
  // Show a refusal card instead. The request is named, nothing can be approved, and Decline
  // answers the site at once so its button stops spinning.
  function paintUnreadableItem(item, error) {
    card.textContent = '';
    const sheet = document.createElement('section');
    sheet.className = 'approval-sheet approval-unreadable';
    const h = document.createElement('h2');
    h.id = 'wallet-request-title';
    h.textContent = 'Request Covex Wallet cannot show';
    card.setAttribute('aria-labelledby', h.id);
    // Same top line as every other card: the Covex Wallet mark and the close button.
    const top = document.createElement('div');
    top.className = 'approval-topline';
    const brand = document.createElement('div');
    brand.className = 'approval-brand';
    const logo = document.createElement('img');
    logo.className = 'approval-logo';
    logo.src = 'icons/icon-192.png?v=logo322';
    logo.width = 22;
    logo.height = 22;
    logo.alt = '';
    const brandLabel = document.createElement('span');
    brandLabel.textContent = 'Covex Wallet';
    brand.append(logo, brandLabel);
    const closeX = document.createElement('button');
    closeX.type = 'button';
    closeX.className = 'approval-x';
    closeX.setAttribute('aria-label', 'Close and decline');
    closeX.setAttribute('title', 'Close');
    closeX.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    const topEnd = document.createElement('div');
    topEnd.className = 'approval-topline-end';
    topEnd.append(closeX);
    top.append(brand, topEnd);
    const from = document.createElement('p');
    from.className = 'approval-note';
    from.textContent = 'From ' + String(item && item.origin ? item.origin : 'an unknown site');
    const warn = document.createElement('p');
    warn.className = 'warn';
    const reason = error && error.message ? ' (' + String(error.message) + ')' : '';
    warn.textContent = 'Covex Wallet could not show this request' + reason + ', so it will not sign it. Decline and ask the site to try again.';
    const actions = document.createElement('div');
    actions.className = 'req-actions';
    const decline = document.createElement('button');
    decline.type = 'button';
    decline.textContent = 'Decline';
    decline.onclick = () => router.settleApproval(item.id, false).catch(() => {});
    closeX.onclick = () => decline.click();
    actions.append(decline);
    sheet.append(top, h, from, warn, actions);
    card.append(sheet);
    openApprovalDialog(sheet, decline);
  }

  function paintPendingItem(item, state, queueLength) {
    card.textContent = '';

    const sheet = document.createElement('section');
    sheet.className = 'approval-sheet';

    const h = document.createElement('h2');
    h.id = 'wallet-request-title';
    h.textContent = item.kind === 'connect' ? 'Connection request'
      : item.kind === 'send' ? 'Send request'
      : item.kind === 'signMessage' ? 'Message signature request'
      : 'Signing request';
    card.setAttribute('aria-labelledby', h.id);
    const top = document.createElement('div');
    top.className = 'approval-topline';
    const brand = document.createElement('div');
    brand.className = 'approval-brand';
    const logo = document.createElement('img');
    logo.className = 'approval-logo';
    logo.src = 'icons/icon-192.png?v=logo322';
    logo.width = 22;
    logo.height = 22;
    logo.alt = '';
    const brandLabel = document.createElement('span');
    brandLabel.textContent = 'Covex Wallet';
    brand.append(logo, brandLabel);
    top.append(brand);
    const topEnd = document.createElement('div');
    topEnd.className = 'approval-topline-end';
    if (queueLength > 1) {
      const queue = document.createElement('span');
      queue.className = 'approval-queue';
      queue.textContent = `${queueLength} waiting`;
      topEnd.append(queue);
    }
    const closeX = document.createElement('button');
    closeX.type = 'button';
    closeX.className = 'approval-x';
    closeX.setAttribute('aria-label', 'Close and decline');
    closeX.setAttribute('title', 'Close');
    closeX.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    topEnd.append(closeX);
    top.append(topEnd);
    // The site identity chip. Only the exact origin string is trusted: a site's own favicon or
    // name could imitate Covex, so Covex origins get the local Covex mark and every other origin
    // gets a plain letter mark plus a "Not Covex" label next to the exact origin.
    const trust = originTrust(item.origin, item.via, isAllowedSiteOrigin(item.origin, ALLOWED_SITE_ORIGINS));
    const knownSite = trust.known;
    const who = document.createElement('div');
    who.className = `approval-origin ${trust.className}`;
    const mark = document.createElement('span');
    mark.className = 'approval-site-mark';
    mark.setAttribute('aria-hidden', 'true');
    const host = String(item.origin || '').replace(/^https?:\/\//, '');
    if (knownSite) {
      const siteLogo = document.createElement('img');
      siteLogo.src = 'icons/icon-192.png?v=logo322';
      siteLogo.width = 40;
      siteLogo.height = 40;
      siteLogo.alt = '';
      mark.append(siteLogo);
    } else {
      mark.textContent = (host.replace(/^www\./, '').charAt(0) || '?').toUpperCase();
    }
    const originCopy = document.createElement('div');
    originCopy.className = 'approval-origin-copy';
    const originLabel = document.createElement('small');
    originLabel.textContent = 'From';
    const originValue = document.createElement('code');
    originValue.textContent = item.origin;
    originCopy.append(originLabel, originValue);
    if (trust.note) {
      const linkNote = document.createElement('small');
      linkNote.className = 'approval-origin-note';
      linkNote.textContent = trust.note;
      originCopy.append(linkNote);
    }
    who.append(mark, originCopy);
    // No Official tag. Only a warning badge (Opened by link, Not Covex) is shown.
    if (trust.badge) {
      const siteBadge = document.createElement('span');
      siteBadge.className = 'approval-site-badge';
      siteBadge.textContent = trust.badge;
      who.append(siteBadge);
    } else {
      who.classList.add('no-badge');
    }
    const risk = approvalRisk(item);
    const riskBox = document.createElement('div');
    riskBox.className = `approval-risk risk-${risk.tone}`;
    const riskLabel = document.createElement('strong');
    riskLabel.textContent = risk.label;
    const riskText = document.createElement('p');
    riskText.textContent = risk.text;
    riskBox.append(riskLabel, riskText);
    // A connect request states its whole permission in the list below, so the risk banner
    // would only repeat it. Every other kind keeps the banner: it names what the signature does.
    sheet.append(top, h, who);
    if (item.kind !== 'connect') sheet.append(riskBox);

    // A locked wallet can DESCRIBE a request but must not answer it. Say so, and send the user
    // to the unlock screen rather than showing an Approve button that could only fail.
    const detailBox = document.createElement('div');
    detailBox.className = 'req-detail';
    sheet.append(detailBox);

    const actions = document.createElement('div');
    actions.className = 'req-actions';
    const approve = document.createElement('button');
    approve.className = 'primary';
    approve.textContent = item.kind === 'connect' ? 'Connect' : 'Approve';
    const decline = document.createElement('button');
    decline.textContent = 'Decline';
    actions.append(decline, approve);
    sheet.append(actions);
    if (!state.locked && state.address) {
      const account = document.createElement('div');
      account.className = 'review-account';
      const network = document.createElement('strong');
      network.textContent = state.network || 'Network unavailable';
      const signer = document.createElement('code');
      signer.textContent = middleTruncate(state.address, 14, 8);
      signer.title = state.address;
      signer.setAttribute('aria-label', 'Active account ' + state.address);
      account.append(network, signer);
      detailBox.append(account);
    }
    card.append(sheet);

    decline.onclick = () => router.settleApproval(item.id, false).catch(() => {});
    closeX.onclick = () => decline.click();

    if (state.locked) {
        sheet.classList.add('is-locked');
        // A locked (or not-yet-created) wallet can DESCRIBE a request but must not answer it.
        // Say which of the two it is, because the action differs: one is a passphrase box, the
        // other is a whole setup flow. renderPending re-runs on every wallet state change (see
        // refreshRequests), so this card becomes live the moment the wallet is ready - it used
        // to render once, while the wallet was still being created, and stay dead forever.
        // `.is-locked` hides the mint primary so a locked vault only shows Decline plus Unlock.
        // A brand-new device has no vault: keep `.needs-setup` so "Set up wallet" stays visible.
        approve.disabled = true;
        const warn = document.createElement('p');
        warn.className = 'approval-note';
        warn.textContent = state.hasVault
          ? 'Unlock to review this request.'
          : 'Set up this wallet to review the request. It will stay queued while you secure and verify your recovery phrase.';
        detailBox.append(warn);
        if (item.kind === 'send') {
          const unboundRecovery = sendJournal.findRequest({
            origin: item.origin,
            toAddress: item.payload.toAddress,
            sompi: item.payload.sompi,
            ...(item.payload.note ? { note: item.payload.note } : {}),
          });
          if (unboundRecovery) {
            const receiptWarning = document.createElement('p');
            receiptWarning.className = 'warn';
            receiptWarning.textContent = 'A saved transaction record matches this request. Unlock the wallet so Covex can verify that record belongs to this wallet before it is used.';
            detailBox.append(receiptWarning);
          }
        }
        let unlockInput = null;
        if (state.hasVault) {
          const unlock = document.createElement('form');
          unlock.className = 'approval-unlock';
          const label = document.createElement('label');
          label.textContent = 'Wallet passphrase';
          const inputWrap = document.createElement('span');
          inputWrap.className = 'password-field';
          const input = document.createElement('input');
          input.type = 'password';
          input.autocomplete = 'current-password';
          input.required = true;
          input.setAttribute('aria-label', 'Wallet passphrase');
          unlockInput = input;
          const show = document.createElement('button');
          show.type = 'button';
          show.className = 'password-toggle';
          show.textContent = 'Show';
          show.onclick = () => {
            const reveal = input.type === 'password';
            input.type = reveal ? 'text' : 'password';
            show.textContent = reveal ? 'Hide' : 'Show';
            show.setAttribute('aria-pressed', String(reveal));
          };
          inputWrap.append(input, show);
          label.append(inputWrap);
          const submit = document.createElement('button');
          submit.type = 'submit';
          submit.className = 'primary';
          submit.textContent = 'Unlock and review';
          unlock.append(label, submit);
          unlock.onsubmit = async (event) => {
            event.preventDefault();
            submit.disabled = true;
            try {
              await keyring.unlock(input.value);
              input.value = '';
              await refresh();
            } catch (error) {
              submit.disabled = false;
              const failure = document.createElement('p');
              failure.className = 'warn';
              failure.textContent = error.message;
              unlock.append(failure);
            }
          };
          detailBox.append(unlock);
        } else {
          // A request can arrive before a first-time user has created or imported a wallet. The
          // approval sheet must be visible immediately, but leaving the background inert without
          // an exit into setup deadlocks that user. Keep the request in the router, dismiss only
          // the sheet, and let the normal setup surface collect and verify the recovery phrase.
          // refresh() calls renderPending again after setup, so this exact request returns ready
          // for review without asking the site to reconnect or weakening the origin boundary.
          sheet.classList.add('needs-setup');
          approve.disabled = false;
          approve.textContent = 'Set up wallet';
          approve.onclick = () => {
            holdApprovalForSetup = true;
            closeApprovalDialog();
            requestAnimationFrame(() => {
              document.getElementById('create-pass')?.focus({ preventScroll: true });
            });
          };
        }
        if (accounts && typeof accounts.buildChooser === 'function' && !detailBox.querySelector('.acct-chooser')) {
          try { detailBox.append(accounts.buildChooser({ item, state })); } catch { /* the card still works without it */ }
        }
        openApprovalDialog(sheet, decline);
        if (!state.hasVault) {
          requestAnimationFrame(() => approve.focus({ preventScroll: true }));
        } else if (unlockInput) {
          // The only useful next step on a locked request is typing the passphrase.
          requestAnimationFrame(() => unlockInput.focus({ preventScroll: true }));
        }
        return;
      }
      if (item.kind === 'send') {
        // Receipts survive wallet replacement because they contain public recovery data. Bind a
        // retry to the sender of the CURRENT unlocked vault before returning, resuming, or
        // blocking on that record. A receipt from wallet A can never answer wallet B's request.
        const previous = sendJournal.findRequestForSender({
          origin: item.origin,
          toAddress: item.payload.toAddress,
          sompi: item.payload.sompi,
          ...(item.payload.note ? { note: item.payload.note } : {}),
        }, state.address);
        if (previous) {
          approve.disabled = true;
          appendSendOperation(detailBox, previous);
          if (previous.state === 'accepted') offerAcceptedReceipt(item, previous, detailBox, approve);
          else if (previous.state === 'unknown') {
            approve.textContent = 'Payment result unknown';
            rejectUnknownSend(item, previous);
          } else {
            approve.textContent = 'Check Transaction recovery';
            approve.disabled = true;
          }
          if (accounts && typeof accounts.buildChooser === 'function' && !detailBox.querySelector('.acct-chooser')) {
            try { detailBox.append(accounts.buildChooser({ item, state })); } catch { /* the card still works without it */ }
          }
          openApprovalDialog(sheet, decline);
          return;
        }
      }
      if (item.kind === 'connect') {
        if (!isAllowedSiteOrigin(item.origin, ALLOWED_SITE_ORIGINS)) {
          const outside = document.createElement('p');
          outside.className = 'warn';
          outside.textContent = 'This page is not Covex. Read the exact origin above.';
          detailBox.append(outside);
        }
        appendConnectPermissions(detailBox, state.address);
        approve.onclick = () => run(approve, () => router.settleApproval(item.id, true));
        if (accounts && typeof accounts.buildChooser === 'function' && !detailBox.querySelector('.acct-chooser')) {
          try { detailBox.append(accounts.buildChooser({ item, state })); } catch { /* the card still works without it */ }
        }
        openApprovalDialog(sheet, decline);
        return;
      }
      if (item.kind === 'send') {
        renderSend(item, detailBox, approve, state);
        if (accounts && typeof accounts.buildChooser === 'function' && !detailBox.querySelector('.acct-chooser')) {
          try { detailBox.append(accounts.buildChooser({ item, state })); } catch { /* the card still works without it */ }
        }
        openApprovalDialog(sheet, decline);
        return;
      }
      if (item.kind === 'signMessage') {
        renderSignMessage(item, detailBox, approve, state);
        if (accounts && typeof accounts.buildChooser === 'function' && !detailBox.querySelector('.acct-chooser')) {
          try { detailBox.append(accounts.buildChooser({ item, state })); } catch { /* the card still works without it */ }
        }
        openApprovalDialog(sheet, decline);
        return;
      }
      renderSign(item, detailBox, approve, state);
      if (accounts && typeof accounts.buildChooser === 'function' && !detailBox.querySelector('.acct-chooser')) {
        try { detailBox.append(accounts.buildChooser({ item, state })); } catch { /* the card still works without it */ }
      }
      openApprovalDialog(sheet, decline);
  }

  /** Shared button-state wrapper so a failing approval re-enables the button and shows why. */
  async function run(button, fn) {
    button.disabled = true;
    try {
      await fn();
    } catch (e) {
      if (e?.previewRefreshed) return;
      button.disabled = !!e?.outcomeUnknown || !!e?.reviewExpired;
      if (e?.reviewExpired) button.textContent = 'Review expired';
      const err = document.createElement('p');
      err.className = 'warn';
      err.textContent = String(e && e.message ? e.message : e);
      if (!button.isConnected) return;
      err.setAttribute('role', 'alert');
      const detail = button.closest('.approval-sheet')?.querySelector('.req-detail');
      if (detail) {
        detail.querySelector('[data-action-error]')?.remove();
        err.dataset.actionError = 'true';
        detail.append(err);
        err.scrollIntoView({ block: 'nearest' });
      } else button.parentElement.before(err);
      if (e?.outcomeUnknown && e?.txid) appendTransactionLink(err, e.txid, ' Open this transaction.');
    }
  }

  function row(dl, k, v) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }

  function hostedSendIntent(item, state) {
    return {
      origin: item.origin,
      fromAddress: state.address,
      toAddress: item.payload.toAddress,
      sompi: item.payload.sompi,
      ...(item.payload.note ? { note: item.payload.note } : {}),
    };
  }

  function appendSendOperation(box, operation) {
    const note = document.createElement('p');
    note.className = operation.state === 'unknown' ? 'warn' : 'review-seal';
    note.textContent = operation.state === 'unknown'
      ? 'This payment may have been accepted. Check its status in Transaction recovery before a new review.'
      : operation.state === 'accepted'
        ? 'A matching payment was already accepted. Choose whether to return its saved receipt or clear it and review a new payment.'
        : 'An earlier review stopped. Close this request and check Transaction recovery in your wallet.';
    const txid = document.createElement('code');
    txid.className = 'operation-txid';
    txid.textContent = operation.txid;
    box.append(note, txid);
    appendTransactionLink(box, operation.txid);
  }

  async function assertCurrentWalletOwns(operation) {
    const state = await keyring.getState();
    const recorded = operation.operationType === 'covenant' ? operation.intent.toAddress : operation.intent.fromAddress;
    if (!recorded || !walletAddresses(state).has(recorded)) {
      const error = new Error('This saved transaction belongs to a different or locked wallet. Unlock the matching wallet before using its receipt.');
      error.senderMismatch = true;
      throw error;
    }
    return state;
  }

  function offerAcceptedReceipt(item, operation, box, approve) {
    approve.disabled = false;
    approve.textContent = 'Use saved receipt';
    approve.onclick = () => run(approve, async () => {
      // Re-check at the click boundary. Another wallet tab can replace the vault after this card
      // renders but before the user acts, and a storage event is not a synchronization primitive.
      await assertCurrentWalletOwns(operation);
      await router.assertApprovalCurrent(item.id);
      router.beginSendApproval(item.id);
      const txid = await sendJournal.resume(operation);
      await router.settleApproval(item.id, true, txid);
      refresh();
    });
    const rebuild = document.createElement('button');
    rebuild.type = 'button';
    rebuild.className = 'ghost receipt-choice';
    rebuild.textContent = 'Clear receipt and review new payment';
    rebuild.onclick = async () => {
      if (!rebuild.isConnected || rebuild.disabled || approve.disabled) return;
      rebuild.disabled = true;
      approve.disabled = true;
      try {
        // Clearing the duplicate-payment guard is an account action too.
        // Recheck the live vault and the requesting site's authorization.
        await assertCurrentWalletOwns(operation);
        await router.assertApprovalCurrent(item.id);
        if (!rebuild.isConnected) return;
        await dismissHostedSendOperation(sendJournal, operation.id, window);
        utxoPrefetch.delete(item.id);
        renderPending();
      } catch (error) {
        rebuild.disabled = false;
        approve.disabled = false;
        box.querySelector('[data-receipt-error]')?.remove();
        const warning = document.createElement('p');
        warning.className = 'warn';
        warning.dataset.receiptError = 'true';
        warning.setAttribute('role','alert');
        warning.textContent = error.message;
        box.append(warning);
      }
    };
    box.append(rebuild);
  }

  function rejectUnknownSend(item, operation) {
    if (replaySettlements.has(item.id)) return;
    replaySettlements.add(item.id);
    void (async () => {
      await assertCurrentWalletOwns(operation);
      await router.assertApprovalCurrent(item.id);
      router.beginSendApproval(item.id);
      return sendJournal.resume(operation);
    })().catch(async (error) => {
      if (error?.outcomeUnknown && router.pendingList().some((pending) => pending.id === item.id)) {
        await router.rejectApproval(item.id, error);
        refresh();
        return;
      }
      sendNotices.set(item.id, String(error?.message || error));
      if (router.pendingList().some((pending) => pending.id === item.id)) renderPending();
    }).finally(() => replaySettlements.delete(item.id));
  }

  function appendAmountHero(box, sompi, caption) {
    const hero = document.createElement('div');
    hero.className = 'approval-amount';
    const value = document.createElement('p');
    value.textContent = humanKas(sompi);
    const note = document.createElement('span');
    note.textContent = caption;
    hero.append(value, note);
    box.append(hero);
  }

  /** The connect permission list: what the site gets (the address) and what it does not
   *  (moving funds). The address is the user's own, so one middle-shortened line plus Copy is
   *  enough here; payment destinations elsewhere stay in full. */
  function appendConnectPermissions(box, address) {
    const list = document.createElement('div');
    list.className = 'approval-perms';
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', 'Account permission');
    const eye = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
    const shield = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 4.6 3.4 8.2 8 9 4.6-.8 8-4.4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg>';
    const perm = (icon, title, tone) => {
      const item = document.createElement('div');
      item.className = `approval-perm perm-${tone}`;
      item.setAttribute('role', 'listitem');
      const glyph = document.createElement('span');
      glyph.className = 'approval-perm-icon';
      glyph.innerHTML = icon;
      const body = document.createElement('div');
      body.className = 'approval-perm-body';
      const name = document.createElement('strong');
      name.textContent = title;
      body.append(name);
      item.append(glyph, body);
      list.append(item);
      return { item, body };
    };
    const see = perm(eye, 'Sees your address', 'grant');
    if (address) {
      const line = document.createElement('div');
      line.className = 'approval-perm-address';
      const value = document.createElement('code');
      value.textContent = middleTruncate(address, 12, 8);
      value.title = address;
      value.setAttribute('aria-label', `Address this page will see: ${address}`);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'approval-copy';
      copy.textContent = 'Copy';
      copy.setAttribute('aria-label', 'Copy your address');
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(address);
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Copy failed';
        }
        setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
      };
      line.append(value, copy);
      see.body.append(line);
    } else {
      const note = document.createElement('small');
      note.textContent = 'Your public receive address';
      see.body.append(note);
    }
    const funds = perm(shield, 'Moves funds', 'deny');
    const fundsNote = document.createElement('small');
    fundsNote.textContent = 'Never. Every payment asks you first.';
    funds.body.append(fundsNote);
    const verdict = document.createElement('span');
    verdict.className = 'approval-perm-verdict';
    verdict.textContent = 'No';
    funds.item.append(verdict);
    box.append(list);
  }

  function appendAddressFact(box, label, address) {
    const fact = document.createElement('div');
    fact.className = 'approval-address';
    const name = document.createElement('small');
    name.textContent = label;
    const value = document.createElement('code');
    value.textContent = address;
    fact.append(name, value);
    box.append(fact);
  }

  function appendTotals(box, rows) {
    const dl = document.createElement('dl');
    dl.className = 'approval-totals';
    for (const [key, value] of rows) row(dl, key, value);
    box.append(dl);
  }

  function appendOutputs(box, outputs) {
    if (!outputs.length) return;
    const destinations = document.createElement('div');
    destinations.className = 'approval-destinations';
    const heading = document.createElement('strong');
    heading.textContent = 'Outputs';
    destinations.append(heading);
    for (const output of outputs) {
      const visible = document.createElement('div');
      const amount = document.createElement('span');
      amount.textContent = output.amount;
      visible.append(amount);
      if (output.address) {
        const address = document.createElement('code');
        address.textContent = output.address;
        visible.append(address);
      }
      if (output.kind) {
        const kind = document.createElement('em');
        kind.textContent = output.kind;
        visible.append(kind);
      }
      if (output.note) {
        const note = document.createElement('em');
        note.textContent = output.note;
        visible.append(note);
      }
      if (output.scriptLine) {
        const ops = document.createElement('code');
        ops.className = 'script-ops';
        ops.textContent = output.scriptLine;
        visible.append(ops);
      }
      destinations.append(visible);
    }
    box.append(destinations);
  }

  function appendSendPreview(box, preview) {
    appendAmountHero(box, preview.amountSompi, 'Amount to send');
    appendTotals(box, [
      ['Network fee', humanKas(preview.totalFeeSompi)],
      ['Total debit', humanKas(preview.totalDebitSompi)],
    ]);
    appendOutputs(box, (preview.outputs || []).map((output, index) => ({
      amount: humanKas(output.amountSompi),
      address: output.address,
      note: output.address === preview.from
        ? 'Change returned to this wallet'
        : output.address === preview.to
          ? 'Recipient'
          : `Output ${index + 1}`,
    })));

    const technical = document.createElement('details');
    technical.className = 'approval-technical';
    const summary = document.createElement('summary');
    summary.textContent = 'Technical transaction details';
    const accounting = document.createElement('dl');
    row(accounting, 'From', preview.from);
    row(accounting, 'Selected input total', exactKas(preview.totalInSompi));
    row(accounting, 'Change back', exactKas(preview.changeSompi));
    row(accounting, 'Folded dust', exactKas(preview.foldedDustSompi));
    if (preview.feeQuote) row(accounting, 'Estimated fee floor', feeBasis(preview.feeQuote, preview));
    technical.append(summary, accounting);
    preview.inputs.forEach((input, index) => {
      technical.append(reviewBlock('tx-input', `Selected input ${index + 1}`, [
        `${input.transactionId}:${input.outputIndex}`,
        exactKas(input.amountSompi),
      ]));
      technical.append(reviewBlock('tx-digest', `Input ${index + 1} signing digest`, [input.signingDigest]));
    });
    preview.outputs.forEach((output, index) => {
      technical.append(reviewBlock('tx-output', `Output ${index + 1}`, [
        exactKas(output.amountSompi),
        output.address,
        `Script ${output.scriptVersion}:${output.scriptHex}`,
      ]));
    });
    const seal = document.createElement('p');
    seal.className = 'review-seal';
    seal.textContent = 'Approve signs only this input and output set.';
    technical.append(seal, reviewBlock('tx-digest', 'Review binding', [preview.binding]));
    box.append(technical);
  }

  function renderSend(item, box, approve, state) {
    approve.disabled = true;
    approve.textContent = 'Preparing review...';
    const intent = hostedSendIntent(item, state);
    const noticeText = sendNotices.get(item.id);
    if (noticeText) {
      sendNotices.delete(item.id);
      const notice = document.createElement('p');
      notice.className = 'warn';
      notice.textContent = noticeText;
      box.append(notice);
    }

    const previous = sendJournal.find(intent);
    if (previous) {
      appendSendOperation(box, previous);
      if (previous.state === 'accepted') offerAcceptedReceipt(item, previous, box, approve);
      else if (previous.state === 'unknown') {
        approve.textContent = 'Payment result unknown';
        rejectUnknownSend(item, previous);
      } else {
        approve.textContent = 'Check Transaction recovery';
        approve.disabled = true;
      }
      return;
    }
    try {
      sendJournal.assertReady();
    } catch (error) {
      const warning = document.createElement('p');
      warning.className = 'warn';
      warning.textContent = error.message;
      box.append(warning);
      approve.textContent = 'Recovery storage unavailable';
      return;
    }

    // Build the preview while the request is visible. Approval always obtains
    // a separate observation, even if the preview was just rendered.
    let slot = utxoPrefetch.get(item.id);
    if (!utxoPrefetchUsable(slot, state.address, Date.now())) {
      slot = {
        address: state.address,
        at: Date.now(),
        promise: readSpendUtxos(state.address).then(
          (utxos) => ({ utxos }),
          (error) => ({ error }),
        ),
      };
      utxoPrefetch.set(item.id, slot);
    }
    const freshUtxos = async () => {
      if (utxoPrefetchUsable(slot, state.address, Date.now())) {
        const got = await slot.promise;
        if (got.utxos) return got.utxos;
      }
      return readSpendUtxos(state.address);
    };
    if (!slot.previewPromise) {
      slot.previewPromise = (async () => {
        const utxos = await freshUtxos();
        const params = {
          utxos,
          toAddress: item.payload.toAddress,
          amountSompi: String(item.payload.sompi),
          ...(item.payload.note ? { note: item.payload.note } : {}),
        };
        return { params, preview: keyring.buildSend(params).preview };
      })();
    }
    const preparing = document.createElement('p');
    preparing.className = 'muted';
    preparing.textContent = 'Building review...';
    box.append(preparing);

    void slot.previewPromise.then(({ preview }) => {
      if (!card.contains(box) || !router.pendingList().some((pending) => pending.id === item.id)) return;
      preparing.remove();
      appendSendPreview(box, preview);
      if (preview.note) {
        // A payment note is written on chain with this payment. Show it in full,
        // it is what the payment is for (for example the address a Covex tier is credited to).
        const noteLabel = document.createElement('p');
        noteLabel.className = 'muted';
        noteLabel.textContent = 'Note written on chain with this payment';
        const noteText = document.createElement('code');
        noteText.className = 'operation-txid send-note';
        noteText.textContent = preview.note;
        box.append(noteLabel, noteText);
      }
      approve.disabled = false;
      approve.textContent = 'Approve and send';
      approve.onclick = () => run(approve, async () => {
        await router.assertApprovalCurrent(item.id);
        slot.at = 0;
        utxoPrefetch.delete(item.id);
        const observedAt = Date.now();
        const utxos = await readSpendUtxos(state.address);
        const params = {
          utxos,
          toAddress: item.payload.toAddress,
          amountSompi: String(item.payload.sompi),
          ...(item.payload.note ? { note: item.payload.note } : {}),
        };
        const rebuiltPreview = keyring.buildSend(params).preview;
        try {
          assertSendPreviewUnchanged(preview, rebuiltPreview);
        } catch (error) {
          sendNotices.set(item.id, error.message);
          renderPending();
          error.previewRefreshed = true;
          throw error;
        }

        sendJournal.assertReady();
        const inputKey = hostedInputKey(rebuiltPreview.inputs);
        let txid;
        router.beginSendApproval(item.id);
        try {
          txid = await sendJournal.submit({
            accountAddress:state.address,
            intent,
            inputKey,
            sign: () => router.runApprovalCurrent(
              item.id,
              () => {
                assertRecentSpend(observedAt);
                return keyring.confirmSend(params);
              },
            ),
          });
        } catch (error) {
          if (error?.acceptedReceipt) {
            sendNotices.set(item.id, error.message);
            renderPending();
            error.previewRefreshed = true;
            throw error;
          }
          if (error?.outcomeUnknown && router.pendingList().some((pending) => pending.id === item.id)) {
            await router.rejectApproval(item.id, error);
            refresh();
            return;
          }
          if (router.pendingList().some((pending) => pending.id === item.id)) {
            await router.rejectApproval(item.id, error);
            refresh();
            return;
          }
          throw error;
        }
        const title = card.querySelector('#wallet-request-title');
        if (title) title.textContent = 'Payment approved';
        card.querySelector('.approval-sheet')?.classList.add('is-approved');
        approve.textContent = 'Approved';
        approve.disabled = true;
        const pause = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 800;
        if (pause) await new Promise((resolve) => window.setTimeout(resolve, pause));
        await router.settleApproval(item.id, true, txid);
        refresh();
      });
    }).catch((error) => {
      if (!card.contains(box) || !router.pendingList().some((pending) => pending.id === item.id)) return;
      slot.previewPromise = null;
      slot.at = 0;
      utxoPrefetch.delete(item.id);
      preparing.remove();
      const warning = document.createElement('p');
      warning.className = 'warn';
      warning.textContent = `Covex Wallet could not build a complete send review: ${error.message}`;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Retry preview';
      retry.onclick = renderPending;
      box.append(warning, retry);
      approve.textContent = 'Review required';
    });
  }

  /** A message signature. The MESSAGE ITSELF is the whole disclosure: it is what the signature
   *  authorizes, so it is rendered verbatim and in full rather than summarized or truncated.
   *  Covex uses these to prove ownership of a covenant before publishing its page. */
  function renderSignMessage(item, box, approve, state) {
    const pre = document.createElement('pre');
    pre.className = 'msg-body';
    pre.textContent = item.payload.message;
    box.append(pre);
    // Wallet stream G10: say how the message is hashed and signed, and show the digest.
    let words = '';
    let digestHex = '';
    try {
      words = messageWords(item.payload.options);
      digestHex = Array.from(messageDigest(item.payload.message, item.payload.options), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch (e) {
      const warn = document.createElement('p');
      warn.className = 'warn';
      warn.textContent = `Covex Wallet will not sign this message: ${e.message}`;
      box.append(warn);
      approve.disabled = true;
      // Guard fix 2026-12-16: a message the wallet will not sign is answered to the site at
      // once with the reason, instead of waiting on a card nobody can approve.
      if (typeof router.rejectApproval === 'function') {
        Promise.resolve().then(() => router.rejectApproval(item.id, new Error(e.message))).catch(() => {});
      }
      return;
    }
    const how = document.createElement('p');
    how.className = 'review-line';
    how.textContent = words;
    box.append(how);
    appendTotals(box, [['Moves funds', 'No']]);
    const tech = document.createElement('details');
    tech.className = 'approval-technical';
    const sum = document.createElement('summary');
    sum.textContent = 'Signed digest';
    tech.append(sum, reviewBlock('tx-digest', 'Digest', [digestHex]));
    box.append(tech);
    approve.onclick = () => run(approve, async () => {
      assertReviewedSigner(state, await keyring.getState());
      const signature = await router.runApprovalCurrent(
        item.id,
        () => keyring.signMessage(item.payload),
      );
      await router.settleApproval(item.id, true, signature);
    });
  }

  function exactKas(sompi) {
    const amount = BigInt(String(sompi));
    const sign = amount < 0n ? '-' : '';
    const positive = amount < 0n ? -amount : amount;
    const fraction = String(positive % 100000000n).padStart(8, '0').replace(/0+$/, '');
    return `${sign}${positive / 100000000n}${fraction ? `.${fraction}` : ''} KAS (${amount} sompi)`;
  }

  function humanKas(sompi) {
    return exactKas(sompi).replace(/ \([^)]*\)$/, '');
  }

  function addressForOutputScript(script) {
    const hex = String(script || '').toLowerCase();
    let payload;
    let version;
    if (/^20[0-9a-f]{64}ac$/.test(hex)) {
      payload = hex.slice(2, 66);
      version = ADDRESS_VERSION.PUBKEY;
    } else if (/^21[0-9a-f]{66}ac$/.test(hex)) {
      payload = hex.slice(2, 68);
      version = ADDRESS_VERSION.PUBKEY_ECDSA;
    } else if (/^aa20[0-9a-f]{64}87$/.test(hex)) {
      payload = hex.slice(4, 68);
      version = ADDRESS_VERSION.SCRIPT_HASH;
    } else return null;
    try {
      return encodeKaspaAddress(
        Uint8Array.from(payload.match(/../g), (byte) => Number.parseInt(byte, 16)),
        { version },
      );
    } catch { return null; }
  }

  function reviewBlock(className, title, lines) {
    const card = document.createElement('div');
    card.className = className;
    const heading = document.createElement('strong');
    heading.textContent = title;
    card.append(heading);
    for (const line of lines) {
      const code = document.createElement('code');
      code.textContent = line;
      card.append(code);
    }
    return card;
  }

  function reviewFact(parent, label, value, { mono = false, full = '' } = {}) {
    const fact = document.createElement('div');
    fact.className = 'review-fact';
    const name = document.createElement('small');
    name.textContent = label;
    const text = document.createElement(mono ? 'code' : 'span');
    text.textContent = value;
    if (full) text.title = full;
    fact.append(name, text);
    parent.append(fact);
    return fact;
  }

  function appendRequestReview(box, review, summary) {
    const hero = document.createElement('div');
    hero.className = `approval-amount review-headline tone-${review.headline.tone}`;
    const value = document.createElement('p');
    value.textContent = review.headline.tone === 'none' ? '0 KAS' : formatKas(review.headline.amountSompi);
    const caption = document.createElement('span');
    caption.textContent = review.headline.caption;
    hero.append(value, caption);
    box.append(hero);

    const what = document.createElement('section');
    what.className = 'review-what';
    const heading = document.createElement('strong');
    heading.className = 'review-heading';
    heading.textContent = 'What this request does';
    const line = document.createElement('p');
    line.className = 'review-line';
    line.textContent = review.summaryLine;
    what.append(heading, line);
    // Wallet stream G2/G10: what the spend does in plain words, read from the transaction.
    if (review.plainLines?.length) {
      const plain = document.createElement('div');
      plain.className = 'review-plain';
      for (const text of review.plainLines) {
        const p = document.createElement('p');
        p.className = 'review-line';
        p.textContent = text;
        plain.append(p);
      }
      what.append(plain);
    }
    for (const kind of review.signatureKinds || []) {
      reviewFact(what, `Coin ${kind.index + 1} signature`, `${kind.title}${kind.scheme === 'ecdsa' ? ' (ECDSA)' : ''}`);
      const p = document.createElement('p');
      p.className = 'review-source';
      p.textContent = kind.text;
      what.append(p);
    }
    if (review.cosign) {
      reviewFact(what, 'Signatures', `${review.cosign.signed} of ${review.cosign.needed} in`);
      if (review.cosign.waiting.length) reviewFact(what, 'Waiting on', review.cosign.waiting.join(', '));
    }
    if (review.game) reviewFact(what, 'Covenant', review.game);
    reviewFact(what, 'Transaction', review.versionLabel || `Version ${review.version}`);
    if (review.site?.entryLabel) {
      reviewFact(what, 'Entry', review.site.entryLabel, { full: review.site.entry });
    }
    if (review.covenantIds.length) {
      for (const id of review.covenantIds) {
        const created = review.outputs.some((o) => o.createsCovenant && o.covenantId === id);
        reviewFact(what, created ? 'New covenant id' : 'Covenant id', middleTruncate(id, 10, 8), { mono: true, full: id });
      }
    } else if (review.covenantAddresses.length) {
      for (const address of review.covenantAddresses) reviewFact(what, 'Covenant', middleTruncate(address, 14, 8), { mono: true, full: address });
    }
    if (review.site?.args?.length) {
      const args = document.createElement('dl');
      args.className = 'review-args';
      for (const arg of review.site.args) {
        const dt = document.createElement('dt');
        dt.textContent = arg.type ? `${arg.name} (${arg.type})` : arg.name;
        const dd = document.createElement('dd');
        dd.textContent = arg.value.length > 40 ? middleTruncate(arg.value, 18, 10) : (arg.value || 'empty');
        dd.title = arg.value;
        if (arg.note) {
          const note = document.createElement('em');
          note.textContent = arg.note;
          dd.append(' ', note);
        }
        args.append(dt, dd);
      }
      what.append(args);
    }
    if (review.story?.length) {
      const story = document.createElement('div');
      story.className = 'review-story';
      const h = document.createElement('strong');
      h.className = 'review-heading';
      h.textContent = 'How the page describes it';
      story.append(h);
      for (const text of review.story) {
        const p = document.createElement('p');
        p.className = 'review-line';
        p.textContent = text;
        story.append(p);
      }
      what.append(story);
    }
    if (review.site) {
      const said = document.createElement('p');
      said.className = 'review-source';
      said.textContent = 'The entry name and arguments are how the page describes this request. The coins and outputs below are read from the transaction itself.';
      what.append(said);
    }
    box.append(what);

    const gameValue = BigInt(review.gameValueSompi || '0');
    appendTotals(box, [
      ...(review.isCovenant && gameValue > 0n ? [['Covenant value (stays locked)', formatKas(review.gameValueSompi)]] : []),
      ...(review.covenantFee ? [[
        'Covenant fee (as the page describes it)',
        review.covenantFee.bps > 0 && gameValue > 0n
          ? `${review.covenantFee.percent}, ${formatKas(review.covenantFee.ofGameValueSompi)} of the covenant value`
          : review.covenantFee.percent,
      ]] : []),
      ['From this wallet', formatKas(review.totals.fromWalletSompi)],
      ['Back to this wallet', formatKas(review.totals.toWalletSompi)],
      ...(review.isCovenant ? [['Covenant coins spent', formatKas(review.totals.covenantInSompi)]] : []),
      ['Network fee', humanKas(summary.feeSompi)],
      ['Inputs signed', `${summary.signingInputs.length} of ${summary.inputCount}`],
    ]);

    const outs = document.createElement('div');
    outs.className = 'approval-destinations review-outputs';
    const outHeading = document.createElement('strong');
    outHeading.textContent = 'Outputs';
    outs.append(outHeading);
    for (const output of review.outputs) {
      const card = document.createElement('div');
      card.className = `review-output role-${output.role}`;
      const top = document.createElement('div');
      top.className = 'review-output-top';
      const badge = document.createElement('b');
      badge.className = 'review-role';
      badge.textContent = output.title;
      const amount = document.createElement('span');
      amount.className = 'review-output-amount';
      amount.textContent = formatKas(output.amountSompi);
      top.append(badge, amount);
      const plain = document.createElement('p');
      plain.textContent = output.plain;
      card.append(top, plain);
      if (output.address) {
        const address = document.createElement('code');
        address.textContent = middleTruncate(output.address, 16, 10);
        address.title = output.address;
        card.append(address);
      }
      if (output.covenantId) {
        const bind = document.createElement('code');
        bind.className = 'review-binding';
        bind.textContent = `Covenant ${middleTruncate(output.covenantId, 10, 6)} (authorizing input #${output.authorizingInput})`;
        bind.title = output.covenantId;
        card.append(bind);
      }
      outs.append(card);
    }
    box.append(outs);

    const coins = document.createElement('details');
    coins.className = 'approval-technical review-inputs';
    const coinsSummary = document.createElement('summary');
    coinsSummary.textContent = `Coins spent (${review.inputs.length})`;
    coins.append(coinsSummary);
    for (const input of review.inputs) {
      const inputDetails = [
        input.address || 'Script without an address',
        input.outpoint,
      ];
      if (input.computeBudget != null) {
        inputDetails.push(`Compute budget: ${input.computeBudget}`);
      }
      coins.append(reviewBlock('tx-input', `${input.title}, ${formatKas(input.amountSompi)}${input.signing ? ', signed by this wallet' : ''}`, inputDetails));
    }
    box.append(coins);

    for (const warning of review.warnings) {
      const warn = document.createElement('p');
      warn.className = 'warn';
      warn.textContent = warning;
      box.append(warn);
    }
  }

  function renderSign(item, box, approve, state) {
    let summary;
    let digests;
    try {
      ({ summary, digests } = keyring.signPsktSummary(item.payload));
    } catch (e) {
      // A request the wallet cannot fully read is refused rather than approved blind. The
      // reason is shown, and Decline is the only remaining action.
      const warn = document.createElement('p');
      warn.className = 'warn';
      warn.textContent = `Covex Wallet cannot read this transaction, so it will not sign it: ${e.message}`;
      box.append(warn);
      approve.disabled = true;
      return;
    }
    // R6-T6: say in plain words what this request does, from the same transaction the signer
    // hashes. Presentation only; a review that cannot be built falls back to the raw outputs.
    let review = null;
    try {
      let walletXonly = '';
      try { walletXonly = schnorrXonlyHexFromAddress(state?.address || ''); } catch { walletXonly = ''; }
      review = reviewSignRequest({
        txJsonString: item.payload.txJsonString,
        options: item.payload.options,
        walletAddresses: [state?.address].filter(Boolean),
        walletXonly,
      });
    } catch { review = null; }
    if (review) {
      appendRequestReview(box, review, summary);
    } else {
      appendAmountHero(box, summary.totalOutSompi, 'Total in the outputs');
      appendTotals(box, [
        ['Network fee', humanKas(summary.feeSompi)],
        ['Total in', humanKas(summary.totalInSompi)],
        ['Inputs signed', `${summary.signingInputs.length} of ${summary.inputCount}`],
      ]);
    }
    const signOutputs = summary.outputs.map((output, index) => {
      const described = describeLockingScript(output.scriptHex);
      const destination = described.kind === 'script'
        ? null
        : addressForOutputScript(output.scriptHex);
      return {
        amount: humanKas(output.valueSompi),
        address: destination || '',
        kind: described.title,
        note: `Output ${index + 1}`,
        scriptLine: described.displayLine,
        destination,
        described,
        output,
        index,
      };
    });
    if (!review) appendOutputs(box, signOutputs);

    const technical = document.createElement('details');
    technical.className = 'approval-technical';
    const technicalSummary = document.createElement('summary');
    technicalSummary.textContent = 'Scripts and signing digests';
    const accounting = document.createElement('dl');
    row(accounting, 'Transaction version', String(summary.version));
    if (summary.lockTime && summary.lockTime !== '0') {
      row(accounting, 'Lock time', summary.lockTime);
    }
    row(accounting, 'Transaction inputs', String(summary.inputCount));
    row(accounting, 'Signing input(s)', summary.signingInputs.join(', '));
    const budgeted = Array.isArray(summary.inputs)
      ? summary.inputs.filter((inp) => inp.computeBudget != null)
      : [];
    if (budgeted.length) {
      row(accounting, 'Compute budget', budgeted.map((inp) => `in ${inp.index}: ${inp.computeBudget}`).join(', '));
    }
    row(accounting, 'Transaction outputs', String(summary.outputCount));
    row(accounting, 'Total in', exactKas(summary.totalInSompi));
    row(accounting, 'Total out', exactKas(summary.totalOutSompi));
    row(accounting, 'Network fee', exactKas(summary.feeSompi));
    if (summary.feeQuote) row(accounting, 'Estimated fee floor', feeBasis(summary.feeQuote));
    technical.append(technicalSummary, accounting);
    signOutputs.forEach((out) => {
      const outLines = [
        exactKas(out.output.valueSompi),
        out.destination || out.described.title,
        out.described.displayLine || 'No opcodes read',
        `Script: ${out.output.scriptHex}`,
      ];
      if (out.output.covenant) {
        outLines.push(`Covenant: ${out.output.covenant.covenantId} (authorizing input ${out.output.covenant.authorizingInput})`);
      }
      technical.append(reviewBlock('tx-output', `Output ${out.index + 1}: ${out.described.title}`, outLines));
    });
    digests.forEach((digest) => {
      technical.append(reviewBlock('tx-digest', `Input ${digest.index} signature digest`, [digest.sighashHex]));
    });
    box.append(technical);

    if (BigInt(summary.feeSompi) < 0n) {
      const warn = document.createElement('p');
      warn.className = 'warn';
      warn.textContent = 'Outputs exceed inputs. Covex Wallet will not sign this transaction.';
      box.append(warn);
      approve.disabled = true;
      return;
    }
    // Audit W-04: a review that could not be built never gets the full seal sentence. Approve
    // stays off, the same as a transaction the wallet cannot read.
    const seal = sealLine(review);
    const note = document.createElement('p');
    note.className = seal.approve ? 'review-seal' : 'warn';
    note.textContent = seal.text;
    box.append(note);
    if (!seal.approve) {
      approve.disabled = true;
      return;
    }
    const reviewPayload = JSON.stringify(item.payload);
    let acknowledgement = null;
    if (needsScriptReview(review)) {
      const label = document.createElement('label');
      label.className = 'review-ack';
      acknowledgement = document.createElement('input');
      acknowledgement.type = 'checkbox';
      label.append(acknowledgement, 'I checked the destination and understand this output may lock funds under rules the wallet cannot verify.');
      box.append(label);
      approve.disabled = true;
      acknowledgement.onchange = () => { approve.disabled = !acknowledgement.checked; };
    }
    approve.textContent = 'Sign transaction';
    approve.onclick = () => run(approve, async () => {
      if (acknowledgement && !acknowledgement.checked) throw new Error('Review the custom output before signing.');
      if (acknowledgement) acknowledgement.disabled = true;
      assertReviewedSigner(state, await keyring.getState());
      if (JSON.stringify(item.payload) !== reviewPayload) {
        const error = new Error('The request changed. Decline and review a new request.');
        error.reviewExpired = true;
        throw error;
      }
      const { signedJson } = await router.runApprovalCurrent(
        item.id,
        () => keyring.signPskt(item.payload, digests),
      );
      await router.settleApproval(item.id, true, signedJson);
    });
  }

  // ── outbound events ────────────────────────────────────────────────────────
  // The site keeps a live provider, so a lock or an account change here must reach it; without
  // this a site would keep showing an address for a wallet that has since locked.
  let eventPollRunning = false;
  setInterval(async () => {
    if (eventPollRunning) return;
    eventPollRunning = true;
    try { await emitAccountChangesForPeers({ peers, keyring, isGone }); }
    catch { /* A suspended tab may lose the channel. The next interval rechecks the account. */ }
    finally { eventPollRunning = false; }
  }, 3000);

  return {
    // The standalone Send and Covenant Recovery screens share this exact instance. A second
    // journal could race the hosted surface and sign around an UNKNOWN record.
    transactionJournal: sendJournal,
    setReceiptAccount,
    // Standalone wallet money actions call this again on the final click. A parent cannot
    // bypass the hosted request guard by clickjacking the wallet's own Send/Redeem forms.
    assertTopLevelApproval: () => assertTopLevelWalletApproval(window),
    /** Is a site actually talking to this wallet right now? (Not "was this window opened by
     *  one" - a reconnect from a fresh tab is just as real.) */
    isHosted: () => {
      for (const p of peers) if (isGone(p.win)) peers.delete(p);
      return peers.size > 0;
    },
    /** Re-render the pending request card. The wallet half calls this after ANY state change
     *  (create, unlock, lock), because whether a request can be answered depends on wallet
     *  state that changes independently of the request queue. */
    refreshRequests: renderPending,
    pendingList: () => router.pendingList(),
    cancelPendingForWalletChange: () => router.cancelAll(
      'The wallet changed while this request was waiting. Connect again and request the action again.',
    ),
  };
}

/** Emit account state per browser-stamped peer origin. Connections are origin-scoped, so one
 *  allowed origin's account must never be copied into another allowed origin's event stream. */
export async function emitAccountChangesForPeers({ peers, keyring, isGone }) {
  for (const peer of [...peers]) {
    if (isGone(peer.win)) {
      peers.delete(peer);
      continue;
    }
    let accounts;
    try { accounts = await keyring.accountsFor(peer.origin); } catch { continue; }
    const key = accounts.join(',');
    if (peer.lastAccounts === key) continue;
    peer.lastAccounts = key;
    try {
      peer.win.postMessage(makeHostedEvent(PROVIDER_EVENTS.ACCOUNTS_CHANGED, accounts), peer.origin);
    } catch {
      peers.delete(peer);
    }
  }
}
