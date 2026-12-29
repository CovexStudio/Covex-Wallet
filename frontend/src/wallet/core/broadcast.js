// broadcast.js - Covex Wallet core: submit a signed transaction to a mainnet node.
//
// lib/kaspaPublicApi.js is deliberately READ-ONLY (its contract: recovery verification
// must be independent of anything that can write). Broadcasting is the wallet's own
// surface, so it lives here, with the same mainnet-only stance and the same exact-sompi
// discipline.
//
// Select the site relay, hosted wallet relay or public API before submission.
// An approval authorizes a single POST. No redirect, missing route, transport
// failure or status reply may start another submission.
// MAINNET ONLY (plan rule: the wallet refuses to operate on a testnet network id rather
// than guessing). There is no testnet arm to fall through to.
//
// The public REST shape is proven live on mainnet (the phase 3 owner round); the same-origin
// relay accepts that shape unchanged and answers with the same `transactionId` field.

import { readSpendJson } from '../../lib/spendJson.js';
import { pendingChain } from './pendingChain.js';
import { COLLIDED_COPY, isCollidedSpend } from './collidedSpend.js';
import { blake2b } from '@noble/hashes/blake2b';
import { blake3 } from '@noble/hashes/blake3';
import { explorerTxUrl } from './explorerTx.js';

export const PUBLIC_REST_BROADCAST_URL = 'https://api.kaspa.org/transactions';

// TRANSACTIONS THAT CARRY A PAYLOAD. The public indexer's
// `POST /transactions` drops the `payload` field before it reaches the node, so the node sees a
// different transaction, the signature no longer matches and it is refused ("false stack entry
// at end of script execution"; proven live 2026-12-04). Such a transaction is therefore never
// sent to the public path. It goes to the site's own keyless relay instead: `/broadcast-note`
// (the wallet host proxies that one path to the site relay, because its own /api/ is the PRO
// service) or `/broadcast` (the site host). With no relay at all nothing is submitted.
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
 * Available routes in preference order. Only the first can be used by this approval.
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
    if (root) list.push(`${root}${relay || '/broadcast'}`);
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
  if ((typeof value === 'number' && !Number.isSafeInteger(value)) ||
      !['bigint', 'number', 'string'].includes(typeof value) ||
      (typeof value === 'string' && !/^[0-9]+$/.test(value))) {
    throw new Error(`${field} must be an exact unsigned integer.`);
  }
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
  const explorer = explorerTxUrl(txid, 'mainnet');
  const err = new Error(
    `${detail} The broadcast outcome is UNKNOWN for transaction ${txid}. `
      + `Check the explorer at ${explorer} before doing anything else. Retrying may create another payment.`,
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
      redirect: 'error',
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
  // The checked id, payload, network POST and pending output hints must refer to the same snapshot.
  restTransaction = JSON.parse(JSON.stringify(restTransaction));
  const localTxid = transactionIdFor(restTransaction);
  const doFetch = opts.fetchImpl ?? fetch;
  const withPayload = carriesPayload(restTransaction);
  const endpoints = broadcastEndpoints({ ...opts, payload: withPayload });
  const timeoutMs = broadcastTimeoutMs(opts.timeoutMs);
  if (endpoints.length === 0) {
    throw Object.assign(new Error(withPayload
      ? 'A transaction with a note needs the Covex relay, and none is reachable from here. Nothing was submitted.'
      : 'No broadcast endpoint is configured. Nothing was submitted.'), {beforeDispatch:true});
  }
  if (opts.signal?.aborted) throw opts.signal.reason || new DOMException('The broadcast was cancelled before submission.', 'AbortError');
  return pendingChain.submit(localTxid, restTransaction.transaction, () =>
    relay(restTransaction, localTxid, opts, doFetch, endpoints[0], timeoutMs), opts.accountAddress);
}

// The two supported relays have small, explicit verdict shapes. Unknown
// fields can contradict either outcome and require an independent check.
const idFields = ['transactionId','tx_id','transaction_id','txid','txId','submitted_tx_id'];
const positiveFields = ['ok','success','accepted','submitted','is_accepted','isAccepted'];
const uncertainFields = ['unknown','outcomeUnknown','outcome_unknown','pending','duplicate','contention',
  'check_only','checkOnly','reorged','evicted','replaced','orphaned'];
const verdictFields = new Set([...idFields,...positiveFields,...uncertainFields,'status','error','reason','rejected']);

function definiteRejection(text, record) {
  if (record && (record.reason || (record.rejected !== undefined && record.rejected !== true))) return false;
  const words = text.trim();
  if (!words || /[<>{}\r\n]/.test(words)) return false;
  const withheld = /\bno transaction submitted\b/i.test(words);
  const remaining = words.replace(/\bno transaction submitted\b/ig,'');
  if (/\b(?:accepted|submitted|uncertain|duplicate|previously|mempool|unknown|pending|orphan pool|connection|transport|gateway|timeout|timed out|unavailable|already (?:known|in|exists|seen))\b/i.test(remaining)) return false;
  return withheld || /^rejected transaction:\s*\S/i.test(words) ||
    /^(?:fee too low|bad signature|invalid signature|orphan|missing (?:outpoint|input|utxo)|double[ -]?spend|already spent)\.?$/i.test(words);
}

async function relay(restTransaction, localTxid, opts, doFetch, url, timeoutMs) {
  opts.beforeDispatch?.();
  if (opts.signal?.aborted) throw Object.assign(abortError('Submission cancelled.'), {beforeDispatch:true});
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
    throw unknownOutcomeError('The endpoint lost its response after the submission began.', localTxid, e);
  }
  let parsed;
  try { parsed = readSpendJson(bodyText,64*1024); } catch {
    // A public node may reply with a plain-text rejection. A malformed
    // JSON body cannot be reinterpreted as a definite refusal.
    if (typeof bodyText !== 'string' || bodyText.length > 64*1024 || /^\s*[\[{]/.test(bodyText)) {
      throw unknownOutcomeError('The node returned an ambiguous submission record.', localTxid);
    }
  }
  if (parsed !== undefined && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).some(key => !verdictFields.has(key)))) {
    throw unknownOutcomeError('The node returned an unrecognized submission record.', localTxid);
  }
  const ids = idFields.map(key => parsed?.[key]);
  const positive = positiveFields.map(key => parsed?.[key]);
  const uncertain = uncertainFields.some(key => parsed?.[key] !== undefined && parsed[key] !== false);
  if (!res.ok || res.status !== 200) {
    // A previous acceptance can itself cause a duplicate rejection. Such a
    // reply, a proxy page or an inconsistent status cannot unlock the coins.
    const reason = typeof parsed?.error === 'string' ? parsed.error
      : parsed === undefined && (url === PUBLIC_REST_BROADCAST_URL || /^Rejected transaction:/i.test(bodyText)) ? bodyText : '';
    const refused = res.status === 400 && !res.ok && !uncertain &&
      ids.every(value => value == null) &&
      positive.every(value => value === undefined || value === false) &&
      (parsed?.status === undefined || ['failed', 'rejected'].includes(parsed.status)) &&
      definiteRejection(reason,parsed);
    if (refused) {
      const words = reason.slice(0, 500);
      if (isCollidedSpend(words)) {
        const lost = finalError(COLLIDED_COPY);
        lost.code = 'coin_moved';
        lost.nodeText = words;
        throw lost;
      }
      throw finalError(`The node rejected the transaction (HTTP ${res.status}): ${words}`);
    }
    throw unknownOutcomeError(`The endpoint returned HTTP ${res.status} without a reliable verdict.`, localTxid);
  }
  if (!parsed) throw unknownOutcomeError('The node answered but not with JSON.', localTxid);
  const txid = parsed.transactionId ?? parsed.tx_id;
  if (typeof txid !== 'string' || !TXID_RE.test(txid.toLowerCase())) {
    throw unknownOutcomeError('The node returned no readable transaction id.', localTxid);
  }
  if (txid.toLowerCase() !== localTxid) {
    throw unknownOutcomeError(
      `The node returned transaction id ${txid.toLowerCase()}, which does not match the signed transaction.`,
      localTxid,
    );
  }
  if (positive.some(value => value !== undefined && value !== true) || parsed.error || parsed.reason || parsed.rejected || uncertain ||
      (parsed.status !== undefined && !['accepted', 'success'].includes(parsed.status)) ||
      ids.some(value => value !== undefined && (typeof value !== 'string' || value.toLowerCase() !== localTxid))) {
    throw unknownOutcomeError('The node returned inconsistent submission details.', localTxid);
  }
  return localTxid;
}
