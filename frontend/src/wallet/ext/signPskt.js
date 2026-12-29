import { quoteWalletFee, enforceWalletFee } from '../core/feeMass.js';
import { readSpendJson } from '../../lib/spendJson.js';
// signPskt.js - sign chosen inputs of a transaction handed to the wallet by a dapp.
//
// This is the call Covex makes to redeem or deploy a covenant (lib/redeemer/walletSigner.js
// signWithKasware), and until now the wallet had no implementation: the extension popup
// declined every signPskt request, so Covex Wallet could connect and pay but could not do the
// one thing Covex exists for. This module is that implementation, and the extension and the
// hosted web wallet share it.
//
// PURE JS, NO WASM, on purpose. The digest comes from lib/redeemer/spendSighash.js
// calcTxSighashHex - the same function the SITE uses to verify what comes back, byte-pinned to
// the vendored Rust golden - and the signature is @noble/curves schnorr, exactly as
// core/sendTx.js and core/covenantSpend.js sign. The wallet's noBareWasm sweep therefore still
// holds for this file.
//
// ── THE WIRE SHAPE, MEASURED NOT GUESSED ────────────────────────────────────────────────────
// txJsonString is what the kaspa wasm SDK's Transaction.serializeToSafeJSON() emits, which is
// NOT the constructor's input shape. Dumped from the installed SDK build (version 1.0.2) rather
// than inferred from its typings, because the two differ in exactly the ways that matter:
//
// { "id", "version": 0,
// "inputs": [ { "transactionId", "index", "sequence": "0", "sigOpCount": 1,
// "signatureScript": "",
// "utxo": { "address", "amount": "100000000",
// "scriptPublicKey": "0000aa20<32 bytes>87",
//                              "blockDaaScore", "isCoinbase" } } ],
// "outputs": [ { "value": "99990000", "scriptPublicKey": "000020<32 bytes>ac" } ],
// "subnetworkId", "lockTime": "0", "gas": "0", "mass": "0", "payload": "<hex>" }
//
// Two details that a guessed parser gets wrong. The outpoint is FLATTENED onto the input
// (transactionId/index at the top level, no previousOutpoint object), and a scriptPublicKey is
// ONE string whose first two bytes are the script version - so the version and the script must
// be split apart before either is hashed.
//
// ── WHAT IS REFUSED, AND WHY REFUSING IS THE SAFE DIRECTION ─────────────────────────────────
// Every malformed or unsupported case throws instead of signing something approximate. That is
// not caution for its own sake: a signature is the wallet's whole authority, and a digest
// computed over a misread transaction is a signature over a transaction the user never saw.
// The site independently recomputes the digest and verifies the signature before broadcasting
// (walletSigner verifyWalletSignedSpend), so a wrong digest here fails there rather than
// reaching the chain - but the honest place to stop is here.

import { expectedP2shScriptHex, hexToBytes } from '../../lib/redeemer/covenantRedeemer.js';
import { assertOpcodeOperation } from '../../lib/opcodePolicy.js';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { calcTxSighashHex, calcTxSighashEcdsaHex, ALLOWED_SIGHASH_TYPES } from '../../lib/redeemer/spendSighash.js';
import { addressFromScriptHex, reviewBuiltTransaction } from '../core/txReview.js';
import { sighashWords } from '../core/sighash.js';

// SighashType::All, the default. Since the wallet stream (G10) the other five types Kaspa allows
// are computed too (calcTxSighashHex hashType, pinned to the rusty-kaspa v2.0.1 vectors); any
// number outside those six is still refused rather than signed as something it is not.
export const SIGHASH_ALL = 1;
export const NATIVE_SUBNETWORK_ID = '00'.repeat(20);

const U16_MAX = 0xffffn;
const U64_MAX = 0xffffffffffffffffn;

const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function unsignedInteger(value, field, max, fallback) {
  const candidate = value === undefined || value === null ? fallback : value;
  if (typeof candidate === 'number' && !Number.isSafeInteger(candidate)) {
    throw new Error(`${field} must be a non-negative safe integer or decimal string.`);
  }
  if (!['number', 'string', 'bigint'].includes(typeof candidate)
    || (typeof candidate === 'string' && !/^[0-9]+$/.test(candidate.trim()))) {
    throw new Error(`${field} must be a non-negative integer.`);
  }
  let parsed;
  try { parsed = BigInt(candidate); } catch { parsed = -1n; }
  if (parsed < 0n || parsed > max) {
    throw new Error(`${field} is outside its consensus range.`);
  }
  return parsed;
}

function evenHex(value, field, fallback = '') {
  const candidate = value === undefined || value === null ? fallback : value;
  if (typeof candidate !== 'string') throw new Error(`${field} must be an even-length hex string.`);
  const hex = candidate.trim().toLowerCase();
  if (!/^(?:[0-9a-f]{2})*$/.test(hex)) throw new Error(`${field} must be an even-length hex string.`);
  return hex;
}

/** Split a serialized scriptPublicKey ("<4 hex version><script hex>") into its two parts.
 *  Kaspa serializes the version as 4 big-endian hex digits ahead of the script. */
export function splitScriptPublicKey(spk, what) {
  const s = String(spk ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]*$/.test(s)) throw new Error(`${what}: scriptPublicKey is not hex`);
  if (s.length < 4) throw new Error(`${what}: scriptPublicKey is too short to carry a version`);
  if (s.length % 2 !== 0) throw new Error(`${what}: scriptPublicKey has an odd hex length`);
  const version = parseInt(s.slice(0, 4), 16);
  const script = s.slice(4);
  if (!Number.isInteger(version)) throw new Error(`${what}: scriptPublicKey version is unreadable`);
  if (script.length === 0) throw new Error(`${what}: scriptPublicKey carries no script`);
  return { version, script };
}

/**
 * Parse a serializeToSafeJSON transaction into exactly the fields calcTxSighashHex needs.
 * Exported so its refusals are gradable on their own.
 *
 * @param {string|object} txJson
 * @returns {{version:number, inputs:Array, outputs:Array, lockTime:string, gas:string,
 * payloadHex:string, subnetworkId:string, raw:object}}
 */
export function parseSafeJsonTx(txJson) {
  let obj = txJson;
  if (typeof txJson === 'string') {
    try {
      obj = JSON.parse(txJson);
    } catch (e) {
      throw new Error('The transaction to sign is not valid JSON.', { cause: e });
    }
  }
  if (!obj || typeof obj !== 'object') throw new Error('The transaction to sign is empty.');
  // Tolerate the nestings other wallets' tooling wraps a tx in; the fields are read the same.
  const tx = obj.transaction || obj.tx || obj;
  const rawInputs = tx.inputs;
  const rawOutputs = tx.outputs;
  if (!Array.isArray(rawInputs) || rawInputs.length === 0) {
    throw new Error('The transaction to sign has no inputs.');
  }
  if (!Array.isArray(rawOutputs) || rawOutputs.length === 0) {
    throw new Error('The transaction to sign has no outputs.');
  }

  const version = unsignedInteger(tx.version, 'version', U16_MAX, 0n);
  const lockTime = unsignedInteger(tx.lockTime, 'lockTime', U64_MAX, 0n);
  const gas = unsignedInteger(tx.gas, 'gas', U64_MAX, 0n);
  const payloadHex = evenHex(tx.payload, 'payload', '');
  const subnetworkId = evenHex(tx.subnetworkId, 'subnetworkId', NATIVE_SUBNETWORK_ID);
  if (subnetworkId.length !== 40) {
    throw new Error('subnetworkId must be exactly 20 bytes of hex.');
  }
  if (subnetworkId !== NATIVE_SUBNETWORK_ID) {
    throw new Error('Covex Wallet signs native-subnetwork transactions only.');
  }

  const inputs = rawInputs.map((inp, j) => {
    if (!inp || typeof inp !== 'object') throw new Error(`Input ${j} of the transaction is not an object.`);
    // Flattened (serializeToSafeJSON) or nested (constructor shape) - accept both, because the
    // second is what a caller building the JSON by hand would naturally produce.
    const outpoint = inp.previousOutpoint && typeof inp.previousOutpoint === 'object' ? inp.previousOutpoint : inp;
    const utxo = inp.utxo && typeof inp.utxo === 'object' ? inp.utxo : null;
    if (!utxo) {
      throw new Error(
        `Input ${j} of the transaction carries no utxo entry, so the amount and script it spends are unknown `
        + 'and its signature hash cannot be computed. Covex Wallet will not sign a transaction it cannot fully read.'
      );
    }
    const { version: prevSpkVersion, script } = splitScriptPublicKey(utxo.scriptPublicKey, `Input ${j}`);
    let computeBudget = null;
    if (inp.computeBudget !== undefined && inp.computeBudget !== null) {
      const parsedBudget = unsignedInteger(inp.computeBudget, `Input ${j} computeBudget`, U64_MAX, 0n);
      computeBudget = Number(parsedBudget);
      if (!Number.isSafeInteger(computeBudget)) {
        throw new Error(`Input ${j} computeBudget must be a non-negative safe integer.`);
      }
    }
    // Version 1 (KIP-20): the coin being spent may carry a covenant id. It is not part of the
    // signature hash, but the review screen uses it to tell "continues this covenant" apart from
    // "creates a new covenant". A malformed id is refused rather than shown wrong.
    let utxoCovenantId = null;
    if (utxo.covenantId !== undefined && utxo.covenantId !== null && utxo.covenantId !== '') {
      const id = String(utxo.covenantId).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(id)) {
        throw new Error(`Input ${j} utxo covenantId must be 32 bytes (64 hex chars).`);
      }
      if (Number(version) === 0) {
        throw new Error(`Input ${j} spends a covenant coin, which requires transaction version 1.`);
      }
      utxoCovenantId = id;
    }
    return {
      transactionId: String(outpoint.transactionId ?? ''),
      index: Number(outpoint.index ?? 0),
      amountSompi: String(utxo.amount ?? ''),
      sequence: String(inp.sequence ?? 0),
      sigOpCount: Number(inp.sigOpCount ?? (Number(version) >= 1 ? 0 : 1)),
      computeBudget,
      covenantId: utxoCovenantId,
      prevSpkVersion,
      prevSpkHex: script,
    };
  });

  const outputs = rawOutputs.map((o, n) => {
    if (!o || typeof o !== 'object') throw new Error(`Output ${n} of the transaction is not an object.`);
    const { version: scriptVersion, script } = splitScriptPublicKey(o.scriptPublicKey, `Output ${n}`);
    let covenant;
    if (o.covenant !== undefined && o.covenant !== null) {
      if (Number(version) === 0) {
        throw new Error(`Output ${n} carries a covenant binding, which requires transaction version 1.`);
      }
      if (typeof o.covenant !== 'object' || Array.isArray(o.covenant)) {
        throw new Error(`Output ${n} covenant binding must be an object.`);
      }
      const rawAuth = o.covenant.authorizingInput === undefined || o.covenant.authorizingInput === null
        ? 0
        : o.covenant.authorizingInput;
      const authorizingInput = Number(unsignedInteger(rawAuth, `Output ${n} covenant.authorizingInput`, U16_MAX, 0n));
      if (authorizingInput < 0 || authorizingInput >= rawInputs.length) {
        throw new Error(
          `Output ${n} covenant.authorizingInput (${authorizingInput}) is outside the ${rawInputs.length} transaction inputs.`
        );
      }
      const covenantId = String(o.covenant.covenantId ?? '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(covenantId)) {
        throw new Error(`Output ${n} covenant.covenantId must be 32 bytes (64 hex chars).`);
      }
      covenant = { authorizingInput, covenantId };
    }
    return {
      valueSompi: String(o.value ?? o.amount ?? ''),
      scriptVersion,
      scriptHex: script,
      covenant,
    };
  });

  return {
    version: Number(version),
    inputs,
    outputs,
    lockTime: lockTime.toString(),
    gas: gas.toString(),
    payloadHex,
    subnetworkId,
    raw: tx,
  };
}

/** Which inputs did the caller ask for, validated against the transaction it sent. */
export function normalizeSignInputs(options, inputCount) {
  const list = options && Array.isArray(options.signInputs) ? options.signInputs : null;
  if (!list || list.length === 0) {
    throw new Error('The signing request named no inputs to sign (options.signInputs is required).');
  }
  const seen = new Set();
  return list.map((entry) => {
    const index = Number(entry && typeof entry === 'object' ? entry.index : entry);
    if (!Number.isInteger(index) || index < 0 || index >= inputCount) {
      throw new Error(`The signing request asks for input ${entry && entry.index}, which this transaction does not have.`);
    }
    if (seen.has(index)) throw new Error(`The signing request names input ${index} twice.`);
    seen.add(index);
    const sighashType = entry && typeof entry === 'object' && entry.sighashType !== undefined
      ? Number(entry.sighashType)
      : SIGHASH_ALL;
    // Wallet stream G10: the six types consensus allows (sighash_type.rs). Anything else is
    // refused by number rather than signed as something it is not.
    if (!ALLOWED_SIGHASH_TYPES.includes(sighashType)) {
      throw new Error(`Covex Wallet signs only the six sighash types Kaspa allows; this request asked for ${entry && entry.sighashType}.`);
    }
    const scheme = entry && typeof entry === 'object' && entry.scheme !== undefined ? String(entry.scheme) : 'schnorr';
    if (scheme !== 'schnorr' && scheme !== 'ecdsa') {
      throw new Error(`Covex Wallet signs with schnorr or ecdsa; this request asked for ${scheme}.`);
    }
    // Audit W-05: a caller may mark an input as a script hash (covenant) spend. The wallet then
    // insists that the locking script it hashes is the 35 byte lock, aa 20 <hash> 87.
    const p2sh = !!(entry && typeof entry === 'object' && (entry.p2sh === true || entry.covenant === true));
    return p2sh ? { index, sighashType, scheme, p2sh } : { index, sighashType, scheme };
  });
}

/**
 * Compute the per-input digests a signing request commits to, WITHOUT signing. This is what the
 * approval UI shows the user and what a test can assert against, so the digest a human approves
 * is provably the digest that gets signed.
 *
 * @returns {{ digests: Array<{index:number, sighashHex:string}>, summary: object }}
 */
export function previewSignPskt({ txJsonString, options }) {
  const tx = parseSafeJsonTx(txJsonString);
  // Keep parsing available for historical inspection. For a live review,
  // examine executable scripts, never the bytes inside their pushed data.
  const policy = {network:'mainnet', operation:'sign'};
  for (const [index,input] of tx.inputs.entries()) {
    if (input.prevSpkVersion !== 0) throw new Error('Unsupported script version on input ' + index + '.');
    assertOpcodeOperation(input.prevSpkHex, policy);
  }
  for (const [index,output] of tx.outputs.entries()) {
    if (output.scriptVersion !== 0) throw new Error('Unsupported script version on output ' + index + '.');
    assertOpcodeOperation(output.scriptHex, policy);
  }
  // Covex deployment payloads reveal the program that an otherwise opaque
  // P2SH output commits to. Check the program and the matching first lock.
  if (tx.payloadHex.startsWith('aa20')) {
    const redeem = tx.payloadHex.slice(68);
    assertOpcodeOperation(redeem, {network:'mainnet', operation:'fund'});
    const lock = expectedP2shScriptHex(hexToBytes(redeem));
    if (lock !== tx.payloadHex.slice(0,68) + '87' || lock !== tx.outputs[0].scriptHex) {
      throw new Error('The deployment commitment does not match the program and its funding output.');
    }
  }
  const wanted = normalizeSignInputs(options, tx.inputs.length);
  for (const w of wanted) {
    if (!w.p2sh) continue;
    const inp = tx.inputs[w.index];
    if (Number(inp.prevSpkVersion) !== 0 || !/^aa20[0-9a-f]{64}87$/.test(String(inp.prevSpkHex || '').toLowerCase())) {
      throw new Error(`Input ${w.index} is marked as a covenant spend, but the locking script it names is not the 35 byte script hash lock. A signature over it could not move that coin, so Covex Wallet will not sign it.`);
    }
  }
  const digests = wanted.map(({ index, sighashType, scheme }) => {
    const params = {
      version: tx.version,
      inputs: tx.inputs,
      outputs: tx.outputs,
      lockTime: tx.lockTime,
      gas: tx.gas,
      payloadHex: tx.payloadHex,
      inputIndex: index,
      hashType: sighashType,
    };
    return {
      index,
      sighashType,
      scheme,
      sighashHex: scheme === 'ecdsa' ? calcTxSighashEcdsaHex(params) : calcTxSighashHex(params),
    };
  });
  // Keep the spending policy aligned with the review. NONE and SINGLE
  // without a same-index output both leave a plain key coin's payout open.
  // A script-hash coin has its own spending conditions.
  for (const d of digests) {
    const inp = tx.inputs[d.index];
    const plain = /^(20[0-9a-f]{64}ac|21[0-9a-f]{66}ab)$/.test(String(inp.prevSpkHex || ''));
    if (plain && sighashWords(d.sighashType, { inputIndex: d.index, outputCount: tx.outputs.length }).risky) {
      throw new Error(`Input ${d.index + 1} is a plain wallet coin. Covex Wallet will not sign it without its outputs. Use ALL or pair SINGLE with an output at position ${d.index + 1}.`);
    }
  }
  const totalOut = tx.outputs.reduce((acc, o) => acc + BigInt(o.valueSompi), 0n);
  const totalIn = tx.inputs.reduce((acc, i) => acc + BigInt(i.amountSompi), 0n);
  const feeSompi = totalIn - totalOut;
  const reviewOutputs = tx.outputs.map((o) => ({
    valueSompi: o.valueSompi,
    version: o.scriptVersion,
    scriptHex: o.scriptHex,
    address: addressFromScriptHex(o.scriptHex),
    covenant: o.covenant || null,
  }));
  const review = reviewBuiltTransaction({
    version: tx.version,
    inputs: tx.inputs.map((input) => ({
      transactionId: input.transactionId,
      index: input.index,
      amountSompi: input.amountSompi,
      prevSpkHex: input.prevSpkHex,
    })),
    outputs: reviewOutputs,
    feeSompi,
    foldedDustSompi: 0n,
    lockTime: tx.lockTime,
  }, {
    network: 'mainnet',
    amountSompi: tx.outputs[0] ? tx.outputs[0].valueSompi : 0n,
    feeSompi,
    toAddress: reviewOutputs[0]?.address,
  }, 'Sign this transaction');
  if (!review.ok) throw new Error(review.error || 'Transaction review refused signing.');
  return {
    digests,
    summary: {
      version: tx.version,
      lockTime: tx.lockTime,
      gas: tx.gas,
      subnetworkId: tx.subnetworkId,
      payloadHex: tx.payloadHex,
      payloadBytes: tx.payloadHex.length / 2,
      inputCount: tx.inputs.length,
      outputCount: tx.outputs.length,
      signingInputs: wanted.map((w) => w.index),
      inputs: tx.inputs.map((inp, index) => ({
        index,
        sigOpCount: inp.sigOpCount,
        computeBudget: inp.computeBudget,
        covenantId: inp.covenantId,
      })),
      totalInSompi: totalIn.toString(),
      totalOutSompi: totalOut.toString(),
      // Inputs minus outputs IS the fee in Kaspa. Negative would mean the transaction creates
      // money, which no honest builder emits; it is surfaced rather than hidden so the approval
      // screen can refuse to look normal.
      feeSompi: feeSompi.toString(),
      reviewLines: review.lines,
      outputs: tx.outputs.map((o) => ({
        valueSompi: o.valueSompi,
        scriptVersion: o.scriptVersion,
        scriptHex: o.scriptHex,
        covenant: o.covenant || null,
      })),
    },
  };
}

/**
 * Sign the requested inputs and return the transaction with per-input partial signatures
 * attached, in the shape walletSigner.js extractWalletSignatures reads first: an object map of
 * x-only public key hex -> 64-byte BIP340 signature hex.
 *
 * The signature is attached rather than finalized into a signatureScript on purpose. Finalizing
 * a P2SH covenant input requires the redeem script and the branch satisfier, which the dapp
 * holds and the wallet is not given; Covex asks only for the signature and builds the satisfier
 * itself. Returning a partial sig is therefore the honest artefact, and it is the primary shape
 * the site already parses.
 *
 * @param {object} args
 * @param {string} args.txJsonString
 * @param {object} args.options - { signInputs: [{ index, sighashType }] }
 * @param {Uint8Array} args.privateKey     - the account key that signs every requested input
 * @returns {{ signedJson: string, signatures: Array<{index:number, signatureHex:string}>, xonlyHex: string }}
 */
export function signPsktWithKey({ txJsonString, options, privateKey }) {
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) {
    throw new Error('signPsktWithKey needs the 32-byte account private key.');
  }
  const { digests } = previewSignPskt({ txJsonString, options });
  const xonlyHex = toHex(schnorr.getPublicKey(privateKey));

  const ecdsaPubHex = toHex(secp256k1.getPublicKey(privateKey, true));
  const signatures = digests.map(({ index, sighashHex, sighashType, scheme }) => ({
    index,
    sighashType,
    scheme,
    pubkeyHex: scheme === 'ecdsa' ? ecdsaPubHex : xonlyHex,
    signatureHex: scheme === 'ecdsa'
      ? toHex(secp256k1.sign(sighashHex, privateKey, { lowS: true }).toCompactRawBytes())
      : toHex(schnorr.sign(sighashHex, privateKey)),
  }));

  // Rebuild the wire object from the ORIGINAL json so nothing the wallet did not touch is
  // reshaped on the way back, then attach the partial signatures to the named inputs only.
  // Schnorr signatures are keyed by the x-only key, ECDSA ones by the 33 byte compressed key.
  const wire = typeof txJsonString === 'string' ? JSON.parse(txJsonString) : structuredCloneish(txJsonString);
  const tx = wire.transaction || wire.tx || wire;
  for (const { index, signatureHex, pubkeyHex } of signatures) {
    const inp = tx.inputs[index];
    inp.partialSigs = { ...(inp.partialSigs || {}), [pubkeyHex]: signatureHex };
  }
  return { signedJson: JSON.stringify(wire), signatures, xonlyHex, ecdsaPubHex };
}

// structuredClone is not in every environment this module runs in (older Safari, some test
// runners), and the input here is plain JSON by construction, so a JSON round trip is both
// sufficient and dependency-free.
function structuredCloneish(o) {
  return JSON.parse(JSON.stringify(o));
}

// A detached request may not carry the full final witness. Price the bytes
// actually disclosed, with at least one signature push for every plain key.
// A finalizer must still recompute the fee before its own broadcast.
export function reviewWalletPskt({txJsonString,options}) {
  const snapshot = readSpendJson(txJsonString);
  if ((snapshot?.transaction && snapshot?.tx) ||
      ((snapshot?.transaction || snapshot?.tx) && (snapshot.inputs || snapshot.outputs))) {
    throw new Error('Review only one transaction at a time.');
  }
  const tx = parseSafeJsonTx(snapshot);
  const requested = new Set(normalizeSignInputs(options, tx.inputs.length).map(row => row.index));
  if (tx.gas !== '0') throw new Error('Review a native transaction with zero gas.');
  const seen = new Set();
  const inputs = tx.inputs.map((i,n) => {
    const source = tx.raw.inputs[n];
    const outpoint = source.previousOutpoint ?? source;
    const index = unsignedInteger(outpoint.index,'Outpoint index',0xffffffffn);
    if (typeof outpoint.transactionId !== 'string' || (source.previousOutpoint &&
        ((source.transactionId != null && source.transactionId !== outpoint.transactionId) ||
         (source.index != null && unsignedInteger(source.index,'Outpoint index',0xffffffffn) !== index)))) {
      throw new Error('An input has a missing or conflicting outpoint. Review it again.');
    }
    if (source.utxo.value != null && String(source.utxo.value) !== String(source.utxo.amount)) {
      throw new Error('An input carries conflicting amounts. Review this transaction again.');
    }
    const key = i.transactionId.toLowerCase() + ':' + index;
    if (seen.has(key)) throw new Error('An input appears twice. Review the fee and inputs.');
    seen.add(key);
    const supplied = evenHex(source.signatureScript,'Input witness').length / 2;
    const script = /^aa20[0-9a-f]{64}87$/.test(i.prevSpkHex);
    return {
      value:source.utxo.amount, scriptLen:i.prevSpkHex.length/2, covenant:!!i.covenantId,
      sigScriptLen:script && !requested.has(n) ? supplied : Math.max(66,supplied),
      sigOps:source.sigOpCount ?? (tx.version === 1 ? 0 : 1), computeBudget:i.computeBudget,
    };
  });
  const outputs = tx.outputs.map((o,n) => {
    const raw = tx.raw.outputs[n];
    if (raw.value != null && raw.amount != null && String(raw.value) !== String(raw.amount)) {
      throw new Error('An output carries conflicting amounts. Review this transaction again.');
    }
    return {value:raw.value ?? raw.amount, scriptLen:o.scriptHex.length/2, covenant:!!o.covenant};
  });
  const feeQuote = enforceWalletFee(quoteWalletFee({
    version:tx.version, partial:true, inputs, outputs, payloadLen:tx.payloadHex.length/2,
  }));
  const preview = previewSignPskt({txJsonString,options});
  if (preview.summary.feeSompi !== feeQuote.paidFeeSompi) throw new Error('Review the fee again.');
  return {...preview,summary:{...preview.summary,feeQuote}};
}
