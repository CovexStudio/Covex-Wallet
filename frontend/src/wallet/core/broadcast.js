// broadcast.js - Covex Wallet core: submit a signed transaction to a mainnet node.
//
// lib/kaspaPublicApi.js is deliberately READ-ONLY (its contract: recovery verification
// must be independent of anything that can write). Broadcasting is the wallet's own
// surface, so it lives here, with the same mainnet-only stance and the same exact-sompi
// discipline.
//
// WHO IS ASKED, IN ORDER (owner decision, 2026-09-06). The site's own API first
// (`POST /api/broadcast`, a relay that hands the already-signed transaction to the node the
// site runs; it holds no key and signs nothing), then the public indexer's `POST /transactions`.
// The public path is kept exactly because a wallet must be able to spend when this site is
// down, and a page served by anything other than an http(s) origin (the browser extension) has
// no same-origin API at all, so it starts at the public path. Callers may pin the list with
// `opts.endpoints` or the site base with `opts.apiBase`.
//
// WHEN THE NEXT ENDPOINT IS TRIED, PRECISELY. Only when the previous one gave no verdict: the
// request never got an answer, or the site's API answered that it could not relay (404/405 on a
// host without the API, 429, 503 "node down", any other 5xx). Two answers are FINAL and stop the
// walk: a 400 (the node refused this exact transaction, in its own words: fee shortfall, bad
// signature, orphan; any node would say the same) and a 504 (the site's node took the
// transaction but never answered, so it MAY be in the mempool; submitting it elsewhere would
// spend the same coins twice or produce a misleading "already known" rejection). From the public
// path a non-2xx is a final verdict only when every earlier endpoint definitely did not
// accept the transaction. Once any earlier POST loses a trustworthy verdict, every later
// rejection remains UNKNOWN because it may merely be rejecting an already accepted replay.
//
// MAINNET ONLY (plan rule: the wallet refuses to operate on a testnet network id rather
// than guessing). There is no testnet arm to fall through to.
//
// The public REST shape is proven live on mainnet (the phase 3 owner round); the same-origin
// relay accepts that shape unchanged and answers with the same `transactionId` field.

import { pendingChain } from './pendingChain.js';
import { COLLIDED_COPY, isCollidedSpend } from './collidedSpend.js';
import { blake2b } from '@noble/hashes/blake2b';
import { blake3 } from '@noble/hashes/blake3';

export const PUBLIC_REST_BROADCAST_URL = 'https://api.kaspa.org/transactions';

// TRANSACTIONS THAT CARRY A PAYLOAD. The public indexer's
// `POST /transactions` drops the `payload` field before it reaches the node, so the node sees a
// different transaction, the signature no longer matches and it is refused ("false stack entry
// at end of script execution"; proven live 2026-12-04). Such a transaction is therefore never
// sent to the public path. It goes to the site's own keyless relay instead: `/broadcast-note`
// (the wallet host proxies that one path to the site relay, because its own /api/ is the PRO
// service) and then `/broadcast` (the site host). With no relay at all nothing is submitted.
export const NOTE_RELAY_PATH = '/broadcast-note';

/** True when the signed transaction carries a non-empty payload. */
export function carriesPayload(restTransaction) {
  const payload = restTransaction?.transaction?.payload;
  return typeof payload === 'string' && payload.trim() !== '';
}
export const SAME_ORIGIN_API_BASE = '/api';
export const DEFAULT_BROADCAST_TIMEOUT_MS = 20_000;
const MAX_BROADCAST_TIMEOUT_MS = 60_000;

/** True when the page runs on an http(s) origin, the only kind that carries the site's API. */
function pageHasSameOriginApi() {
  const loc = globalThis.location;
  return !!(loc && /^https?:$/.test(String(loc.protocol)));
}

// on the wallet host its own /api/ is the PRO service, so
// /api/broadcast answers 404 there and every plain send used to start with a failed request
// before the public path took it. The one relay that host carries is /api/broadcast-note (proxied
// to the site relay, which takes any signed transaction, with or without a note). So a page on
// the wallet host asks that relay first for every transaction; the site host keeps /api/broadcast.
export const WALLET_HOST_RE = /^wallet\./i;

/** The relay path the page's own /api carries, or null when the host is not known. */
export function sameOriginRelayPath(hostname = globalThis.location?.hostname) {
  return WALLET_HOST_RE.test(String(hostname || '')) ? NOTE_RELAY_PATH : null;
}

/**
 * The ordered endpoints one broadcast walks. Exported so the tests pin the order.
 * @param {{ endpoints?: string[], apiBase?: string|null, relayPath?: string|null, payload?: boolean }} [opts]
 */
export function broadcastEndpoints(opts = {}) {
  const withPayload = opts.payload === true;
  if (Array.isArray(opts.endpoints)) {
    const pinned = opts.endpoints.filter(Boolean);
    return withPayload ? pinned.filter((url) => url !== PUBLIC_REST_BROADCAST_URL) : pinned;
  }
  const list = [];
  const sameOrigin = opts.apiBase === undefined;
  const base = sameOrigin ? (pageHasSameOriginApi() ? SAME_ORIGIN_API_BASE : null) : opts.apiBase;
  const root = base ? String(base).replace(/\/+$/, '') : null;
  // A known relay path (pinned by the caller, or the wallet host's own) is the only relay asked.
  const relay = opts.relayPath !== undefined ? opts.relayPath : (sameOrigin ? sameOriginRelayPath() : null);
  if (withPayload) {
    if (root) list.push(...(relay ? [`${root}${relay}`] : [`${root}${NOTE_RELAY_PATH}`, `${root}/broadcast`]));
    return list;
  }
  if (root) list.push(`${root}${relay || '/broadcast'}`);
  list.push(PUBLIC_REST_BROADCAST_URL);
  return list;
}

/** A refusal that must not be retried anywhere else. */
function finalError(message) {
  const err = new Error(message);
  err.nodeVerdict = true;
  return err;
}

const TXID_KEY = new TextEncoder().encode('TransactionID');
const NATIVE_SUBNETWORK = '00'.repeat(20);
const TXID_RE = /^[0-9a-f]{64}$/;

const concatBytes = (...arrays) => {
  const out = new Uint8Array(arrays.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of arrays) {
    out.set(item, offset);
    offset += item.length;
  }
  return out;
};
const u16le = (value) => {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, Number(value), true);
  return out;
};
const u32le = (value) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, Number(value), true);
  return out;
};
const u64le = (value) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
};
const bytesToHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function boundedInteger(value, field, max) {
  let parsed;
  try { parsed = BigInt(value); } catch { throw new Error(`${field} must be an integer.`); }
  if (parsed < 0n || parsed > max) throw new Error(`${field} is outside its consensus range.`);
  return parsed;
}

function hexBytes(value, field, bytes = null) {
  const hex = String(value ?? '').trim().toLowerCase();
  if (!/^(?:[0-9a-f]{2})*$/.test(hex) || (bytes !== null && hex.length !== bytes * 2)) {
    throw new Error(`${field} must be ${bytes === null ? 'even-length' : bytes * 2 + '-character'} hex.`);
  }
  return hex ? Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16)) : new Uint8Array();
}

function varBytes(bytes) {
  return concatBytes(u64le(bytes.length), bytes);
}

const PAYLOAD_DIGEST_KEY = new TextEncoder().encode('PayloadDigest');
const TRANSACTION_REST_KEY = new TextEncoder().encode('TransactionRest');
const TRANSACTION_V1_ID_KEY = new TextEncoder().encode('TransactionV1Id');

function keyedBlake3(bytes, keyStr) {
  const key = new Uint8Array(32);
  key.set(new TextEncoder().encode(keyStr));
  return blake3(bytes, { dkLen: 32, key });
}

// Precomputed PayloadDigest of an empty payload, pinned to kaspa-hashes 2.1.0.
const ZERO_PAYLOAD_DIGEST = Uint8Array.from([
  156, 12, 162, 172, 180, 94, 146, 255, 230, 206, 180, 174, 41, 24, 139, 53,
  200, 45, 150, 118, 205, 211, 206, 6, 127, 214, 204, 195, 10, 156, 74, 56,
]);

function encodeRestPreimage(tx, version, includePayload) {
  const parts = [
    u16le(version),
    u64le(tx.inputs.length),
  ];
  tx.inputs.forEach((input, index) => {
    const outpoint = input?.previousOutpoint;
    parts.push(
      hexBytes(outpoint?.transactionId, `input ${index} transaction id`, 32),
      u32le(boundedInteger(outpoint?.index, `input ${index} outpoint index`, 0xffffffffn)),
      varBytes(new Uint8Array()),
      u64le(boundedInteger(input?.sequence ?? 0, `input ${index} sequence`, 0xffffffffffffffffn)),
    );
  });
  parts.push(u64le(tx.outputs.length));
  tx.outputs.forEach((output, index) => {
    const script = output?.scriptPublicKey;
    parts.push(
      u64le(boundedInteger(output?.amount, `output ${index} amount`, 0xffffffffffffffffn)),
      u16le(boundedInteger(script?.version ?? 0, `output ${index} script version`, 0xffffn)),
      varBytes(hexBytes(script?.scriptPublicKey, `output ${index} script`)),
    );
    if (version >= 1) {
      const covenant = output?.covenant;
      const hasCovenant = !!(covenant && covenant.covenantId);
      parts.push(Uint8Array.of(hasCovenant ? 1 : 0));
      if (hasCovenant) {
        parts.push(
          u16le(boundedInteger(covenant.authorizingInput ?? 0, `output ${index} authorizing input`, 0xffffn)),
          hexBytes(covenant.covenantId, `output ${index} covenant id`, 32),
        );
      }
    }
  });
  parts.push(
    u64le(boundedInteger(tx.lockTime ?? 0, 'lockTime', 0xffffffffffffffffn)),
    hexBytes(tx.subnetworkId ?? NATIVE_SUBNETWORK, 'subnetworkId', 20),
    u64le(boundedInteger(tx.gas ?? 0, 'gas', 0xffffffffffffffffn)),
    varBytes(includePayload ? hexBytes(tx.payload ?? '', 'payload') : new Uint8Array()),
  );
  return concatBytes(...parts);
}

/**
 * Compute the consensus transaction id before network I/O. Kaspa transaction ids exclude
 * signature scripts for non-coinbase transactions, so this id is stable even though BIP340
 * signing uses fresh auxiliary randomness. The encoder mirrors
 * kaspa-consensus-core 2.1 hashing/tx.rs: version 0 uses TransactionID on the v0 preimage,
 * and version 1 uses TransactionV1Id over PayloadDigest and TransactionRest, including
 * output covenant bindings. Vectors are pinned in tests.
 */
export function transactionIdFor(restTransaction) {
  const tx = restTransaction?.transaction;
  if (!tx || typeof tx !== 'object') throw new Error('Cannot compute a transaction id without a transaction.');
  if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) {
    throw new Error('Cannot compute a transaction id without input and output arrays.');
  }
  const version = Number(boundedInteger(tx.version ?? 0, 'version', 0xffffn));
  if (version >= 1) {
    // Version-1 ids use keyed BLAKE3 (kaspa-hashes 2.1), not the v0 TransactionID BLAKE2b.
    const restDigest = keyedBlake3(encodeRestPreimage(tx, version, false), 'TransactionRest');
    const payload = hexBytes(tx.payload ?? '', 'payload');
    const payloadDigest = payload.length === 0
      ? ZERO_PAYLOAD_DIGEST
      : keyedBlake3(payload, 'PayloadDigest');
    return bytesToHex(keyedBlake3(concatBytes(payloadDigest, restDigest), 'TransactionV1Id'));
  }
  return bytesToHex(blake2b(encodeRestPreimage(tx, version, true), { dkLen: 32, key: TXID_KEY }));
}

function unknownOutcomeError(detail, txid, cause) {
  const explorer = `https://explorer.kaspa.org/txs/${txid}`;
  const err = new Error(
    `${detail} The broadcast outcome is UNKNOWN for transaction ${txid}. `
      + `Check ${explorer} before doing anything else. Retrying may create another payment.`,
  );
  err.outcomeUnknown = true;
  err.txid = txid;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function abortError(message) {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function broadcastTimeoutMs(value) {
  if (value === undefined) return DEFAULT_BROADCAST_TIMEOUT_MS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BROADCAST_TIMEOUT_MS) {
    throw new Error(`Broadcast timeout must be an integer from 1 to ${MAX_BROADCAST_TIMEOUT_MS} milliseconds.`);
  }
  return parsed;
}

/**
 * Bound one POST and its response body read. The Promise.race is intentional: AbortController
 * asks a conforming fetch to stop, while the timer still releases the wallet journal lock if an
 * injected or broken fetch ignores its signal and never settles.
 */
async function postWithTimeout(doFetch, url, restTransaction, externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timer;
  let removeExternalAbort = () => {};
  const timeoutError = abortError(`The broadcast endpoint did not answer within ${timeoutMs} milliseconds.`);
  timeoutError.broadcastTimeout = true;

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  const externallyAborted = new Promise((_, reject) => {
    if (!externalSignal) return;
    const stop = () => {
      const supplied = externalSignal.reason;
      const reason = supplied?.name === 'AbortError'
        ? supplied
        : abortError(supplied?.message || 'The broadcast was cancelled.');
      if (supplied !== undefined && supplied !== reason) reason.cause = supplied;
      controller.abort(reason);
      reject(reason);
    };
    if (externalSignal.aborted) stop();
    else {
      externalSignal.addEventListener('abort', stop, { once: true });
      removeExternalAbort = () => externalSignal.removeEventListener('abort', stop);
    }
  });
  const request = Promise.resolve().then(async () => {
    const response = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(restTransaction),
      signal: controller.signal,
    });
    let bodyText;
    try { bodyText = await response.text(); } catch (error) {
      if (error && typeof error === 'object') error.broadcastResponseReadFailed = true;
      throw error;
    }
    return { response, bodyText };
  });

  try {
    return await Promise.race([request, timeout, externallyAborted]);
  } finally {
    clearTimeout(timer);
    removeExternalAbort();
  }
}

/**
 * Submit a signed transaction (the restTransaction from signSendTransaction).
 * Resolves to the accepted transaction id; throws with the node's own words otherwise.
 *
 * @param {object} restTransaction - { transaction: {...}, allowOrphan: false }
 * @param {{ network?: string, fetchImpl?: typeof fetch, signal?: AbortSignal, timeoutMs?: number, endpoints?: string[], apiBase?: string|null }} [opts]
 * @returns {Promise<string>} the transaction id the node accepted
 */
export async function broadcastTransaction(restTransaction, opts = {}) {
  const network = String(opts.network ?? 'mainnet').toLowerCase();
  if (network !== 'mainnet') {
    throw new Error(`This wallet is mainnet-only and will not broadcast to "${network}".`);
  }
  if (!restTransaction || typeof restTransaction !== 'object' || !restTransaction.transaction) {
    throw new Error('Nothing to broadcast: expected the signed restTransaction object.');
  }
  const localTxid = transactionIdFor(restTransaction);
  const doFetch = opts.fetchImpl ?? fetch;
  const withPayload = carriesPayload(restTransaction);
  const endpoints = broadcastEndpoints({ ...opts, payload: withPayload });
  const timeoutMs = broadcastTimeoutMs(opts.timeoutMs);
  if (endpoints.length === 0) {
    throw new Error(withPayload
      ? 'A transaction with a note needs the Covex relay, and none is reachable from here. Nothing was submitted.'
      : 'No broadcast endpoint is configured. Nothing was submitted.');
  }
  if (opts.signal?.aborted) throw opts.signal.reason || new DOMException('The broadcast was cancelled before submission.', 'AbortError');
  let lastErr = null;
  let priorAttemptMayHaveBeenAccepted = false;
  for (let i = 0; i < endpoints.length; i += 1) {
    const url = endpoints[i];
    const isPublic = url === PUBLIC_REST_BROADCAST_URL;
    const isLast = i === endpoints.length - 1;
    let res;
    let bodyText;
    try {
      ({ response: res, bodyText } = await postWithTimeout(
        doFetch,
        url,
        restTransaction,
        opts.signal,
        timeoutMs,
      ));
    } catch (e) {
      if (e && e.name === 'AbortError') {
        const detail = e.broadcastTimeout
          ? `The broadcast endpoint did not return a verdict within ${timeoutMs} milliseconds.`
          : 'The broadcast was interrupted before the node returned a verdict.';
        throw unknownOutcomeError(detail, localTxid, e);
      }
      if (e?.broadcastResponseReadFailed) {
        throw unknownOutcomeError('The node response ended before its verdict could be read.', localTxid, e);
      }
      lastErr = e;
      // A POST can reach the node and lose only its response. Retrying the exact signed tx at
      // the next endpoint is idempotent, but a later rejection cannot disprove acceptance here.
      priorAttemptMayHaveBeenAccepted = true;
      if (!isLast) console.warn(`[broadcast] ${url} unreachable (${e?.message || 'network error'}); trying the next endpoint`);
      if (isLast) {
        throw unknownOutcomeError(
          `No broadcast endpoint returned a verdict (${e?.message || 'network error'}).`,
          localTxid,
          e,
        );
      }
      continue;
    }
    if (!res.ok) {
      const words = bodyText.slice(0, 500);
      if (res.status === 504) {
        throw unknownOutcomeError(`A node took the transaction but did not answer in time. ${words}`, localTxid);
      }
      const publicClientVerdict = isPublic
        && res.status >= 400 && res.status < 500
        && res.status !== 408 && res.status !== 429;
      if (res.status === 400 || publicClientVerdict) {
        if (priorAttemptMayHaveBeenAccepted) {
          throw unknownOutcomeError(
            `A previous endpoint lost its response, and this endpoint rejected the replay (HTTP ${res.status}): ${words}`,
            localTxid,
          );
        }
        // Surface the node's own rejection verbatim: it names the real reason (fee too low,
        // orphan, bad signature) and inventing a friendlier story would hide it.
        // Someone else's transaction took the same coin first: the node refused this one whole, so
        // nothing was taken. Plain words for that, the node text kept on nodeText.
        if (isCollidedSpend(words)) {
          const lost = finalError(COLLIDED_COPY);
          lost.code = 'coin_moved';
          lost.nodeText = words;
          throw lost;
        }
        throw finalError(`The node rejected the transaction (HTTP ${res.status}): ${words}`);
      }
      // The site could not relay (no API here, rate limited, node down): no verdict, walk on.
      lastErr = new Error(`${url} could not relay the transaction (HTTP ${res.status}): ${words}`);
      // A relay can submit successfully and then fail while producing its own response.
      // 5xx, request-timeout, and rate-limit answers therefore do not prove rejection.
      // Replaying this exact signed body is safe, but no later rejection can turn the
      // first attempt into a definite failure.
      if (res.status >= 500 || res.status === 408 || res.status === 429) {
        priorAttemptMayHaveBeenAccepted = true;
      }
      if (!isLast) console.warn(`[broadcast] ${url} could not relay (HTTP ${res.status}); trying the next endpoint`);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw unknownOutcomeError('The node answered but not with JSON.', localTxid);
    }
    const txid = parsed?.transactionId ?? parsed?.tx_id;
    if (typeof txid !== 'string' || !TXID_RE.test(txid.toLowerCase())) {
      throw unknownOutcomeError('The node accepted but returned no readable transaction id.', localTxid);
    }
    if (txid.toLowerCase() !== localTxid) {
      throw unknownOutcomeError(
        `The node returned transaction id ${txid.toLowerCase()}, which does not match the signed transaction.`,
        localTxid,
      );
    }
    // Bookkeeping must never turn an accepted payment into a retry.
    try { pendingChain.accepted(localTxid, restTransaction.transaction); } catch { /* use chain reads */ }
    return localTxid;
  }
  if (withPayload && !priorAttemptMayHaveBeenAccepted) {
    // Every relay answered that it could not take it (404, 405, 4xx): nothing reached a node.
    throw finalError(`The Covex relay could not take this transaction with a note. Nothing was submitted.${lastErr ? ` (${lastErr.message})` : ''}`);
  }
  throw unknownOutcomeError(
    `No broadcast endpoint returned a verdict${lastErr ? ` (${lastErr.message})` : ''}.`,
    localTxid,
    lastErr,
  );
}
