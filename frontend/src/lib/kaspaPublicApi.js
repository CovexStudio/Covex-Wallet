// Chain reads for the recovery page, the covenant page and the explorer: an address's locked
// balance and the exact UTXOs a redeem would spend.
//
// WHERE THE ANSWER COMES FROM (owner decision, 2026-09-06). The browser asks THIS site's own API
// first (GET /address/... on it, answered by the node the site already runs), and only when that API
// is unreachable, or answers with a server-side failure (5xx), does it fall back to the public
// indexer. Until then every one of these reads went to a third party directly: 98 requests from
// the explorer home alone on one measured page load, each one handing that party the visitor's
// IP, the address being looked at and the page it was on. The public host stays in this file on
// purpose: the recovery page must keep working when this site is down, and that is exactly the
// case the fallback exists for. Read-only: nothing here ever broadcasts.
//
// WHEN THE FALLBACK FIRES, PRECISELY. Only on a transport failure (the request never got an
// answer) or a 5xx (the API is up but could not answer: its node is down, slow, or gave no
// balance). A 4xx is NOT a reason to ask someone else: it means the request itself was refused
// (not mainnet, not an address, too many addresses) and a second host would refuse it too, or
// worse, answer a question this site deliberately declined. Callers that must never touch the
// third party (the explorer, the covenant page: live decoration, not recovery) pass
// `{ fallback: false }` and get the same-origin answer or an error, nothing else.
//
// MAINNET ONLY (owner directive 2026-08-10): the per-testnet API and backend-fallback routing
// this module used to carry are gone with the testnet support itself.
import { safeUint, uint64 } from './exactUint.js';
import { pendingOutputs } from './redeemer/pendingOutputs.js';
import { outputScriptForAddress } from './redeemer/spendSighash.js';
import { apiUrl } from './apiBase.js';
import { pacedFetch } from './edgeReadPace.js';

const PUBLIC_API = {
  mainnet: 'https://api.kaspa.org',
  'mainnet-1': 'https://api.kaspa.org',
};

/** The networks these reads serve. Same-origin and public alike answer for mainnet only. */
export function hasPublicApi(network) {
  return !!PUBLIC_API[network];
}

/** The public indexer this module falls back to, by network (mainnet only). */
export function publicApiBaseFor(network) {
  return PUBLIC_API[network] || null;
}

// Known wRPC (Borsh) node URLs the in-browser redeemer can try BEFORE falling back to
// the kaspa-wasm public Resolver. This is the "Covex is down" broadcast path: the spend
// is assembled + signed locally and submitted directly to a node, with no Covex
// infrastructure. Mirrors the standalone cold-recovery tool's PUBLIC_NODES list verbatim
// so both paths use the same honest set.
const WRPC_NODES = Object.freeze({
  mainnet: Object.freeze(['wss://api.kaspa.org/borsh', 'wss://kas.fyi/borsh']),
  'mainnet-1': Object.freeze(['wss://api.kaspa.org/borsh', 'wss://kas.fyi/borsh']),
});

// Returns the ordered list of known wRPC node URLs to try for a network (may be empty,
// in which case the caller falls back to the kaspa-wasm Resolver).
export function wrpcNodesFor(network) {
  return WRPC_NODES[network] || [];
}

/** At most this many addresses per batch read; the API refuses more. */
export const BATCH_MAX_ADDRESSES = 50;

/** Same-origin routes, with the address percent-encoded (the colon in `kaspa:` included). */
export function sameOriginBalanceUrl(address) {
  return apiUrl(`/address/${encodeURIComponent(address)}/balance`);
}
export function sameOriginUtxosUrl(address) {
  return apiUrl(`/address/${encodeURIComponent(address)}/utxos`);
}
export function sameOriginBalancesUrl(addresses) {
  return apiUrl(`/address/balances?addresses=${encodeURIComponent(addresses.join(','))}`);
}

/** An HTTP failure, carrying the status so the fallback rule can read it. */
class HttpError extends Error {
  constructor(status, where) {
    super(`${where} returned HTTP ${status}`);
    this.status = status;
    this.where = where;
  }
}

/**
 * The one rule: fall back only when the same-origin API gave no answer (transport) or a
 * server-side failure (5xx). Exported so the tests pin it directly.
 */
export function shouldFallBack(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false; // the caller gave up; nobody else is asked
  if (typeof err.status === 'number') return err.status >= 500;
  return true; // a fetch that threw is a transport failure (DNS, refused, offline, CORS)
}

function logFallback(what, err) {
  const why = typeof err?.status === 'number' ? `HTTP ${err.status}` : (err?.message || 'network error');
  // One line, once per failed read: the fallback is a change of who sees the address, and it
  // must be visible in the console rather than silent.
  console.warn(`[kaspaPublicApi] same-origin ${what} failed (${why}); falling back to the public indexer`);
}

async function getJson(url, signal, fetchImpl, where, fresh = false) {
  const res = fetchImpl
    ? await fetchImpl(url, { signal, cache: 'no-store' })
    : await pacedFetch(url, fresh ? { signal, cache:'no-store' } : signal ? { signal } : {}, { priority: 1 });
  if (!res.ok) throw new HttpError(res.status, where);
  return res.json();
}

/**
 * Same-origin first, public second (when `opts.fallback` is not false and the failure is one
 * the rule above accepts). `read(base)` performs one attempt against a base and returns the
 * parsed answer; the same parser reads both sources because the API mirrors the public shape.
 */
async function sameOriginThenPublic(what, network, sameOriginUrl, publicUrl, parse, signal, opts) {
  const fetchImpl = opts.fetchImpl;
  let answer;
  try {
    answer = await getJson(sameOriginUrl, signal, fetchImpl, 'Covex', opts.verifyLock);
  } catch (e) {
    if (opts.fallback === false || !shouldFallBack(e)) throw e;
    const base = PUBLIC_API[network];
    if (!base) throw e;
    logFallback(what, e);
    answer = await getJson(publicUrl(base), signal, fetchImpl, 'Public node', opts.verifyLock);
  }
  // The site ANSWERED: whatever the parser makes of the answer is final. A body this code
  // refuses (a null balance) is not a transport failure and is not a reason to ask someone else.
  return parse(answer);
}

function parseBalance(j) {
  // null and '' must throw, never read as 0: Number(null) and Number('') are both
  // 0, and a 0 from here is a POSITIVE "this address is empty" finding downstream
  // (it moves a covenant into the spent bucket). No answer is not an answer.
  if (!j || j.balance === null || j.balance === undefined || j.balance === '') {
    throw new Error('Unexpected balance response.');
  }
  const bal = safeUint(j.balance);
  if (bal === null) throw new Error('Unexpected balance response.');
  return bal;
}

/**
 * Returns the address balance in SOMPI (1 KAS = 1e8 sompi), or throws on transport/HTTP error.
 * @param {string} address
 * @param {string} network
 * @param {AbortSignal} [signal]
 * @param {{ fallback?: boolean, fetchImpl?: typeof fetch }} [opts] - `fallback: false` never
 *        contacts the public indexer (the explorer and the covenant page); the default does,
 *        but only under the rule in shouldFallBack (the recovery page).
 */
export async function fetchAddressBalanceSompi(address, network, signal, opts = {}) {
  if (!address) throw new Error('No address.');
  if (!PUBLIC_API[network]) throw new Error('No public node for this network.');
  return sameOriginThenPublic(
    'balance read',
    network,
    sameOriginBalanceUrl(address),
    (base) => `${base}/addresses/${encodeURIComponent(address)}/balance`,
    parseBalance,
    signal,
    opts,
  );
}

/**
 * Balances of MANY addresses in one same-origin call per 50 (the explorer's whole page in two
 * requests instead of one per covenant). Same-origin ONLY: this is live decoration, and there is
 * no reason to hand a third party a list of every address on the page.
 *
 * Resolves to `{ [address]: sompi }` holding ONLY the addresses the node answered for. An
 * address absent from the result is unknown, never 0 (the API leaves it out rather than guess),
 * and the caller must show it as unknown. Throws when a chunk could not be read at all.
 */
export async function fetchAddressBalancesSompi(addresses, network, signal, opts = {}) {
  const requested = new Set((addresses || []).filter(Boolean));
  if (!requested.size) return {};
  if (!PUBLIC_API[network]) throw new Error('No public node for this network.');
  // The crawler can identify a transaction without finding a script address.
  // Its reference stays in discovery, but sending it to the node rejects the
  // whole batch. Omit it from the answer so its balance remains unknown.
  for (const address of requested) {
    if (/^covenant_ref:/i.test(address)) requested.delete(address);
  }
  const list = [...requested];
  if (!list.length) return {};
  const fetchImpl = opts.fetchImpl;
  const chunks = [];
  for (let i = 0; i < list.length; i += BATCH_MAX_ADDRESSES) chunks.push(list.slice(i, i + BATCH_MAX_ADDRESSES));
  const out = {};
  const answers = [];
  // One chunk at a time, through the same gate as the rest of Explore.
  // Promise.all here used to spend the edge burst before the list had loaded.
  for (const chunk of chunks) {
    const url = sameOriginBalancesUrl(chunk);
    if (fetchImpl) {
      answers.push(await getJson(url, signal, fetchImpl, 'Covex'));
    } else {
      const res = await pacedFetch(url, signal ? { signal } : {}, { priority: 1 });
      if (!res.ok) throw new HttpError(res.status, 'Covex');
      answers.push(await res.json());
    }
  }
  for (const j of answers) {
    const rows = Array.isArray(j?.balances) ? j.balances : [];
    for (const row of rows) {
      if (!row || typeof row.address !== 'string' || !requested.has(row.address)) continue;
      let sompi;
      try { sompi = parseBalance(row); } catch { continue; }
      out[row.address] = sompi;
    }
  }
  return out;
}

export const sompiToKas = (sompi) => (Number(sompi) || 0) / 1e8;

// EXACT sompi, carried as a decimal STRING. This is a money path: the recovery page turns a
// UTXO amount straight into the BigInt its spend sighash commits, and a u64 above 2^53 that
// passed through Number() has already been rounded - it would be signed for a value the coin
// does not hold and the node would reject the spend. The API sends these as strings, so the
// only place precision was lost was this coercion. null means "the node returned something
// this code will not round", which the caller must surface and refuse to spend, never guess at.
function exactSompiString(v) {
  return uint64(v)?.toString() ?? null;
}

function scriptHexFromUtxoEntry(entry) {
  const spk = entry?.scriptPublicKey;
  const raw = typeof spk === 'string'
    ? spk
    : (spk && typeof spk === 'object' ? (spk.scriptPublicKey || spk.script || '') : '');
  const hex = String(raw || '').trim().toLowerCase().replace(/^0x/, '');
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return '';
  if (hex.length > 4 && hex.startsWith('0000') && /^(?:20|21|aa)/.test(hex.slice(4))) {
    return hex.slice(4);
  }
  return hex;
}

function parseUtxos(arr) {
  if (!Array.isArray(arr)) throw new Error("Unexpected unspent output response.");
  return arr.map((u) => ({
    txid: u?.outpoint?.transactionId || '',
    index: safeUint(u?.outpoint?.index),
    amountSompi: exactSompiString(u?.utxoEntry?.amount),
    daaScore: safeUint(u?.utxoEntry?.blockDaaScore) || null,
    scriptHex: Number(u?.utxoEntry?.scriptPublicKey?.version ?? 0) === 0 ? scriptHexFromUtxoEntry(u?.utxoEntry) : '',
    ...(u?.utxoEntry?.isCoinbase ? {isCoinbase:true} : {}),
    ...(u?.utxoEntry?.covenantId ? {covenantId:u.utxoEntry.covenantId} : {}),
    ...(u?.reorged || u?.is_accepted === false ? {reorged:true} : {}),
  }));
}

// Recovery uses address queries to choose a specific spend input. Reject
// explicit invalidation and conflicting fields before normalization drops
// the alternate spelling or the provider's original address.
function parseLockUtxos(rows, address, network) {
  if (!Array.isArray(rows)) throw new Error('Unexpected lock output response.');
  for (const row of rows) {
    const entry = row?.utxoEntry;
    const script = entry?.scriptPublicKey;
    if (!row?.outpoint || !entry || !script ||
        !Number.isSafeInteger(row.outpoint.index) || row.outpoint.index < 0 || row.outpoint.index > 0xffffffff ||
        (row.index !== undefined && row.index !== row.outpoint.index) ||
        (row.txid !== undefined && row.txid !== row.outpoint.transactionId) ||
        (row.amountSompi !== undefined && uint64(row.amountSompi) !== uint64(entry.amount)) ||
        [row,entry].some(part => part.pending || part.reorged ||
          (part.address !== undefined && part.address !== address) ||
          (part.network !== undefined && part.network !== network &&
            !(['mainnet','mainnet-1'].includes(network) && ['mainnet','mainnet-1'].includes(part.network))) ||
          (part.is_accepted !== undefined && part.is_accepted !== true) ||
          (part.isAccepted !== undefined && part.isAccepted !== true)) ||
        (script.version !== undefined && script.version !== 0) ||
        (script.script !== undefined && script.scriptPublicKey !== undefined && script.script !== script.scriptPublicKey)) {
      throw new Error('The lock output response could not be verified.');
    }
  }
  return parseUtxos(rows);
}

/**
 * Returns the address's UTXOs (the exact coins a redeem would spend), normalized to
 * [{ txid, index, amountSompi, daaScore }] where amountSompi is an EXACT decimal string (or
 * null when it could not be read exactly). Read-only. Covenant P2SH addresses hold only a few.
 * Same fallback rule and options as fetchAddressBalanceSompi.
 */
export async function fetchAddressUtxos(address, network, signal, opts = {}) {
  if (!address) throw new Error('No address.');
  if (!PUBLIC_API[network]) throw new Error('No public node for this network.');
  const coins = await sameOriginThenPublic(
    'UTXO read',
    network,
    sameOriginUtxosUrl(address),
    (base) => `${base}/addresses/${encodeURIComponent(address)}/utxos`,
    opts.verifyLock ? rows => parseLockUtxos(rows, address, network) : parseUtxos,
    signal,
    opts,
  );
  if (!opts.includePending || network !== 'mainnet' || !address.startsWith('kaspa:')) return coins;
  return pendingOutputs.merge(outputScriptForAddress(address).scriptHex, coins);
}

function parseAddressTransactions(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.transactions)) return body.transactions;
  return [];
}

/** Recent transactions for one address. Used to follow a raffle ticket spend to the next P2SH. */
export async function fetchAddressTransactions(address, network, signal, opts = {}) {
  if (!address) throw new Error('No address.');
  const base = PUBLIC_API[network];
  if (!base) throw new Error('No public node for this network.');
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 12;
  const url = `${base}/addresses/${encodeURIComponent(address)}/full-transactions?limit=${limit}`;
  return parseAddressTransactions(await getJson(url, signal, opts.fetchImpl, 'Public node'));
}

export async function fetchTransaction(txId, network, signal, opts = {}) {
  const id = String(txId || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('No transaction id.');
  if (!PUBLIC_API[network]) throw new Error('No public node for this network.');
  const url = `${PUBLIC_API[network]}/transactions/${id}?inputs=true&outputs=true`;
  return getJson(url, signal, opts.fetchImpl, 'Public node');
}
