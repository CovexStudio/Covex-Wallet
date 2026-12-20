// spendSighash.js - PURE spend-sighash calculator for the redeemer's covenant-spend
// shape (multi-party plan I2: client-side co-signature validation needs the exact
// BIP340 message BEFORE broadcast, and kaspa-wasm's createInputSignature never
// exposes the digest it signs).
//
// THIS IS AN EXTRACTION, NOT AN INVENTION. The construction is the JS port of
// kaspa-consensus-core `calc_schnorr_signature_hash` that was built and PROVEN in
// __tests__/sighash_parity.test.js: proven against the vendored consensus golden
// vector for the field layout, and proven against the message the real
// @onekeyfe/kaspa-wasm createInputSignature actually signs (recovered via
// schnorr.verify) for the fixed fixture spend. Scope is deliberately narrow - the
// ONE tx shape buildUnsignedSpend produces and the backend's prepare-spend stores:
//
//   version 0, ONE input (P2SH(redeem) previous spk, version 0), ONE output,
//   native subnetwork (all-zero id), gas 0, and a payload that is EITHER empty OR
//   the backend spend marker (see the payload rule below).
//
// PAYLOAD RULE (the OFFICIAL Toccata rule, implemented here for BOTH stacks):
//     native subnetwork + EMPTY payload  -> payload_hash = ZERO_HASH
//     otherwise                          -> payload_hash = hash(write_var_bytes(payload))
// The `payloadHex` param selects which case applies; it DEFAULTS to empty. The two
// covenant-spend stacks differ ONLY in this term (see docs/SIGHASH_PARITY.md):
//   * The browser-built spend (buildUnsignedSpend -> multiparty co-sign / offline
//     recovery) uses an EMPTY payload. calcSpendSighashHex with no payloadHex commits
//     ZERO_HASH and reproduces the real wasm signer's message
//     (68e350d5...463b for the fixture; spendSighash.wasm.test.js).
//   * The backend-prepared spend (covenant_builder.rs prepare_spend_handler ->
//     games/pot verify) commits the non-empty marker b"covex-p2sh-spend".
//     calcSpendSighashHex with that payloadHex reproduces the backend Rust golden
//     (d4eeaa04...21b3 for the SAME fixture; tests/fixtures/sighash_vector.json).
// Widening to the non-empty case was re-proven both ways (both goldens are pinned in
// __tests__/spendSighash.test.js) and end-to-end on TN12 before shipping. Callers that
// verify a browser-built tx MUST leave payloadHex empty; callers that verify a backend
// spend_plan (which carries payload_hex) MUST pass that marker, or the recomputed
// sighash will not match the server's and an honest payout is falsely refused.
//
// Gates: __tests__/spendSighash.test.js pins BOTH committed fixture constants (empty +
// non-empty marker); __tests__/spendSighash.wasm.test.js re-proves the empty-payload
// path against the REAL wasm signer for the multisig m-of-n spend shape.
//
// ---------------------------------------------------------------------------
// WIDENED SCOPE (2026-08-15): calcTxSighashHex, the GENERAL form.
//
// The narrow calculator above cannot express a DEPLOY funding tx, for three structural
// reasons: its three per-tx sub-hashes are computed over exactly ONE input (a deploy has
// N), its outputs sub-hash is computed over exactly ONE output (a deploy has 1 or 2), and
// its input scriptPublicKey is hardcoded to the P2SH(redeem) wrapper (a deploy input's
// previous spk is the deployer's own P2PK `20<xonly>ac`). calcTxSighashHex takes the
// inputs and outputs as arrays and the previous spk per input, so it covers BOTH shapes.
//
// calcSpendSighashHex is now a thin wrapper over it, which is deliberate: the two
// committed goldens above keep guarding the shared core, so an extraction that drifted a
// single byte goes red on the SAME constants that were proven against the real wasm
// signer and against the vendored Rust.
//
// The construction is unchanged, and is the vendored calc_schnorr_signature_hash field
// order (backend/vendor/kaspa-consensus-core/src/hashing/sighash.rs):
//   u16 version || prevOutputsHash || sequencesHash || sigOpCountsHash
//   || outpoint(txid, u32 index) || u16 spkVersion || var_bytes(spk)
//   || u64 amount || u64 sequence || u8 sigOpCount
//   || outputsHash || u64 lockTime || subnetworkId(20) || u64 gas || payloadHash || u8 1
// where the three per-tx sub-hashes and outputsHash run over EVERY input / output in
// order, which is what pins multi-input concatenation order and txid byte order.
//
// WHY THIS IS PURE JS AND NOT WASM: @onekeyfe/kaspa-wasm exports no verifyInputSignature
// (grep the installed kaspa.js: zero hits), so the wallet money paths had no way to
// cryptographically bind a returned signature to a locally rebuilt tx and refused every
// wallet deploy. Recomputing the digest here and checking it with @noble BIP340 makes
// that bind possible without wasm, so it also survives the main-thread wasm load ceiling.

import { blake2b } from '@noble/hashes/blake2b';
import { sha256 } from '@noble/hashes/sha256';
import {
  hexToBytes,
  bytesToHex,
  expectedP2shScriptHex,
  sigOpCount,
  deployPayload,
  MAX_DEPLOY_FEE_SOMPI,
} from './covenantRedeemer';
import { decodeKaspaAddress, ADDRESS_VERSION } from '../multiparty/kaspaAddress';

// kaspa's TransactionSigningHash = blake2b-256 keyed with b"TransactionSigningHash"
// (asserted against the wasm's own hasher in sighash_parity.test.js).
const TSH_KEY = new TextEncoder().encode('TransactionSigningHash');
const tsh = (msg) => blake2b(msg, { dkLen: 32, key: TSH_KEY });

// ---- tiny encoders mirroring kaspa-consensus-core HasherExtensions (LE) ----
const u16le = (n) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, Number(n), true); return b; };
const u32le = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, Number(n) >>> 0, true); return b; };
const u64le = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const concat = (...arr) => {
  let len = 0; for (const a of arr) len += a.length;
  const out = new Uint8Array(len); let o = 0;
  for (const a of arr) { out.set(a, o); o += a.length; }
  return out;
};
// write_var_bytes: u64-LE length prefix then the raw bytes.
const varBytes = (bytes) => concat(u64le(bytes.length), bytes);

// Exact non-negative integer coercion for money/consensus fields, fail-closed
// (same discipline as covenantRedeemer's exactSompi: a u64 that crossed JSON as an
// unsafe number has already lost precision - refuse it rather than hash a rounded value).
function toBig(v, field) {
  if (typeof v === 'bigint') {
    if (v < 0n) throw new Error(`${field} must be non-negative`);
    return v;
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${field} must be a non-negative safe integer (or a decimal string / bigint)`);
    return BigInt(v);
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!/^[0-9]+$/.test(s)) throw new Error(`${field} is not a non-negative integer string`);
    return BigInt(s);
  }
  throw new Error(`${field} is required (got ${typeof v})`);
}

/**
 * Pure Kaspa address -> output scriptPublicKey. Covers the three address versions the
 * chain defines, emitting the exact standard script kaspa-wasm's payToAddressScript
 * builds (byte-checked against the wasm in spendSighash.wasm.test.js):
 *   PubKey (0)      -> OpData32 <32-byte x-only> OpCheckSig            (20..ac)
 *   PubKeyECDSA (1) -> OpData33 <33-byte compressed> OpCheckSigECDSA   (21..ab)
 *   ScriptHash (8)  -> OpBlake2b OpData32 <32-byte hash> OpEqual       (aa20..87)
 * All three are script version 0. Throws on anything else (fail-closed: a guessed
 * output script would redirect or burn the spend).
 *
 * @param {string} address - kaspa:/kaspatest: address (checksum-verified locally)
 * @returns {{ version: number, scriptHex: string }}
 */
export function outputScriptForAddress(address) {
  const { version, payload } = decodeKaspaAddress(address);
  const hex = bytesToHex(payload);
  if (version === ADDRESS_VERSION.PUBKEY) return { version: 0, scriptHex: `20${hex}ac` };
  if (version === ADDRESS_VERSION.PUBKEY_ECDSA) return { version: 0, scriptHex: `21${hex}ab` };
  if (version === ADDRESS_VERSION.SCRIPT_HASH) return { version: 0, scriptHex: `aa20${hex}87` };
  // decodeKaspaAddress already rejects unknown versions; fail-closed backstop.
  throw new Error(`Unsupported address version ${version} for an output script.`);
}

// The 32 zero bytes the OFFICIAL Toccata rule commits for a native tx with an EMPTY payload.
const ZERO_HASH = new Uint8Array(32);
// SIG_HASH_ALL.to_u8(), the trailing byte of every digest this module computes.
const SIG_HASH_ALL_BYTE = Uint8Array.from([1]);
// The six sighash types Kaspa consensus accepts (sighash_type.rs ALLOWED_SIG_HASH_TYPES_VALUES).
export const ALLOWED_SIGHASH_TYPES = Object.freeze([0x01, 0x02, 0x04, 0x81, 0x82, 0x84]);
const SIGHASH_MASK = 0x07;
const ECDSA_DOMAIN = sha256(new TextEncoder().encode('TransactionSigningHashECDSA'));
// The 20-byte native subnetwork id (all zero). Every tx Covex builds is native.
const NATIVE_SUBNETWORK_ID = new Uint8Array(20);

// Decode an even-length lowercase hex field, fail-closed. An odd-length or non-hex value is
// refused rather than silently truncated: a garbled script or payload would produce a digest
// no node ever accepts, and the refusal would then look like a wallet fault.
function hexField(value, field) {
  const h = String(value == null ? '' : value).trim().toLowerCase();
  if (h && !/^([0-9a-f]{2})+$/.test(h)) throw new Error(`${field} must be even-length hex`);
  return h ? hexToBytes(h) : new Uint8Array(0);
}

/**
 * The GENERAL SIG_HASH_ALL sighash for one input of a native-subnetwork Kaspa transaction.
 * Byte-identical to the vendored `calc_schnorr_signature_hash` for the field layout quoted in
 * the module header, and to the browser wasm for the native + empty payload case.
 *
 * Fail-closed on every malformed field: an out-of-range inputIndex, an empty inputs or outputs
 * array, a sigOpCount outside [0, 255], a malformed txid, odd-length hex, or a negative amount
 * throws rather than hashing a guessed value.
 *
 * @param {object} p
 * @param {number} [p.version=0]                 - tx version (u16)
 * @param {Array<{transactionId:string,index:number,amountSompi:bigint|number|string,
 * sequence?:bigint|number|string,sigOpCount:number,
 * prevSpkVersion?:number,prevSpkHex:string}>} p.inputs - EVERY input, in tx order
 * @param {Array<{valueSompi:bigint|number|string,scriptVersion?:number,scriptHex:string}>} p.outputs
 *        - EVERY output, in tx order
 * @param {bigint|number|string} [p.lockTime=0]
 * @param {bigint|number|string} [p.gas=0]
 * @param {string} [p.payloadHex='']             - empty commits ZERO_HASH; otherwise hash(var_bytes)
 * @param {number} p.inputIndex                  - which input's digest to return
 * @returns {string} lowercase 64-hex sighash
 */
export function calcTxSighashHex(p) {
  if (!p || typeof p !== 'object') throw new Error('calcTxSighashHex: params object required');
  if (!Array.isArray(p.inputs) || p.inputs.length === 0) {
    throw new Error('calcTxSighashHex: inputs must be a non-empty array (a tx with no inputs is not signable)');
  }
  if (!Array.isArray(p.outputs) || p.outputs.length === 0) {
    throw new Error('calcTxSighashHex: outputs must be a non-empty array');
  }
  const inputIndex = Number(p.inputIndex);
  if (!Number.isInteger(inputIndex) || inputIndex < 0 || inputIndex >= p.inputs.length) {
    throw new Error(`calcTxSighashHex: inputIndex ${p.inputIndex} is outside the ${p.inputs.length} inputs`);
  }
  const version = Number(p.version === undefined || p.version === null ? 0 : p.version);
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) {
    throw new Error('calcTxSighashHex: version must be an integer in [0, 65535]');
  }
  const lockTime = toBig(p.lockTime === undefined || p.lockTime === null ? 0 : p.lockTime, 'lockTime');
  const gas = toBig(p.gas === undefined || p.gas === null ? 0 : p.gas, 'gas');

  const ins = p.inputs.map((inp, j) => {
    if (!inp || typeof inp !== 'object') throw new Error(`calcTxSighashHex: input ${j} is not an object`);
    const txidStr = String(inp.transactionId || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txidStr)) {
      throw new Error(`calcTxSighashHex: input ${j} transactionId must be a 64-hex txid`);
    }
    const idx = Number(inp.index);
    if (!Number.isInteger(idx) || idx < 0 || idx > 0xffffffff) {
      throw new Error(`calcTxSighashHex: input ${j} index must be an integer in [0, 4294967295]`);
    }
    const ops = Number(inp.sigOpCount);
    if (!Number.isInteger(ops) || ops < 0 || ops > 255) {
      throw new Error(`calcTxSighashHex: input ${j} sigOpCount must be an integer in [0, 255]`);
    }
    const spkVersion = Number(inp.prevSpkVersion === undefined || inp.prevSpkVersion === null ? 0 : inp.prevSpkVersion);
    if (!Number.isInteger(spkVersion) || spkVersion < 0 || spkVersion > 0xffff) {
      throw new Error(`calcTxSighashHex: input ${j} prevSpkVersion must be an integer in [0, 65535]`);
    }
    const spk = hexField(inp.prevSpkHex, `calcTxSighashHex: input ${j} prevSpkHex`);
    if (spk.length === 0) throw new Error(`calcTxSighashHex: input ${j} prevSpkHex is empty`);
    return {
      txid: hexToBytes(txidStr),
      index: idx,
      amount: toBig(inp.amountSompi, `input[${j}].amountSompi`),
      sequence: toBig(inp.sequence === undefined || inp.sequence === null ? 0 : inp.sequence, `input[${j}].sequence`),
      ops,
      spkVersion,
      spk,
    };
  });

  const outs = p.outputs.map((o, n) => {
    if (!o || typeof o !== 'object') throw new Error(`calcTxSighashHex: output ${n} is not an object`);
    const scriptVersion = Number(o.scriptVersion === undefined || o.scriptVersion === null ? 0 : o.scriptVersion);
    if (!Number.isInteger(scriptVersion) || scriptVersion < 0 || scriptVersion > 0xffff) {
      throw new Error(`calcTxSighashHex: output ${n} scriptVersion must be an integer in [0, 65535]`);
    }
    const script = hexField(o.scriptHex, `calcTxSighashHex: output ${n} scriptHex`);
    if (script.length === 0) throw new Error(`calcTxSighashHex: output ${n} scriptHex is empty`);
    let covenant = null;
    if (version >= 1 && o.covenant != null) {
      const auth = Number(o.covenant.authorizingInput);
      const id = String(o.covenant.covenantId || '').trim().toLowerCase();
      if (!Number.isInteger(auth) || auth < 0 || auth > 0xffff) {
        throw new Error(`calcTxSighashHex: output ${n} authorizingInput must be an integer in [0, 65535]`);
      }
      if (!/^[0-9a-f]{64}$/.test(id)) {
        throw new Error(`calcTxSighashHex: output ${n} covenantId must be 32 bytes`);
      }
      covenant = { auth, id: hexToBytes(id) };
    }
    return { value: toBig(o.valueSompi, `output[${n}].valueSompi`), scriptVersion, script, covenant };
  });

  const payloadBytes = hexField(p.payloadHex, 'calcTxSighashHex: payloadHex');
  const payloadHash = payloadBytes.length > 0 ? tsh(varBytes(payloadBytes)) : ZERO_HASH;

  // Sighash type (wallet stream, G10). Default 1 (SIG_HASH_ALL) keeps every existing digest
  // byte-identical. The other five allowed Kaspa types follow rusty-kaspa v2.0.1
  // consensus/core/src/hashing/sighash.rs exactly: ANYONECANPAY zeroes the previous outputs and
  // sigop counts, NONE/SINGLE/ANYONECANPAY zero the sequences, NONE zeroes the outputs and
  // SINGLE hashes only the output at this input's index (zero hash when there is none).
  const hashType = p.hashType === undefined || p.hashType === null ? 1 : Number(p.hashType);
  if (!ALLOWED_SIGHASH_TYPES.includes(hashType)) {
    throw new Error(`calcTxSighashHex: sighash type ${p.hashType} is not one of Kaspa's six allowed types`);
  }
  const base = hashType & SIGHASH_MASK;
  const anyone = (hashType & 0x80) === 0x80;
  const isNone = base === 2;
  const isSingle = base === 4;
  const hashOutput = (o) => {
    const body = concat(u64le(o.value), u16le(o.scriptVersion), varBytes(o.script));
    if (version < 1) return body;
    if (!o.covenant) return concat(body, Uint8Array.of(0));
    return concat(body, Uint8Array.of(1), u16le(o.covenant.auth), o.covenant.id);
  };

  // The three per-tx sub-hashes run over EVERY input, in order, and outputsHash over EVERY
  // output, in order. That ordering is what a reordered plan cannot fake.
  const prevOutputsHash = anyone ? ZERO_HASH : tsh(concat(...ins.map((i) => concat(i.txid, u32le(i.index)))));
  const sequencesHash = (isSingle || anyone || isNone) ? ZERO_HASH : tsh(concat(...ins.map((i) => u64le(i.sequence))));
  const sigOpCountsHash = anyone ? ZERO_HASH : tsh(Uint8Array.from(ins.map((i) => i.ops)));
  let outputsHash;
  if (isNone) outputsHash = ZERO_HASH;
  else if (isSingle) outputsHash = inputIndex < outs.length ? tsh(hashOutput(outs[inputIndex])) : ZERO_HASH;
  else outputsHash = tsh(concat(...outs.map(hashOutput)));

  const me = ins[inputIndex];
  // Version 0 commits the sigop counts. Version 1 leaves them out and commits
  // each output's covenant binding instead. That is the kaspad 2.0.1 sighash.
  const head = version < 1
    ? [u16le(version), prevOutputsHash, sequencesHash, sigOpCountsHash]
    : [u16le(version), prevOutputsHash, sequencesHash];
  const spent = version < 1
    ? [u64le(me.amount), u64le(me.sequence), Uint8Array.from([me.ops])]
    : [u64le(me.amount), u64le(me.sequence)];
  return bytesToHex(tsh(concat(
    ...head,
    me.txid, u32le(me.index),
    u16le(me.spkVersion), varBytes(me.spk),
    ...spent,
    outputsHash,
    u64le(lockTime),
    NATIVE_SUBNETWORK_ID,
    u64le(gas),
    payloadHash,
    hashType === 1 ? SIG_HASH_ALL_BYTE : Uint8Array.of(hashType),
  )));
}

/**
 * The ECDSA form of the same digest (rusty-kaspa calc_ecdsa_signature_hash): SHA-256 with the
 * domain prefix sha256("TransactionSigningHashECDSA"), over the Schnorr sighash. This is what an
 * OpCheckSigECDSA input verifies against a 33 byte compressed key.
 */
export function calcTxSighashEcdsaHex(p) {
  const schnorrDigest = hexToBytes(calcTxSighashHex(p));
  return bytesToHex(sha256(concat(ECDSA_DOMAIN, schnorrDigest)));
}

/**
 * The sighash (SIG_HASH_ALL) for input 0 of the canonical covenant-spend tx shape:
 * ONE input spending a P2SH(redeem) UTXO, ONE output, version 0, native subnetwork,
 * gas 0, EMPTY payload. This is byte-identical to the message the redeemer's
 * signInput signs over buildUnsignedSpend's tx AND to the backend's stored spend tx
 * sighash - so a co-signature that verifies against it (schnorr.verify) is a
 * signature the node will accept, and one that does not is caught HERE, locally.
 *
 * @param {object} p
 * @param {string} p.transactionId      - 64-hex outpoint txid
 * @param {number} p.index              - outpoint index
 * @param {bigint|number|string} p.amountSompi - the spent UTXO's value
 * @param {string} p.redeemHex          - redeem script hex (input spk = P2SH(redeem), version 0)
 * @param {string} [p.destAddr] - destination address (decoded locally), OR:
 * @param {string} [p.outputScriptHex]  - explicit output script hex
 * @param {number} [p.outputScriptVersion] - explicit output script version (default 0)
 * @param {bigint|number|string} p.outputValueSompi - the sole output's value
 * @param {bigint|number|string} [p.lockTime=0]
 * @param {bigint|number|string} [p.sequence=0]
 * @param {number} p.sigOpCount - the committed sig-op count (multisig: total N)
 * @param {string} [p.payloadHex='']    - the tx payload as hex. DEFAULT empty -> native+empty
 *   commits payload_hash = ZERO_HASH (the browser-built spend, matched by the wasm signer). A
 *   non-empty payload (e.g. the backend marker b"covex-p2sh-spend") commits
 *   payload_hash = hash(write_var_bytes(payload)) - the official Toccata rule for native+non-empty,
 *   byte-identical to the vendored Rust payload_hash. See the module header.
 * @returns {string} lowercase 64-hex sighash
 */
export function calcSpendSighashHex(p) {
  if (!p || typeof p !== 'object') throw new Error('calcSpendSighashHex: params object required');
  const txidStr = String(p.transactionId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txidStr)) throw new Error(`calcSpendSighashHex: transactionId must be a 64-hex txid`);
  const txid = hexToBytes(txidStr);
  const index = Number(p.index);
  if (!Number.isInteger(index) || index < 0) throw new Error('calcSpendSighashHex: index must be a non-negative integer');
  if (!p.redeemHex) throw new Error('calcSpendSighashHex: redeemHex is required');
  const redeem = hexToBytes(p.redeemHex);
  if (redeem.length === 0) throw new Error('calcSpendSighashHex: redeemHex is empty');
  const ops = Number(p.sigOpCount);
  if (!Number.isInteger(ops) || ops < 1 || ops > 255) throw new Error('calcSpendSighashHex: sigOpCount must be an integer in [1, 255]');
  const amount = toBig(p.amountSompi, 'amountSompi');
  const outValue = toBig(p.outputValueSompi, 'outputValueSompi');
  const lockTime = toBig(p.lockTime === undefined ? 0 : p.lockTime, 'lockTime');
  const sequence = toBig(p.sequence === undefined ? 0 : p.sequence, 'sequence');

  let outScript;
  let outVersion;
  if (p.outputScriptHex !== undefined) {
    outScript = hexToBytes(p.outputScriptHex);
    outVersion = p.outputScriptVersion === undefined ? 0 : Number(p.outputScriptVersion);
  } else if (p.destAddr) {
    const spk = outputScriptForAddress(p.destAddr);
    outScript = hexToBytes(spk.scriptHex);
    outVersion = spk.version;
  } else {
    throw new Error('calcSpendSighashHex: provide destAddr or outputScriptHex');
  }
  if (outScript.length === 0) throw new Error('calcSpendSighashHex: output script is empty');

  // Payload: default empty. A supplied payloadHex must be well-formed hex (fail-closed: a garbled
  // marker would silently produce a sighash the node never accepts). Empty -> ZERO_HASH; non-empty
  // -> hash(write_var_bytes(payload)). This is the OFFICIAL native-subnetwork Toccata rule and is
  // byte-identical to the vendored Rust payload_hash (sighash.rs) for the non-empty case, and to the
  // browser wasm's native+empty ZERO_HASH shortcut for the empty case. See the module header.
  const payloadHex = p.payloadHex === undefined || p.payloadHex === null ? '' : String(p.payloadHex).trim();
  if (payloadHex && !/^([0-9a-fA-F]{2})+$/.test(payloadHex)) {
    throw new Error('calcSpendSighashHex: payloadHex must be even-length hex');
  }

  // Input spk = the consensus P2SH wrapper of the redeem (version 0):
  // OP_BLAKE2B push32 blake2b256(redeem) OP_EQUAL - reused from the redeemer verbatim.
  const inSpkScript = expectedP2shScriptHex(redeem);

  // The narrow shape IS the general shape with one input and one output. Delegating keeps a
  // single construction, and the two committed goldens above therefore guard it.
  return calcTxSighashHex({
    version: 0,
    inputs: [{
      transactionId: bytesToHex(txid),
      index,
      amountSompi: amount,
      sequence,
      sigOpCount: ops,
      prevSpkVersion: 0,
      prevSpkHex: inSpkScript,
    }],
    outputs: [{ valueSompi: outValue, scriptVersion: outVersion, scriptHex: bytesToHex(outScript) }],
    lockTime,
    gas: 0,
    payloadHex,
    inputIndex: 0,
  });
}

/**
 * The local sighash for a backend `spend_plan` + the destination the USER chose in
 * the UI (never the server's echo). Mirrors verifyAndSignSpend's fail-closed checks
 * on the way: the output must be exactly input - fee, and the plan's sig_op_count
 * must equal the pure-core value for the kind - a plan that lies about either is
 * REFUSED, not rehashed. Intended use: recompute the sighash the server advertised,
 * bind it to the locally verified tx, and validate every pasted co-signature
 * against it before anything reaches the server.
 *
 * @param {object} plan - the `spend_plan` from /covenant/p2sh/prepare-spend
 * @param {{ intendedDest: string, payloadHex?: string }} opts - payloadHex selects the payload term
 * (see calcSpendSighashHex). DEFAULT empty: correct for a BROWSER-built spend (multiparty co-sign /
 *   offline recovery), whose buildUnsignedSpend uses an empty payload. For a spend the BACKEND
 *   prepared and will broadcast (games/pot), pass the marker the plan carries (`plan.payload_hex`,
 *   b"covex-p2sh-spend") so the recomputed sighash matches the server's non-empty-payload sighash.
 * @returns {string} lowercase 64-hex sighash
 */
export function spendPlanSighashHex(plan, opts = {}) {
  if (!plan || typeof plan !== 'object' || !plan.input) {
    throw new Error('spendPlanSighashHex: the server did not return a verifiable spend_plan.');
  }
  const { intendedDest, payloadHex } = opts;
  if (!intendedDest) throw new Error('spendPlanSighashHex: opts.intendedDest (your destination) is required.');

  const inAmt = toBig(plan.input.amount_sompi, 'plan.input.amount_sompi');
  const fee = toBig(plan.fee_sompi, 'plan.fee_sompi');
  const outAmt = inAmt - fee;
  if (toBig(plan.output_amount_sompi, 'plan.output_amount_sompi') !== outAmt) {
    throw new Error(`spendPlanSighashHex: plan output ${plan.output_amount_sompi} != input - fee (${outAmt}). Refusing.`);
  }
  const ops = sigOpCount(plan.kind_base, { total: plan.total == null ? undefined : Number(plan.total) });
  if (Number(plan.sig_op_count) !== Number(ops)) {
    throw new Error(`spendPlanSighashHex: plan sig_op_count ${plan.sig_op_count} != local ${ops} for ${plan.kind_base}. Refusing.`);
  }
  return calcSpendSighashHex({
    transactionId: plan.input.transaction_id,
    index: Number(plan.input.index),
    amountSompi: inAmt,
    redeemHex: plan.redeem_hex,
    destAddr: intendedDest,
    outputValueSompi: outAmt,
    lockTime: plan.lock_time === undefined || plan.lock_time === null ? 0 : plan.lock_time,
    sequence: plan.sequence === undefined || plan.sequence === null ? 0 : plan.sequence,
    sigOpCount: ops,
    payloadHex: payloadHex === undefined || payloadHex === null ? '' : payloadHex,
  });
}

// The version / lockTime / gas a deploy funding tx ALWAYS has. prepare_deploy_handler builds
// `Transaction::new_non_finalized(0, inputs, outputs, 0, SubnetworkId::from_bytes([0u8; 20]), 0,
// payload)`, so these are constants of the shape, not plan-supplied values. We ASSERT them
// rather than read them: a value read from the plan and then hashed is a value the server can
// move on both sides of the comparison at once.
const DEPLOY_TX_VERSION = 0;
const DEPLOY_LOCK_TIME = 0n;
const DEPLOY_GAS = 0n;
// prepare_deploy_handler sets sequence 0 and sig_op_count 1 on EVERY funding input. The plan
// does not echo sequence at all, so it is a constant here by construction.
const DEPLOY_INPUT_SEQUENCE = 0n;
const DEPLOY_INPUT_SIG_OP_COUNT = 1;

/**
 * The per-input SIG_HASH_ALL sighashes of a DEPLOY funding tx, recomputed LOCALLY from a
 * server `deploy_plan` after proving the plan describes the deploy the user actually asked for.
 * Returns `string[]` indexed by funding input. Throws, never returns a partial result.
 *
 * WHY EVERY HASHED FIELD IS DERIVED, NOT READ. A digest recomputed from the server's own
 * numbers proves nothing: a lying plan moves both sides together and verification passes on a
 * transaction that is not the user's. So before anything is hashed:
 *   - the redeem script itself must equal `opts.intendedRedeemHex`, the lock the CALLER built on
 *     this device from the spec it sent and the key it owns. This is the root of the whole
 *     rebuild and it is REQUIRED, because everything below used to be derived from the server's
 * own `redeem_hex` and then compared back to values that same response supplied: a plan whose
 *     redeem locks to someone else's key is internally consistent at every other step, and the
 *     user's wallet would sign a funding transaction paying a covenant only that someone can open;
 *   - the covenant lock script is derived from that PROVEN redeem (P2SH(blake2b(redeem))) and
 *     output 0 must equal it, at exactly the user's stake when a stake is supplied;
 *   - the payload is derived from the SAME redeem (`aa20 || blake2b256(redeem) || redeem`) and
 *     must equal `payload_hex` byte for byte; the derived bytes are what gets hashed;
 *   - the deployer script is derived as P2PK(signerXonly) and EVERY input's previous spk and the
 *     change output (if any) must equal it, so no funding UTXO and no change belongs to anyone
 *     else. When `deployerAddress` is supplied it is decoded locally and must produce that same
 *     script, which binds the server's `signer_xonly` to the address the user connected;
 *   - version, lockTime, gas, subnetwork, per-input sequence and sig-op count are asserted
 *     against the constants of the shape;
 *   - outpoints must be unique, amounts positive, and the implied fee positive and under the
 *     same ceiling verifyDeployPlan applies.
 *
 * @param {object} plan - prepare-deploy's `deploy_plan`
 * @param {object} opts
 * @param {string} opts.signerXonly           - the deployer's 32-byte x-only key (64 hex)
 * @param {string} opts.intendedRedeemHex - REQUIRED: the covenant lock built on THIS device
 * @param {string} opts.deployerAddress - REQUIRED: the connected funding address
 * @param {bigint|number|string} opts.stakeSompi - REQUIRED: the stake the UI showed
 * @param {bigint|number|string} [opts.maxFeeSompi] - fee ceiling override (defaults to 1 KAS)
 * @returns {string[]} one lowercase 64-hex sighash per funding input, in input order
 */
export function deployPlanSighashes(plan, opts = {}) {
  const { inputs, outputs, payloadHex } = deployPlanRebuild(plan, opts);
  return inputs.map((_, i) => calcTxSighashHex({
    version: DEPLOY_TX_VERSION,
    inputs,
    outputs,
    lockTime: DEPLOY_LOCK_TIME,
    gas: DEPLOY_GAS,
    payloadHex, // the LOCALLY derived payload, proven equal to the plan's inside the rebuild.
    inputIndex: i,
  }));
}

/**
 * DIAGNOSTIC ONLY, and never a digest to accept a signature against: the same funding
 * transaction under the PRE-ACTIVATION payload rule, where a native-subnetwork transaction
 * committed payload_hash = ZERO_HASH even when its payload was non-empty. A deploy payload is
 * never empty, so a wallet still built on that rule signs this digest instead of the real one.
 *
 * Callers use it to turn "the signature does not verify" into "this wallet signed under the
 * older payload rule, update it", AFTER they have already decided to refuse. Accepting a
 * signature that matches this digest would put a transaction on the wire the network rejects.
 *
 * @returns {string[]} one lowercase 64-hex digest per funding input, in input order
 */
export function deployPlanPreActivationSighashes(plan, opts = {}) {
  const { inputs, outputs } = deployPlanRebuild(plan, opts);
  return inputs.map((_, i) => calcTxSighashHex({
    version: DEPLOY_TX_VERSION,
    inputs,
    outputs,
    lockTime: DEPLOY_LOCK_TIME,
    gas: DEPLOY_GAS,
    payloadHex: '', // the pre-activation ZERO_HASH payload term.
    inputIndex: i,
  }));
}


/** REST transaction for local ID calculation. Only reconstructed v0 fields leave this module.
 * No signing data is needed to derive the funding transaction ID. */
export function reviewedDeployTransaction(plan, opts) {
  const { inputs, outputs, payloadHex } = deployPlanRebuild(plan, opts);
  return {
    version: DEPLOY_TX_VERSION, lockTime: String(DEPLOY_LOCK_TIME), gas: String(DEPLOY_GAS),
    payload: payloadHex,
    inputs: inputs.map(({ transactionId, index, sequence }) => ({
      previousOutpoint: { transactionId, index }, sequence: String(sequence),
    })),
    outputs: outputs.map(({ valueSompi, scriptVersion, scriptHex }) => ({
      amount: String(valueSompi),
      scriptPublicKey: { scriptPublicKey: scriptHex, version: scriptVersion },
    })),
  };
}

// The shared fail-closed rebuild both of the above run. Returns the locally DERIVED inputs,
// outputs and payload for the funding transaction, or throws. Everything it returns is derived
// from the user's own intent (the redeem, the funding key, the connected address, the stake);
// the plan's own values are only ever compared against those derivations, never hashed.
function deployPlanRebuild(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    throw new Error('Refusing to verify: prepare-deploy did not return a deploy_plan to rebuild the funding transaction from.');
  }
  const signerXonly = String(opts.signerXonly || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(signerXonly)) {
    throw new Error('Refusing to verify: no 32-byte funding key to rebuild the deploy against. Reconnect the wallet that owns the funding address.');
  }
  if (!Array.isArray(plan.inputs) || plan.inputs.length === 0) {
    throw new Error('Refusing to verify: the deploy_plan carries no funding inputs.');
  }
  const outs = Array.isArray(plan.outputs) ? plan.outputs : [];
  if (outs.length === 0 || outs.length > 2) {
    throw new Error(`Refusing to verify: the funding transaction has ${outs.length} outputs (expected the covenant lock plus at most one change output).`);
  }

  // Constants of the shape, asserted rather than read.
  if (Number(plan.version === undefined || plan.version === null ? 0 : plan.version) !== DEPLOY_TX_VERSION) {
    throw new Error(`Refusing to verify: the funding transaction claims version ${plan.version}, not ${DEPLOY_TX_VERSION}.`);
  }
  if (toBig(plan.lock_time === undefined || plan.lock_time === null ? 0 : plan.lock_time, 'deploy_plan.lock_time') !== DEPLOY_LOCK_TIME) {
    throw new Error('Refusing to verify: the funding transaction carries a lock time. A deploy is never time-locked.');
  }
  if (toBig(plan.gas === undefined || plan.gas === null ? 0 : plan.gas, 'deploy_plan.gas') !== DEPLOY_GAS) {
    throw new Error('Refusing to verify: the funding transaction carries gas. A native-subnetwork deploy has none.');
  }
  if (plan.subnetwork_id !== undefined && plan.subnetwork_id !== null
      && !/^0{40}$/.test(String(plan.subnetwork_id).trim().toLowerCase())) {
    throw new Error('Refusing to verify: the funding transaction is not on the native subnetwork.');
  }

  // THE ROOT OF THE REBUILD. `intendedRedeemHex` is the covenant lock the CALLER compiled on this
  // device from the spec it posted and the key it owns. Without it every derivation below would be
  // rooted in the server's own `redeem_hex` and compared back to the same response's values, which
  // proves nothing at all: a plan locking the stake to a stranger's key is self-consistent in the
  // payload, in output 0 and in every digest. So this is REQUIRED, never defaulted, and the whole
  // rebuild refuses without it rather than silently checking the plan against itself.
  const intendedRedeemHex = String(opts.intendedRedeemHex || '').trim().toLowerCase();
  if (!/^([0-9a-f]{2})+$/.test(intendedRedeemHex)) {
    throw new Error('Refusing to verify: there is no locally built covenant to check this funding transaction against. Start the deploy again.');
  }
  const redeemHex = String(plan.redeem_hex || '').trim().toLowerCase();
  if (!/^([0-9a-f]{2})+$/.test(redeemHex)) {
    throw new Error('Refusing to verify: the deploy_plan has no redeem script to check the covenant lock against.');
  }
  if (redeemHex !== intendedRedeemHex) {
    throw new Error('This funding would pay a different covenant than the one you built. Nothing was signed.');
  }
  // From here on the LOCAL bytes are used, never the plan's, so a later edit cannot reintroduce
  // the tautology by reaching for plan.redeem_hex again.
  const redeem = hexToBytes(intendedRedeemHex);
  const covenantSpk = `0000${expectedP2shScriptHex(redeem)}`;
  const deployerScriptHex = `20${signerXonly}ac`;
  const deployerSpk = `0000${deployerScriptHex}`;
  const localPayloadHex = bytesToHex(deployPayload(redeem));

  // Binds the server's signer_xonly to the address the user connected: the change output and
  // every funding input are checked against a script derived from THIS key, so a foreign key
  // here would otherwise let a foreign change output look like the user's own. REQUIRED, because
  // "the wallet holds the funding key" is a weaker claim than "the funding key is the address you
  // are looking at", and a wallet with several accounts satisfies the first without the second.
  if (!opts.deployerAddress) {
    throw new Error('Refusing to verify: no connected funding address to check the funding key against. Reconnect the wallet that owns the funds.');
  }
  const fromAddress = outputScriptForAddress(opts.deployerAddress).scriptHex.toLowerCase();
  if (fromAddress !== deployerScriptHex) {
    throw new Error('Refusing to verify: the funding key does not belong to the connected address. Reconnect the wallet that owns the funding address.');
  }
  if (String(plan.payload_hex || '').trim().toLowerCase() !== localPayloadHex) {
    throw new Error('Refusing to verify: the funding transaction payload does not carry the covenant you are deploying.');
  }

  // Output 0 is the covenant lock; output 1, when present, is change back to the deployer.
  const out0Spk = String(outs[0].script_public_key_hex || '').trim().toLowerCase();
  if (out0Spk !== covenantSpk) {
    throw new Error('Refusing to verify: the first funding output does not lock to the covenant you are deploying.');
  }
  const stakeValue = toBig(outs[0].value_sompi, 'deploy_plan.outputs[0].value_sompi');
  if (stakeValue <= 0n) throw new Error('Refusing to verify: the covenant lock is not a positive amount.');
  // REQUIRED, not optional. Without it the only bound on the amount locked is "positive, and the
  // implied fee is under the ceiling", so a plan that selects every UTXO the address holds and
  // locks the lot minus a normal fee passes every other check in this function.
  if (opts.stakeSompi === undefined || opts.stakeSompi === null) {
    throw new Error('Refusing to verify: no intended amount to check the covenant lock against. Start the deploy again.');
  }
  const intendedStake = toBig(opts.stakeSompi, 'stakeSompi');
  if (stakeValue !== intendedStake) {
    throw new Error(`Refusing to verify: the covenant lock is ${stakeValue} sompi, not the ${intendedStake} you asked to lock.`);
  }
  let changeValue = 0n;
  if (outs.length === 2) {
    const out1Spk = String(outs[1].script_public_key_hex || '').trim().toLowerCase();
    if (out1Spk !== deployerSpk) {
      throw new Error('Refusing to verify: the change output does not return to your own funding address.');
    }
    changeValue = toBig(outs[1].value_sompi, 'deploy_plan.outputs[1].value_sompi');
    if (changeValue <= 0n) throw new Error('Refusing to verify: the change output is not a positive amount.');
  }
  for (const o of outs) {
    if (Number(o.script_public_key_version === undefined || o.script_public_key_version === null ? 0 : o.script_public_key_version) !== 0) {
      throw new Error('Refusing to verify: a funding output uses a non-zero script version.');
    }
  }

  // Inputs: all the deployer's own, unique, positive, and with the sig-op count the shape fixes.
  let totalIn = 0n;
  const seenOutpoints = new Set();
  const inputs = plan.inputs.map((inp, j) => {
    if (!inp || typeof inp !== 'object') throw new Error(`Refusing to verify: funding input ${j} is malformed.`);
    const spk = String(inp.prev_script_public_key_hex || '').trim().toLowerCase();
    if (spk !== deployerSpk) {
      throw new Error(`Refusing to verify: funding input ${j} does not spend one of your own address's coins.`);
    }
    if (Number(inp.sig_op_count === undefined || inp.sig_op_count === null ? DEPLOY_INPUT_SIG_OP_COUNT : inp.sig_op_count) !== DEPLOY_INPUT_SIG_OP_COUNT) {
      throw new Error(`Refusing to verify: funding input ${j} claims a sig-op count of ${inp.sig_op_count}, not ${DEPLOY_INPUT_SIG_OP_COUNT}.`);
    }
    const txid = String(inp.transaction_id || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error(`Refusing to verify: funding input ${j} has a malformed outpoint transaction id.`);
    const vout = Number(inp.index);
    if (!Number.isInteger(vout) || vout < 0) throw new Error(`Refusing to verify: funding input ${j} has a malformed outpoint index.`);
    const key = `${txid}:${vout}`;
    if (seenOutpoints.has(key)) throw new Error(`Refusing to verify: funding input ${j} spends the same coin twice (${key}).`);
    seenOutpoints.add(key);
    const amount = toBig(inp.amount_sompi, `deploy_plan.inputs[${j}].amount_sompi`);
    if (amount <= 0n) throw new Error(`Refusing to verify: funding input ${j} has a non-positive amount.`);
    totalIn += amount;
    return {
      transactionId: txid,
      index: vout,
      amountSompi: amount,
      sequence: DEPLOY_INPUT_SEQUENCE,
      sigOpCount: DEPLOY_INPUT_SIG_OP_COUNT,
      prevSpkVersion: 0,
      prevSpkHex: deployerScriptHex, // DERIVED from the funding key, not read from the plan.
    };
  });

  const impliedFee = totalIn - stakeValue - changeValue;
  if (impliedFee <= 0n) {
    throw new Error(`Refusing to verify: the funding inputs (${totalIn} sompi) do not cover the ${stakeValue} sompi lock plus change and fee.`);
  }
  const maxFee = opts.maxFeeSompi === undefined || opts.maxFeeSompi === null
    ? MAX_DEPLOY_FEE_SOMPI
    : toBig(opts.maxFeeSompi, 'maxFeeSompi');
  if (impliedFee > maxFee) {
    throw new Error(`Refusing to verify: the funding transaction would pay ${impliedFee} sompi in fees, above the ${maxFee} sompi ceiling.`);
  }

  const outputs = [
    { valueSompi: stakeValue, scriptVersion: 0, scriptHex: expectedP2shScriptHex(redeem) },
  ];
  if (outs.length === 2) outputs.push({ valueSompi: changeValue, scriptVersion: 0, scriptHex: deployerScriptHex });

  return { inputs, outputs, payloadHex: localPayloadHex };
}
