// covenantRedeemer.js
//
// Client-side, self-custodial covenant redeemer. This is the FOUNDATION of the
// "claim even if Covex is fully down" path: a covenant winner (or refund key holder)
// can assemble and broadcast the spend transaction entirely in their own browser,
// with no Covex frontend or backend in the loop.
//
// The module is split into two sections:
//
//   (A) PURE CORE   - plain JS over Uint8Array. NO wasm, NO React, NO network, NO
// Covex API. This is the consensus-critical part: the satisfier
//                     bytes it produces MUST be byte-for-byte identical to the Rust
//                     `assemble_noncustodial_satisfier` in
//                     backend/src/covenant_builder.rs (lines 982-1229). The
//                     accompanying covenantRedeemer.test.js gates that parity in CI
//                     and imports ONLY this section (so `npm test` never loads wasm).
//
//   (B) WASM WRAPPERS - thin helpers that build/sign/assemble/broadcast a real Kaspa
//                     transaction. Each lazily awaits the KAS signer bootstrap
//                     (lib/kasSigner.js, which fetches + compiles + initSync-es the wasm)
//                     INSIDE the function, so importing the pure core (e.g. from the
//                     CI test) never pulls the ~15MB wasm. These are browser/e2e tested
//                     later, not in CI.
//
// Honesty note: this redeemer only helps for kinds whose redeem script the chain (or a
// revealed public secret + the named key's OpCheckSig) genuinely enforces end to end.
// The oracle_* kinds still need the configured outcome key's half-signature to claim
// (the refund branch of the
// *_refundable kinds is fully self-claimable). The caller is responsible for knowing
// which branch they can actually satisfy offline.

// blake2b-256 (plain, no key) for the DEPLOY funding-tx payload + P2SH derivation in the
// section-B deploy verifier below. Matches the backend's blake2b256 (covenant_builder.rs) and
// Kaspa's P2SH script hash, so a client-rebuilt funding tx is byte-identical to the server's.
// (Top-level + outside the COLD_TOOL span, so the cold tool's injected span is untouched.)
import { spendFeeCeiling } from './spendFeeBound.js';
import { apiUrl } from '../apiBase.js';
import { blake2b } from '@noble/hashes/blake2b';
// The KAS signer bootstrap: every section-B wasm wrapper gets the module from here so the
// wasm is ALWAYS initialized (fetch + compile + initSync) before any class is constructed.
// A bare dynamic import of the wasm package hands back an uninitialized wasm-bindgen module
// whenever nothing else initialized it first ("__wbindgen_add_to_stack_pointer", the
// 2026-08-12 wallet-extension outage). kasSigner is wasm-free until called, so this static
// import keeps the pure core CI-runnable with zero wasm.
import { requireKaspaWasm } from '../kasSigner.js';

// ===========================================================================
// (A) PURE CORE - no imports, plain Uint8Array. Byte-parity with the Rust.
// ===========================================================================

// >>> COLD_TOOL_SATISFIER_BEGIN
// Everything between this marker and COLD_TOOL_SATISFIER_END is the EXACT signing-path
// source the standalone cold-recovery tool injects at build time (build-cold-tool.mjs
// strips the `export` keywords and pastes this verbatim, so the tool cannot hand-drift).
// A CI gate (scripts/check-cold-tool-satisfier.mjs) runs the BUILT tool's buildSatisfier
// against tests/fixtures/satisfier_golden.json. Do NOT move these markers without updating
// both. The span MUST cover the full transitive closure of the tool's signing path:
// OPCODES, SIG_HASH_ALL, concatBytes, hexToBytes, bytesToHex, pushData, push65,
// parseRedeemPubkeys, sigOpCount, buildSatisfier.

// Kaspa txscript opcode bytes. Each constant is the exact byte the Rust
// kaspa_txscript::opcodes::codes emits (cross-checked against
// backend/src/covenant_builder.rs and backend/src/disassembler.rs).
export const OPCODES = Object.freeze({
  OpFalse: 0x00, // pushes an empty value; also the "0"/ELSE branch selector
  OpData1: 0x01, // OpData1..OpData75 (0x01..0x4b): direct N-byte push, opcode == N
  OpData32: 0x20, // canonical push of a 32-byte x-only pubkey or 32-byte hash
  OpData65: 0x41, // canonical push of the 65-byte (64 sig + 1 sighashtype) signature
  OpData75: 0x4b,
  OpPushData1: 0x4c, // 1-byte length prefix, for 76..255 data bytes
  OpPushData2: 0x4d, // 2-byte little-endian length prefix, for 256..65535
  OpPushData4: 0x4e, // 4-byte little-endian length prefix, for >= 65536
  OpTrue: 0x51, // pushes 1; the "1"/IF branch selector
  OpIf: 0x63,
  OpElse: 0x67,
  OpEndIf: 0x68,
  OpEqualVerify: 0x88,
  OpBlake2b: 0xaa,
  OpCheckSig: 0xac,
  OpCheckSigVerify: 0xad,
  OpCheckMultiSig: 0xae,
  OpCheckLockTimeVerify: 0xb0, // Kaspa CLTV; POPS its operand (no OpDrop)
  OpCheckSequenceVerify: 0xb1, // Kaspa CSV;  POPS its operand (no OpDrop)
});

// The sighash-type byte appended after the 64 signature bytes. Kaspa's
// SIG_HASH_ALL.to_u8() == 0x01 (backend/src/covenant_builder.rs:27 imports it; every
// push65 site appends `SIG_HASH_ALL.to_u8()`).
export const SIG_HASH_ALL = 0x01;

/**
 * Concatenate Uint8Arrays / number-arrays into one Uint8Array.
 * @param {...(Uint8Array|number[])} parts
 * @returns {Uint8Array}
 */
function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * Hex string -> Uint8Array. Accepts an optional "0x" prefix and is case-insensitive.
 * @param {string} hex
 * @returns {Uint8Array}
 */
export function hexToBytes(hex) {
  let h = String(hex || '').trim();
  if (h.startsWith('0x') || h.startsWith('0X')) h = h.slice(2);
  if (h.length % 2 !== 0) throw new Error(`hex string has odd length: ${h.length}`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(h.substr(i * 2, 2), 16);
    if (Number.isNaN(byte)) throw new Error(`invalid hex at byte ${i}`);
    out[i] = byte;
  }
  return out;
}

/**
 * Uint8Array -> lowercase hex string (no "0x" prefix).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

/**
 * Canonical Kaspa data push, mirroring `ScriptBuilder::add_data` semantics exactly.
 *
 * Layout (matches backend/src/disassembler.rs push_layout @297 and the rusty-kaspa
 * ScriptBuilder::canonical_data_size / add_data):
 *   len == 0           -> [OpFalse]                       (empty value, no data bytes)
 *   1   <= len <= 75   -> [len, ...data]                  (OpData1..OpData75, opcode == len)
 *   76  <= len <= 255  -> [OpPushData1, len, ...data]
 *   256 <= len <= 65535 -> [OpPushData2, len_lo, len_hi, ...data]   (LE length)
 *   len >= 65536       -> [OpPushData4, b0, b1, b2, b3, ...data]    (LE length)
 *
 * NOTE: this is the raw data pusher (add_data), NOT the small-integer pusher
 * (add_i64 / OP_1..OP_16). A single byte 0x01..0x10 is still pushed as
 * [OpData1, byte], exactly as the Rust does for a 1-byte preimage. The covenant
 * builders only ever feed add_data 32-byte pubkeys/hashes and the spend preimage.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function pushData(bytes) {
  const len = bytes.length;
  if (len === 0) return Uint8Array.from([OPCODES.OpFalse]);
  if (len <= 75) return concatBytes([len], bytes);
  if (len <= 255) return concatBytes([OPCODES.OpPushData1, len], bytes);
  if (len <= 65535) return concatBytes([OPCODES.OpPushData2, len & 0xff, (len >> 8) & 0xff], bytes);
  return concatBytes(
    [OPCODES.OpPushData4, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff, (len >>> 24) & 0xff],
    bytes,
  );
}

/**
 * Push a 64-byte BIP340 signature in the exact wire form the Rust `push65` emits.
 *
 * Rust (backend/src/covenant_builder.rs:968-970):
 *   fn push65(sig: &[u8; 64]) -> Vec<u8> {
 *       std::iter::once(65u8).chain(sig.iter().copied()).chain([SIG_HASH_ALL.to_u8()]).collect()
 *   }
 *
 * So the payload is 65 BYTES total: a leading 0x41 (OpData65 == 65, the canonical
 * push-of-65-bytes opcode), then the 64 signature bytes, then ONE sighash-type byte
 * (SIG_HASH_ALL == 0x01). It is push65, not "push 64": the 65-byte value pushed onto
 * the stack is `sig(64) || sighashType(1)`. The same form appears at every other
 * push65 site (lines 454, 670, 674, 698, 744, 807, 855, 927).
 *
 * @param {Uint8Array} sig64 - the 64-byte schnorr signature (exactly 64 bytes)
 * @returns {Uint8Array} 66 bytes on the wire: [0x41, ...sig64, 0x01]
 */
export function push65(sig64) {
  if (sig64.length !== 64) {
    throw new Error(`push65 expects a 64-byte signature, got ${sig64.length}`);
  }
  return concatBytes([OPCODES.OpData65], sig64, [SIG_HASH_ALL]);
}

/**
 * Port of Rust `parse_redeem_pubkeys` (backend/src/covenant_builder.rs:944-966).
 *
 * Scans the redeem script for OpData32 (0x20) + 32-byte pushes. With
 * `checksigOnly === true`, only keep a push whose byte immediately AFTER the 32 data
 * bytes is OpCheckSig (0xac) or OpCheckSigVerify (0xad) - this excludes a
 * hashlock/HTLC hash push (followed by OpEqualVerify) and yields, in SCRIPT order:
 *   htlc                 -> [receiver, sender]
 *   channel              -> [p1, p2, p1]
 *   oracle_escrow        -> [oracle, player_a, player_b]
 *   binary_oracle_select -> [winner_a, winner_b, refund]
 * With `checksigOnly === false`, every 0x20+32 push is returned (used for an N-of-M
 * multisig whose `<m> pk1..pkn <n> OpCheckMultiSig` keys are not each directly followed
 * by a checksig op): oracle_enforced -> [oracle, winner].
 *
 * @param {Uint8Array} redeem
 * @param {boolean} checksigOnly
 * @returns {Uint8Array[]} 32-byte pubkeys in script order
 */
export function parseRedeemPubkeys(redeem, checksigOnly) {
  const out = [];
  let i = 0;
  // Rust loops `while i + 33 <= redeem.len()`.
  while (i + 33 <= redeem.length) {
    if (redeem[i] === OPCODES.OpData32) {
      let isPubkey;
      if (checksigOnly) {
        const next = redeem[i + 33]; // may be undefined at the tail
        isPubkey = next === OPCODES.OpCheckSig || next === OPCODES.OpCheckSigVerify;
      } else {
        isPubkey = true;
      }
      if (isPubkey) {
        out.push(redeem.slice(i + 1, i + 33));
        i += 33;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * Port of Rust `SpendKind::sig_op_count` (backend/src/covenant_builder.rs:303-325) for
 * the kinds the non-custodial path supports. This value is committed in the spend
 * input's sighash. Kaspa STATICALLY sums sig-ops over the WHOLE redeem script across
 * ALL IF/ELSE arms (not just the executed branch) and requires declared == calculated;
 * any mismatch (too low OR too high) is rejected by the node as WrongSigOpCount.
 *
 * Kaspa counts a CheckMultiSig as one sig-op per LISTED pubkey, and each
 * CheckSig / CheckSigVerify as one.
 *
 *   singlesig | hashlock | timelock | rcsv               -> 1
 *   htlc                                                 -> 2 (claim CheckSig + refund CheckSig)
 *   deadman                                              -> 2 (one CheckSig per branch)
 *   channel | oracle_escrow | binary_oracle_select       -> 3
 *   oracle_enforced_refundable                           -> 3 (2 multisig + 1 refund)
 *   oracle_escrow_refundable                             -> 4 (oracle + a + b + refund)
 *   multisig                                             -> `total` (sigOpts.total)
 *   oracle | oracle_enforced                             -> `total` (the 2-of-2 multisig; default 2)
 *
 * @param {string} kind - base kind string (e.g. "singlesig", "binary_oracle_select")
 * @param {{ total?: number }} [opts] - `total` for multisig / oracle_enforced
 * @returns {number}
 */
export function sigOpCount(kind, opts = {}) {
  switch (kind) {
    case 'singlesig':
    case 'hashlock':
    case 'timelock':
    case 'rcsv':
    case 'keep':
    case 'whitelist':
      return 1;
    // HTLC redeem has TWO CheckSig (claim branch + refund branch); the node sums both =>
    // 2. Declaring 1 made every HTLC spend (and offline cold-recovery claim) fail
    // WrongSigOpCount(1, 2) and permanently lock the funds.
    case 'htlc':
      return 2;
    case 'deadman':
      return 2;
    case 'channel':
    case 'oracle_escrow':
    case 'binary_oracle_select':
      return 3;
    case 'oracle_enforced_refundable':
      return 3;
    case 'oracle_escrow_refundable':
      return 4;
    case 'multisig':
      if (typeof opts.total !== 'number') {
        throw new Error('multisig sigOpCount requires opts.total (the N in m-of-N)');
      }
      return opts.total;
    case 'timedecay':
      // Two multisigs, one per arm. Each pubkey counts once per arm.
      if (typeof opts.total !== 'number' || opts.total < 1) {
        throw new Error('timedecay sigOpCount requires opts.total (the member count)');
      }
      return opts.total * 2;
    case 'conditional_pool':
      // Claim checks two signatures, concede one, refund one. The node sums every arm.
      return 4;
    case 'parimutuel_bid':
      // The settle arm has no signature. The refund arm has one. The node counts that one.
      return 1;
    case 'winner_bound':
      return 1;
    case 'escrow_bound':
      return 3;
    case 'oracle':
    case 'oracle_enforced':
      // OracleEnforced { total }; default 2 (the [oracle, winner] 2-of-2).
      return typeof opts.total === 'number' ? opts.total : 2;
    default:
      throw new Error(`sigOpCount: unsupported kind '${kind}'`);
  }
}

/**
 * Build the SATISFIER bytes (the input signature_script CONTENT that precedes the
 * trailing redeem-script push) for a non-custodial covenant spend. This is the exact
 * `satisfier` Vec<u8> the Rust `assemble_noncustodial_satisfier` builds up (lines
 * 1008-1224) BEFORE it appends the redeem via pay_to_script_hash_signature_script
 * (line 1227). The wasm wrapper `assembleSigScript` performs that final redeem push.
 *
 * One arm per Rust match arm. The stack-order discipline is: bytes are appended in the
 * SAME order as the Rust `satisfier.extend(...)` / `satisfier.push(...)` calls, so the
 * first-pushed item sits at the BOTTOM of the stack and the last-pushed (a branch
 * selector) sits on TOP - exactly what the redeem's IF/ELSE consumes first.
 *
 * @param {object} args
 * @param {string} args.kind - base kind string
 * @param {('claim'|'refund'|'closeA'|'closeB'|'revealA'|'revealB'|'close'|'refundA'|'refundB')} [args.branch]
 *        High-level branch label; mapped to the Rust (branch_refund, winner_is_a) pair below.
 * @param {Uint8Array} [args.sig65]        - the SOLO 64-byte signature (singlesig-style kinds & branches)
 * @param {Uint8Array} [args.oracleSig]    - the 64-byte server oracle signature (oracle kinds)
 * @param {Uint8Array} [args.winnerSig]    - the 64-byte winner/player browser signature (oracle kinds)
 * @param {Uint8Array} [args.refundSig]    - the 64-byte funder/refund signature (refundable ELSE branches)
 * @param {Uint8Array[]} [args.multisigSigs] - ordered 64-byte sigs for a plain multisig (pubkey/script order)
 * @param {Uint8Array} [args.channelSig1]  - p1 sig for a channel close (members[0])
 * @param {Uint8Array} [args.channelSig2]  - p2 sig for a channel close (members[1])
 * @param {Uint8Array} [args.preimageBytes] - the revealed secret (hashlock / htlc-claim / bos reveal)
 * @param {boolean} [args.winnerIsA]       - escrow/bos: true = A/IF branch, false = B/ELSE branch
 * @returns {Uint8Array} the satisfier bytes (no redeem push appended)
 */
export function buildSatisfier(args) {
  const {
    kind,
    branch,
    sig65: solo,
    oracleSig,
    winnerSig,
    refundSig,
    multisigSigs,
    channelSig1,
    channelSig2,
    preimageBytes,
    winnerIsA,
    feeSig65,
    ownerSig65,
  } = args || {};

  // Map the high-level branch label to the Rust (branch_refund, winner_is_a) pair.
  // For kinds that read winnerIsA directly (escrow / bos) the explicit arg wins; the
  // branch label is a convenience for callers and for the test vectors.
  const branchRefund = branch === 'refund' || branch === 'refundA' || branch === 'refundB'
    // Deadman's ELSE arm is the HEIR claim; the backend accepts + echoes the honest
    // label "heir" (multi-party plan I6). Scoped to deadman so the label cannot
    // accidentally select another kind's refund arm.
    || (kind === 'deadman' && branch === 'heir');
  // Resolve the A/B (IF / ELSE) outcome selector. Track whether it was set EXPLICITLY:
  // the "branchy" kinds (oracle_escrow, oracle_escrow_refundable, binary_oracle_select)
  // have two distinct winner keys, so a silent A-vs-B default could assemble the wrong
  // outcome. That still fails on-chain (the named key's OpCheckSig rejects, fail-safe),
  // but we require an explicit outcome and fail fast at build time instead.
  let isA = true; // default only for kinds that ignore the A/B selector (singlesig-style)
  let isAExplicit = false;
  if (winnerIsA !== undefined) {
    isA = !!winnerIsA;
    isAExplicit = true;
  } else if (branch === 'revealA' || branch === 'closeA') {
    isA = true;
    isAExplicit = true;
  } else if (branch === 'revealB' || branch === 'closeB') {
    isA = false;
    isAExplicit = true;
  }

  const need = (v, msg) => {
    if (!v) throw new Error(msg);
    return v;
  };

  // For the branchy kinds, refuse to guess the outcome: an unstated A/B is a fund-path
  // footgun, so require branch 'revealA'/'revealB' (or 'closeA'/'closeB') or winnerIsA.
  const requireExplicitOutcome = () => {
    if (!isAExplicit) {
      throw new Error(
        `${kind} requires an explicit outcome: pass branch 'revealA'/'revealB' (or 'closeA'/'closeB') or winnerIsA`,
      );
    }
  };

  const parts = [];

  switch (kind) {
    // singlesig / timelock / rcsv: just push65(sig). (Rust @1010-1012)
    case 'singlesig':
    case 'timelock':
    case 'rcsv':
    case 'keep':
    case 'whitelist':
      parts.push(push65(need(solo, `${kind} spend needs one signature (sig65)`)));
      break;

    // hashlock: push65(sig) then pushData(preimage). (Rust @1013-1017)
    case 'hashlock':
      parts.push(push65(need(solo, 'hashlock spend needs one signature (sig65)')));
      parts.push(pushData(need(preimageBytes, 'hashlock spend requires preimageBytes')));
      break;

    // htlc: claim = receiver sig + preimage + OP_TRUE; refund = sender sig + OP_FALSE.
    // (Rust @1018-1028)
    case 'htlc':
      parts.push(push65(need(solo, 'htlc spend needs one signature (sig65)')));
      if (branchRefund) {
        parts.push([OPCODES.OpFalse]);
      } else {
        parts.push(pushData(need(preimageBytes, 'HTLC claim requires preimageBytes')));
        parts.push([OPCODES.OpTrue]);
      }
      break;

    // multisig: push each present member's sig in pubkey (script) order. The caller
    // supplies them already ordered. (Rust @1029-1042)
    case 'multisig': {
      const sigs = need(multisigSigs, 'multisig spend needs signatures (multisigSigs[])');
      if (sigs.length === 0) throw new Error('multisig spend needs at least one signature');
      for (const s of sigs) parts.push(push65(s));
      break;
    }

    // Parimutuel. Settle is the preimage and OP_TRUE on every ticket. Refund is the
    // owner signature and OP_FALSE, with the age on the input sequence.
    case 'winner_bound':
      parts.push(push65(need(solo, 'this payout needs the recipient signature')));
      break;
    case 'escrow_bound':
      parts.push(push65(need(solo, 'this payout needs the signing key for the chosen path')));
      if (branch === 'refund' || branchRefund) {
        parts.push([OPCODES.OpFalse]);
        parts.push([OPCODES.OpFalse]);
      } else if (branch === 'pay_b') {
        parts.push([OPCODES.OpTrue]);
        parts.push([OPCODES.OpFalse]);
      } else {
        parts.push([OPCODES.OpTrue]);
      }
      break;
    case 'parimutuel_bid':
      if (branch === 'refund' || branchRefund) {
        parts.push(push65(need(ownerSig65 || solo, 'shared-pool refund needs the owner signature')));
        parts.push([OPCODES.OpFalse]);
      } else {
        parts.push(pushData(need(preimageBytes, 'shared-pool settle requires the winning preimage')));
        parts.push([OPCODES.OpTrue]);
      }
      break;

    // Two-ticket pool. Claim: fee sig, owner sig, preimage, OP_TRUE.
    // Concede: fee sig, preimage, OP_TRUE, OP_FALSE.
    // Refund: owner sig, OP_FALSE, OP_FALSE, and the input sequence carries the age.
    case 'conditional_pool':
      if (branch === 'refund' || branchRefund) {
        parts.push(push65(need(ownerSig65 || solo, 'conditional_pool refund needs the owner signature')));
        parts.push([OPCODES.OpFalse]);
        parts.push([OPCODES.OpFalse]);
      } else if (branch === 'concede') {
        parts.push(push65(need(feeSig65, 'conditional_pool concede needs the fee-sink signature')));
        parts.push(pushData(need(preimageBytes, 'conditional_pool concede requires the winning preimage')));
        parts.push([OPCODES.OpTrue]);
        parts.push([OPCODES.OpFalse]);
      } else {
        parts.push(push65(need(feeSig65, 'conditional_pool claim needs the fee-sink signature')));
        parts.push(push65(need(ownerSig65 || solo, 'conditional_pool claim needs the owner signature')));
        parts.push(pushData(need(preimageBytes, 'conditional_pool claim requires the winning preimage')));
        parts.push([OPCODES.OpTrue]);
      }
      break;

    // Time-decaying multisig: the chosen arm's signatures, then OP_TRUE (now)
    // or OP_FALSE (after the DAA lock). The caller already ordered the signatures.
    case 'timedecay': {
      const sigs = need(multisigSigs, 'timedecay spend needs signatures (multisigSigs[])');
      if (sigs.length === 0) throw new Error('timedecay spend needs at least one signature');
      for (const s of sigs) parts.push(push65(s));
      parts.push([branch === 'after' ? OPCODES.OpFalse : OPCODES.OpTrue]);
      break;
    }

    // channel: refund = p1 sig + OP_FALSE; cooperative close = sig_p2, sig_p1, OP_TRUE.
    // (Rust @1043-1060)
    case 'channel':
      if (branchRefund) {
        const s = channelSig1 || solo;
        parts.push(push65(need(s, 'channel refund needs the funder (player1) signature')));
        parts.push([OPCODES.OpFalse]);
      } else {
        parts.push(push65(need(channelSig2, "channel close needs player2's signature")));
        parts.push(push65(need(channelSig1, "channel close needs player1's signature")));
        parts.push([OPCODES.OpTrue]);
      }
      break;

    // deadman: owner (IF) = sig + OP_TRUE; heir (ELSE) = sig + OP_FALSE. (Rust @1061-1065)
    case 'deadman':
      parts.push(push65(need(solo, 'deadman spend needs one signature (sig65)')));
      parts.push([branchRefund ? OPCODES.OpFalse : OPCODES.OpTrue]);
      break;

    // oracle / oracle_enforced: 2-of-2 [oracle, winner]; OpCheckMultiSig pops sigs in
    // pubkey (script) order, so push oracle FIRST then winner. (Rust @1070-1081)
    case 'oracle':
    case 'oracle_enforced':
      parts.push(push65(need(oracleSig, 'oracle payout needs the server oracle signature')));
      parts.push(push65(need(winnerSig || solo, "oracle payout needs the winner's browser signature")));
      break;

    // oracle_escrow: bottom->top = <winner_sig> <branch_selector> <oracle_sig>.
    // (Rust @1082-1095)
    case 'oracle_escrow':
      requireExplicitOutcome();
      parts.push(push65(need(winnerSig || solo, "oracle_escrow needs the winning player's signature")));
      parts.push([isA ? OPCODES.OpTrue : OPCODES.OpFalse]);
      parts.push(push65(need(oracleSig, 'oracle_escrow payout needs the server oracle signature')));
      break;

    // oracle_enforced_refundable: outer IF = the 2-of-2 [oracle, winner] then OP_TRUE;
    // outer ELSE (refund) = <refund_sig> OP_FALSE. (Rust @1101-1126)
    case 'oracle_enforced_refundable':
      if (branchRefund) {
        parts.push(push65(need(refundSig || solo, 'refund needs the funder/refund key signature')));
        parts.push([OPCODES.OpFalse]);
      } else {
        parts.push(push65(need(oracleSig, 'payout needs the server oracle signature')));
        parts.push(push65(need(winnerSig || solo, "payout needs the winner's browser signature")));
        parts.push([OPCODES.OpTrue]);
      }
      break;

    // oracle_escrow_refundable: outer IF = oracle_escrow layout then OP_TRUE; outer ELSE
    // (refund) = <refund_sig> OP_FALSE. (Rust @1127-1153)
    case 'oracle_escrow_refundable':
      if (branchRefund) {
        parts.push(push65(need(refundSig || solo, 'refund needs the funder/refund key signature')));
        parts.push([OPCODES.OpFalse]);
      } else {
        requireExplicitOutcome();
        parts.push(push65(need(winnerSig || solo, "payout needs the winning player's signature")));
        parts.push([isA ? OPCODES.OpTrue : OPCODES.OpFalse]);
        parts.push(push65(need(oracleSig, 'payout needs the server oracle signature')));
        parts.push([OPCODES.OpTrue]);
      }
      break;

    // binary_oracle_select (the parimutuel-bundle leg), winner-only NON-CUSTODIAL.
    // (Rust @1166-1224). Stack bottom->top:
    //   RevealA = <sig_a> <preimage> OP_TRUE
    //   RevealB = <sig_b> <preimage> OP_TRUE OP_FALSE
    //   Refund  = <sig_refund> OP_FALSE OP_FALSE
    case 'binary_oracle_select':
      if (branchRefund) {
        parts.push(push65(need(refundSig || solo, 'binary_oracle_select refund needs the refund key signature')));
        parts.push([OPCODES.OpFalse]);
        parts.push([OPCODES.OpFalse]);
      } else {
        // RevealA uses the A key, RevealB uses the B key; the caller passes that as
        // winnerSig (or solo) for whichever branch isA selects.
        requireExplicitOutcome();
        parts.push(push65(need(winnerSig || solo, 'binary_oracle_select reveal needs the branch key signature')));
        parts.push(pushData(need(preimageBytes, 'binary_oracle_select reveal requires preimageBytes')));
        parts.push([OPCODES.OpTrue]);
        if (!isA) parts.push([OPCODES.OpFalse]); // outer IF -> ELSE (top of stack)
      }
      break;

    default:
      throw new Error(`buildSatisfier: unsupported kind '${kind}'`);
  }

  // Normalize each part (number[] selector or Uint8Array) and concat in push order.
  return concatBytes(...parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
}
// <<< COLD_TOOL_SATISFIER_END

/**
 * Per-(kind, branch) map of WHICH parsed-pubkey index the chain will OpCheckSig for the
 * signer of that branch, plus how to parse the redeem (checksigOnly) to get that key.
 *
 * The index is into `parseRedeemPubkeys(redeem, checksigOnly)`'s SCRIPT-ORDER output, NOT
 * into the buildSatisfier push order. (For oracle kinds those differ: the satisfier pushes
 * oracle-first, but the parse returns oracle-first too here because the redeem lists oracle
 * first - see parseRedeemPubkeys doc.) Derived from this module's own parseRedeemPubkeys
 * comments and the Rust redeem builders.
 *
 * parse order per kind (checksigOnly=true unless noted):
 *     singlesig/timelock/rcsv/hashlock -> [key]
 *     htlc                             -> [receiver, sender]
 *     deadman                          -> [owner, heir]
 *     channel                          -> [p1, p2, p1]   (close needs BOTH p1 and p2)
 *     binary_oracle_select             -> [winner_a, winner_b, refund]
 *     oracle_escrow                    -> [oracle, a, b]
 *     oracle_escrow_refundable         -> [oracle, a, b, refund]
 *     oracle_enforced (checksigOnly=false) -> [oracle, winner]
 *     oracle_enforced_refundable (checksigOnly=false) -> [oracle, winner, refund]
 *
 * A value is either a single number (the index the named signer's key sits at) or, for a
 * cooperative-close branch with two required signers, an array of indices (both expected).
 */
const SIGNER_INDEX_MAP = Object.freeze({
  singlesig: { checksigOnly: true, branches: { claim: 0 } },
  keep: { checksigOnly: true, branches: { claim: 0 } },
  whitelist: { checksigOnly: true, branches: { claim: 0 } },
  timedecay: { checksigOnly: false, branches: { now: 0, after: 0 } },
  conditional_pool: { checksigOnly: true, branches: { claim: [0, 2], concede: 2, refund: 0 } },
  // Payout rows embed a 32-byte key inside a script push, and that slice looks like a
  // checksig key to this scanner. The real refund key is the last one. Settle has no signature.
  parimutuel_bid: { checksigOnly: true, branches: { refund: 'last' } },
  winner_bound: { checksigOnly: true, branches: { pay: 'last' } },
  timelock: { checksigOnly: true, branches: { claim: 0 } },
  rcsv: { checksigOnly: true, branches: { claim: 0 } },
  hashlock: { checksigOnly: true, branches: { claim: 0 } },
  htlc: { checksigOnly: true, branches: { claim: 0, refund: 1 } },
  deadman: { checksigOnly: true, branches: { claim: 0, refund: 1 } },
  // channel: refund is p1 (index 0); a cooperative close requires BOTH p1 and p2 sigs.
  channel: { checksigOnly: true, branches: { refund: 0, close: [1, 0], closeA: [1, 0], closeB: [1, 0] } },
  binary_oracle_select: { checksigOnly: true, branches: { revealA: 0, revealB: 1, refund: 2 } },
  oracle_escrow: { checksigOnly: true, branches: { revealA: 1, revealB: 2, closeA: 1, closeB: 2 } },
  oracle_escrow_refundable: { checksigOnly: true, branches: { revealA: 1, revealB: 2, closeA: 1, closeB: 2, refund: 3 } },
  // oracle_enforced / oracle: the [oracle, winner] keys live inside an N-of-M multisig, so the
  // winner pubkey is NOT directly followed by a checksig op -> parse with checksigOnly=false.
  oracle: { checksigOnly: false, branches: { claim: 1 } },
  oracle_enforced: { checksigOnly: false, branches: { claim: 1 } },
  oracle_enforced_refundable: { checksigOnly: false, branches: { claim: 1, refund: 2 } },
});

// Snake-case twins of the A/B branch selectors. The backend's prepare-spend echoes the RAW
// lowercased request branch in spend_plan.branch, and its own selector strings are snake_case
// (covenant_builder.rs: "reveal_a" / "reveal_b") - so a backend-echoed branch must fold onto
// the camelCase labels every table in this module keys on, or it would read as unrecognized.
const SNAKE_BRANCH_ALIASES = Object.freeze({
  reveal_a: 'revealA',
  reveal_b: 'revealB',
  close_a: 'closeA',
  close_b: 'closeB',
  refund_a: 'refundA',
  refund_b: 'refundB',
});

// Aliases so a caller can pass the same branch labels buildSatisfier accepts. 'close' /
// 'reveal' default to the A side; an explicit A/B label is preferred for the branchy kinds.
function normalizeBranchLabel(kind, branch) {
  let b = branch || 'claim';
  b = SNAKE_BRANCH_ALIASES[b] || b;
  const entry = SIGNER_INDEX_MAP[kind];
  if (!entry) return b;
  if (entry.branches[b] !== undefined) return b;
  // Deadman's honest labels (plan I6): "owner" IS its claim arm, "heir" IS its
  // refund/ELSE arm. Scoped to deadman so the labels cannot remap another kind.
  if (kind === 'deadman' && b === 'owner') return 'claim';
  if (kind === 'deadman' && b === 'heir') return 'refund';
  // Map convenience synonyms to the canonical keys present in the map.
  if (b === 'reveal' || b === 'revealA') return entry.branches.revealA !== undefined ? 'revealA' : (entry.branches.claim !== undefined ? 'claim' : b);
  if (b === 'revealB') return entry.branches.revealB !== undefined ? 'revealB' : b;
  if (b === 'close' || b === 'closeA') return entry.branches.closeA !== undefined ? 'closeA' : (entry.branches.close !== undefined ? 'close' : b);
  if (b === 'closeB') return entry.branches.closeB !== undefined ? 'closeB' : b;
  if (b === 'refundA' || b === 'refundB') return entry.branches.refund !== undefined ? 'refund' : b;
  // 'claim' is the generic single-signer label; fall back to the kind's default non-refund
  // branch: the A-side reveal for the escrow/bos kinds, the cooperative close for a channel
  // (the backend's own default when the request omits the branch).
  if (b === 'claim') {
    if (entry.branches.claim !== undefined) return 'claim';
    if (entry.branches.revealA !== undefined) return 'revealA';
    if (entry.branches.closeA !== undefined) return 'closeA';
    if (entry.branches.close !== undefined) return 'close';
  }
  return b;
}

/**
 * FAIL-CLOSED named-key binding (security-audit request). Before signing, prove that the
 * x-only pubkey the user is about to sign with is the EXACT key the chain will OpCheckSig on
 * the chosen (kind, branch). This catches "right covenant, wrong key/branch" up front, instead
 * of letting it fail late at the node (or, worse, letting a holder waste a fee on a doomed tx).
 *
 * Pure: parses the redeem with parseRedeemPubkeys and compares bytes. No wasm, no network.
 *
 * @param {string} redeemHex          - hex of the covenant redeem script
 * @param {string} kind               - base kind string (e.g. 'htlc', 'binary_oracle_select')
 * @param {string} branch             - branch label ('claim'|'refund'|'revealA'|'revealB'|'closeA'|'closeB'|'close')
 * @param {string} signerXonlyHex     - the signer's 32-byte x-only pubkey, hex (64 chars)
 * @returns {{ index: number, namedKeyHex: string }} the matched index + the named key it bound to.
 *          For a cooperative close (two required signers) `index` is the index the signer matched
 *          and `namedKeyHex` that key; pass each co-signer's pubkey to bind both.
 * @throws if the kind/branch is unknown, the redeem has too few keys, or the signer's pubkey is
 *         not the named key (or, for a close, not EITHER required co-signer key).
 */
export function assertSignerForBranch(redeemHex, kind, branch, signerXonlyHex) {
  const entry = SIGNER_INDEX_MAP[kind];
  if (!entry) {
    throw new Error(`assertSignerForBranch: unsupported kind '${kind}'`);
  }
  const label = normalizeBranchLabel(kind, branch);
  const idxSpec = entry.branches[label];
  if (idxSpec === undefined) {
    throw new Error(`assertSignerForBranch: kind '${kind}' has no branch '${branch}'`);
  }

  let signer;
  try {
    signer = hexToBytes(signerXonlyHex);
  } catch (e) {
    throw new Error(`assertSignerForBranch: signer pubkey is not valid hex (${e.message})`, { cause: e });
  }
  if (signer.length !== 32) {
    throw new Error(`assertSignerForBranch: signer x-only pubkey must be 32 bytes, got ${signer.length}`);
  }

  const redeem = hexToBytes(redeemHex);
  const keys = parseRedeemPubkeys(redeem, entry.checksigOnly);

  const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const signerArr = Array.from(signer);
  if (idxSpec === 'last') {
    if (keys.length < 1) {
      throw new Error(`assertSignerForBranch: redeem for '${kind}' parsed no keys.`);
    }
    const i = keys.length - 1;
    if (eq(Array.from(keys[i]), signerArr)) {
      return { index: i, namedKeyHex: bytesToHex(keys[i]) };
    }
    throw new Error(
      `assertSignerForBranch: your key ${bytesToHex(signer)} is NOT the ${kind} ${label} signer. The chain checks ${bytesToHex(keys[i])} on this branch. Use the correct key, or the correct branch.`,
    );
  }
  const wantIndices = Array.isArray(idxSpec) ? idxSpec : [idxSpec];
  const maxIdx = Math.max(...wantIndices);
  if (keys.length <= maxIdx) {
    throw new Error(
      `assertSignerForBranch: redeem for '${kind}' parsed ${keys.length} key(s), need index ${maxIdx} (wrong kind, wrong checksigOnly, or truncated redeem)`,
    );
  }

  for (const i of wantIndices) {
    if (eq(Array.from(keys[i]), signerArr)) {
      return { index: i, namedKeyHex: bytesToHex(keys[i]) };
    }
  }

  // Not the named key. Report WHICH key the chain expects so the holder sees they have the
  // wrong key/branch, without leaking anything secret (these pubkeys are public on-chain).
  const expected = wantIndices.map((i) => `#${i}=${bytesToHex(keys[i])}`).join(' or ');
  throw new Error(
    `assertSignerForBranch: your key ${bytesToHex(signer)} is NOT the ${kind} ${label} signer. The chain checks ${expected} on this branch. Use the correct key, or the correct branch.`,
  );
}

/**
 * Canonical kind-base normalizer (single source of truth for kind aliases). The deploy WIZARD
 * names the relative-CSV primitive `relative_timelock`, but the backend stores and returns its
 * redeem_kind as `rcsv:<min_sequence>` (RedeemKind::RelativeTimelock.kind_str()), and EVERY
 * redeemer table here (SIGNER_INDEX_MAP, KIND_CLAIM_MATRIX, buildSatisfier, the Recover branch
 * picker) keys on `rcsv`. So any code that derives a kind base from a covenant record / recovery
 * kit / pasted external-covenant kind MUST fold the wizard alias to the canonical `rcsv`, or a
 * `relative_timelock` string falls through to the p2sh default and the spend/recovery fails
 * SILENTLY (the exact GAP-7 fund-lock risk: a wallet user could lock real funds in a covenant
 * they cannot redeem in-app OR recover). Strips any `:<param>` suffix and lower-cases. Pure.
 *
 * @param {string} kind - a kind string, with or without a `:<param>` suffix (e.g. 'rcsv:10').
 * @returns {string} the canonical base used by every table in this module.
 */
export function canonicalKindBase(kind) {
  const base = String(kind || '').split(':')[0].toLowerCase();
  return base === 'relative_timelock' ? 'rcsv' : base;
}

/**
 * Honest per-kind offline-claimability matrix (single source of truth shared by the recovery
 * UI and the recovery-kit export). "Offline-claimable" means a holder can satisfy the branch
 * end-to-end with ONLY a revealed-on-chain secret and/or the named key's signature - no
 * resolver co-signature required. Mirrors the module-header honesty note and the memory matrix.
 *
 * Each entry: { offlineClaimable, branches: { <branch>: { offline: bool, role, note } }, liveness }
 * - branches[].offline: is THAT branch claimable with no resolver involvement?
 * - branches[].role: which named key/secret the holder must provide
 * - liveness: a plain-language note about what (if anything) still needs the resolver
 */
export const KIND_CLAIM_MATRIX = Object.freeze({
  singlesig: { offlineClaimable: true, branches: { claim: { offline: true, role: 'your key' } }, liveness: 'Fully script-enforced. Claim any time with your key. No resolver.' },
  timelock: { offlineClaimable: true, branches: { claim: { offline: true, role: 'your key (after locktime)' } }, liveness: 'Fully script-enforced. Claim with your key once the locktime / DAA threshold passes. No resolver.' },
  rcsv: { offlineClaimable: true, branches: { claim: { offline: true, role: 'your key (after relative delay)' } }, liveness: 'Fully script-enforced (BIP68 relative locktime). Claim with your key after the relative delay. No resolver.' },
  hashlock: { offlineClaimable: true, branches: { claim: { offline: true, role: 'your key + the revealed preimage' } }, liveness: 'Fully script-enforced. Reveal the preimage and sign with your key. No resolver.' },
  htlc: {
    offlineClaimable: true,
    branches: {
      claim: { offline: true, role: 'receiver key + the revealed preimage' },
      refund: { offline: true, role: 'sender key (after timeout)' },
    },
    liveness: 'Fully script-enforced. Claim by revealing the preimage, or refund after the timeout. No resolver.',
  },
  multisig: { offlineClaimable: true, branches: { claim: { offline: true, role: 'the threshold of committed keys' } }, liveness: 'Fully script-enforced. Collect the required signatures and spend. No resolver.' },
  channel: {
    offlineClaimable: true,
    branches: {
      close: { offline: true, role: 'both participant keys (cooperative close)' },
      refund: { offline: true, role: 'funder (player1) key (after timeout)' },
    },
    liveness: 'Fully script-enforced. Close cooperatively with both keys, or the funder refunds after the timeout. No resolver.',
  },
  deadman: {
    offlineClaimable: true,
    branches: {
      claim: { offline: true, role: 'owner key' },
      refund: { offline: true, role: 'heir key (after the dead-man delay)' },
    },
    liveness: 'Fully script-enforced. Owner spends any time; the heir takes over after the delay. No resolver.',
  },
  binary_oracle_select: {
    offlineClaimable: true,
    branches: {
      revealA: { offline: true, role: 'winner-A key + the revealed secret' },
      revealB: { offline: true, role: 'winner-B key + the revealed secret' },
      refund: { offline: true, role: 'refund key (after the CSV delay)' },
    },
    // The leg becomes self-claimable the moment the secret is public; before that, only the
    // resolver knows it. Honest: the secret-reveal is the resolver liveness dependency.
    liveness: 'Offline-claimable ONCE the outcome secret is revealed on-chain (the deployer-bound resolver reveals it for the true result). Before reveal, only the resolver can produce the secret. The refund branch is always offline-claimable after the CSV delay.',
  },
  oracle_escrow: {
    offlineClaimable: false,
    branches: {
      revealA: { offline: false, role: 'winning-player key + configured outcome-key co-signature' },
      revealB: { offline: false, role: 'winning-player key + configured outcome-key co-signature' },
    },
    liveness: 'NOT offline-claimable: the winning payout requires the configured outcome key\'s co-signature. The record must disclose who controls that key and their relationship. There is no refund branch on this kind, so it depends on that signer remaining available. Prefer the *_refundable variant for a self-claimable fallback.',
  },
  oracle_enforced: {
    offlineClaimable: false,
    branches: {
      claim: { offline: false, role: 'winner key + configured outcome-key co-signature' },
    },
    liveness: 'NOT offline-claimable: the winning payout is a 2-of-2 that requires the configured outcome key\'s co-signature. Confirm who controls that key and their relationship. No refund branch means the payout depends on that signer remaining available.',
  },
  oracle_enforced_refundable: {
    offlineClaimable: false,
    branches: {
      claim: { offline: false, role: 'winner key + configured outcome-key co-signature' },
      refund: { offline: true, role: 'funder/refund key (after lock_daa)' },
    },
    liveness: 'The WIN path needs the configured outcome key\'s co-signature (not offline-claimable). The REFUND branch is offline-claimable with your refund key after lock_daa.',
  },
  winner_bound: {
    offlineClaimable: true,
    branches: {
      pay: { offline: true, role: 'the recipient key' },
    },
    liveness: 'The coin can move only to the named key, for the amount minus the baked fee. That key signs. No one else can redirect it.',
  },
  escrow_bound: {
    offlineClaimable: true,
    branches: {
      pay_a: { offline: true, role: 'party A' },
      pay_b: { offline: true, role: 'party B' },
      refund: { offline: true, role: 'the funder after the coin has aged' },
    },
    liveness: 'Party A or party B can take the coin only to their own key. The funder signs a return after the coin has aged. That return checks the signature and the age. It does not bind the output.',
  },
  parimutuel_bid: {
    offlineClaimable: true,
    branches: {
      settle: { offline: true, role: 'the winning preimage, spending every ticket in the baked roster' },
      refund: { offline: true, role: 'owner key after the ticket has aged' },
    },
    liveness: 'Fully script-enforced. Settle spends every ticket and pays the baked winner amounts. No winner signature is required. Refund returns this ticket to its owner once the coin has aged.',
  },
  conditional_pool: {
    offlineClaimable: true,
    branches: {
      claim: { offline: true, role: 'winning owner key, fee-sink key, and the winning preimage, spending both tickets' },
      concede: { offline: true, role: 'fee-sink key and the winning preimage, spending both tickets' },
      refund: { offline: true, role: 'owner key after the ticket has aged' },
    },
    liveness: 'Fully script-enforced. Claim and concede spend both tickets and pay the winning owner the sum minus the baked fee. Refund returns this ticket to its owner once the coin has aged. No resolver signature is required once the preimage is known.',
  },
  timedecay: {
    offlineClaimable: true,
    branches: {
      now: { offline: true, role: 'the higher signature count, at any time' },
      after: { offline: true, role: 'the lower signature count, after the DAA lock' },
    },
    liveness: 'Fully script-enforced. The now arm needs more signatures and can move the coin at any time. The after arm needs fewer signatures and only once the DAA score is reached. No resolver.',
  },
  keep: {
    offlineClaimable: true,
    branches: { claim: { offline: true, role: 'owner key, paying this same lock minus the baked fee' } },
    liveness: 'Fully script-enforced. The owner signs. The one output must be this same lock, and the amount must be the input minus the fee baked into the script. No resolver.',
  },
  whitelist: {
    offlineClaimable: true,
    branches: { claim: { offline: true, role: 'owner key, paying one listed address minus the baked fee' } },
    liveness: 'Fully script-enforced. The owner signs. The one output must be an address the script already lists, for the input amount minus the baked fee. No resolver.',
  },
  oracle_escrow_refundable: {
    offlineClaimable: false,
    branches: {
      revealA: { offline: false, role: 'winning-player key + configured outcome-key co-signature' },
      revealB: { offline: false, role: 'winning-player key + configured outcome-key co-signature' },
      refund: { offline: true, role: 'funder/refund key (after lock_daa)' },
    },
    liveness: 'The WIN path needs the configured outcome key\'s co-signature (not offline-claimable). The REFUND branch is offline-claimable with your refund key after lock_daa.',
  },
});

/**
 * Resolve the honest claimability of a (kind, branch). Convenience over KIND_CLAIM_MATRIX
 * that normalizes branch synonyms the same way assertSignerForBranch does. Returns null for
 * an unknown kind so a caller can fall back to a conservative "needs the redeem script" message.
 *
 * @param {string} kind
 * @param {string} [branch]
 * @returns {{ offline: boolean, role: string, liveness: string, kindOfflineClaimable: boolean } | null}
 */
export function claimability(kind, branch) {
  const entry = KIND_CLAIM_MATRIX[kind];
  if (!entry) return null;
  const label = normalizeBranchLabel(kind, branch);
  const b = entry.branches[label]
    || entry.branches.claim
    || entry.branches.revealA
    || Object.values(entry.branches)[0]
    || { offline: !!entry.offlineClaimable, role: 'the required key(s)' };
  return {
    offline: !!b.offline,
    role: b.role,
    liveness: entry.liveness,
    kindOfflineClaimable: !!entry.offlineClaimable,
  };
}

// ===========================================================================
// (B) WASM-BACKED WRAPPERS - lazy wasm access (via the kasSigner bootstrap) inside each
//     fn so importing the pure core (section A) never pulls the ~15MB wasm. Browser/e2e
//     tested later, NOT in CI. These build/sign/assemble/broadcast a real spend.
// ===========================================================================

/**
 * Lazily load the READY kaspa-wasm module via the KAS signer bootstrap. Kept private;
 * every wrapper calls it so the import graph of the pure core stays wasm-free, and so
 * initialization can never be skipped (see the kasSigner import note at the top).
 * @returns {Promise<object>} the initialized kaspa-wasm module namespace
 */
async function loadWasm() {
  return requireKaspaWasm();
}

/**
 * PURE fail-closed validation + hoisted kind/branch canonicalization for buildUnsignedSpend
 * (redeem-path P1 hardening). Runs BEFORE loadWasm() so every gate is unit-testable in CI
 * (vitest) without the wasm - including the NON-throwing normalization outcomes - and so a
 * wired UI cannot leak funds via bad inputs.
 *
 * The kind base and branch label are canonicalized FIRST (canonicalKindBase +
 * normalizeBranchLabel), so a ':param'-suffixed kind string and alias/snake branch labels
 * hit the SAME lockTime/sequence gates the backend commits in the sighash, deterministically,
 * instead of string-matching the raw inputs and silently skipping a CLTV/CSV operand that
 * then only fails late at the node. A branch the kind does not have throws HERE rather than
 * building a spend for the wrong arm.
 *
 * @param {object} p - the buildUnsignedSpend params (see buildUnsignedSpend)
 * @returns {{ kindBase: string, branchLabel: string, isRefundBranch: boolean,
 * needsLockTime: boolean, needsSequence: boolean, value: bigint }}
 *          value = the derived sole-output amount (utxo.amount - fee), in sompi
 * @throws on any invalid or ambiguous input (never builds; the safe direction)
 */
export function validateUnsignedSpendParams(p) {
  if (!p || typeof p !== 'object') throw new Error('buildUnsignedSpend: params object required');
  if (!p.utxo || p.utxo.transactionId === undefined || p.utxo.index === undefined || p.utxo.amount === undefined) {
    throw new Error('buildUnsignedSpend: p.utxo {transactionId, index, amount} is required');
  }
  if (!p.redeemHex) throw new Error('buildUnsignedSpend: p.redeemHex is required');
  if (!p.destAddr) throw new Error('buildUnsignedSpend: p.destAddr is required');

  // Destination address prefix MUST match the broadcast network (a wrong-prefix address
  // would only fail late at the node). MAINNET ONLY (owner directive 2026-08-10): the
  // testnet entries are gone with the testnet support itself.
  const NETWORK_PREFIX = { mainnet: 'kaspa:', 'mainnet-1': 'kaspa:' };
  const prefix = NETWORK_PREFIX[p.networkId];
  if (!prefix) {
    throw new Error(`buildUnsignedSpend: unsupported networkId '${p.networkId}' (this app is mainnet-only)`);
  }
  if (!String(p.destAddr).startsWith(prefix)) {
    throw new Error(`buildUnsignedSpend: destination ${p.destAddr} is not a ${p.networkId} address (expected ${prefix})`);
  }

  // Fee is REQUIRED and the SOLE output value is derived as utxo.amount - fee (mirrors the
  // backend computing outputs = amount - TX_FEE and rejecting amount <= fee). SIG_HASH_ALL
  // commits this single output, so deriving it here - rather than trusting a caller-passed
  // amount - is what makes the signed spend non-redirectable.
  const utxoAmount = BigInt(p.utxo.amount);
  if (p.fee === undefined) throw new Error('buildUnsignedSpend: p.fee (sompi) is required');
  const fee = BigInt(p.fee);
  if (fee <= 0n) throw new Error('buildUnsignedSpend: fee must be positive');
  const value = utxoAmount - fee;
  const MIN_SPENDABLE = 1000n; // tiny floor; the node enforces the authoritative storage-mass / dust limit
  if (value < MIN_SPENDABLE) {
    throw new Error(`buildUnsignedSpend: output (utxo ${utxoAmount} - fee ${fee} = ${value}) is below the spendable floor`);
  }

  // HOISTED normalization: every gate below keys on the canonical (kindBase, branchLabel)
  // pair, exactly like buildSatisfier / SIGNER_INDEX_MAP / the backend's own branch parsing.
  const kindBase = canonicalKindBase(p.kind);
  const branchLabel = normalizeBranchLabel(kindBase, p.branch);
  // Fail-closed: for kinds whose branch set is known (SIGNER_INDEX_MAP), an unrecognized
  // branch label throws HERE instead of silently skipping the CLTV/CSV gates below and
  // dying at the node (or, worse, committing operands for the wrong arm).
  const kindEntry = SIGNER_INDEX_MAP[kindBase];
  if (kindEntry && kindEntry.branches[branchLabel] === undefined) {
    throw new Error(
      `buildUnsignedSpend: unrecognized branch '${p.branch}' for kind '${kindBase}' `
      + `(expected one of: ${Object.keys(kindEntry.branches).join(', ')})`,
    );
  }
  // After normalization the refund/ELSE arm is exactly the label 'refund' (deadman's honest
  // 'heir' label and the refundA/refundB synonyms fold onto it in normalizeBranchLabel).
  const isRefundBranch = branchLabel === 'refund';

  // Couple lockTime / sequence to kind + branch. The backend derives and commits these in
  // the sighash; a missing CLTV/CSV operand otherwise only fails late at the node.
  const needsLockTime = kindBase === 'timelock'
    || (kindBase === 'htlc' && isRefundBranch)
    || (kindBase === 'channel' && isRefundBranch)
    || (kindBase === 'deadman' && isRefundBranch) // heir / ELSE is the CLTV branch
    || (kindBase === 'timedecay' && branchLabel === 'after');
  // AUDIT NOTE (htlc refund, verified READ-ONLY against backend/src/covenant_builder.rs
  // redeem_htlc ~:1346): the htlc refund arm compiles `<lock_daa> OpCheckLockTimeVerify`
  // (CLTV, absolute DAA) - NOT OpCheckSequenceVerify - so it needs the lockTime gate above
  // and is deliberately ABSENT from needsSequence. Do not add an htlc sequence gate unless
  // the backend redeem actually compiles a CSV check: it would reject valid refunds in-browser.
  const needsSequence = kindBase === 'rcsv'
    || (kindBase === 'binary_oracle_select' && isRefundBranch)
    // The two *_refundable oracle kinds gate their REFUND branch with CSV on the backend
    // (covenant_builder.rs OpCheckSequenceVerify), so the offline refund spend must carry the
    // relative-locktime operand on its input. Without this the in-app refund was built with
    // sequence=0 and the node rejected it as non-final, making the advertised "claim when Covex
    // is down" refund fallback unreachable for these kinds (it only worked in the cold tool).
    || ((kindBase === 'oracle_enforced_refundable' || kindBase === 'oracle_escrow_refundable') && isRefundBranch)
    || (kindBase === 'conditional_pool' && branchLabel === 'refund')
    || (kindBase === 'parimutuel_bid' && branchLabel === 'refund')
    || (kindBase === 'escrow_bound' && branchLabel === 'refund');
  if (needsLockTime && (p.lockTime === undefined || BigInt(p.lockTime) <= 0n)) {
    throw new Error(`buildUnsignedSpend: ${kindBase} ${branchLabel} requires a positive lockTime (CLTV)`);
  }
  if (needsSequence && (p.sequence === undefined || BigInt(p.sequence) <= 0n)) {
    throw new Error(`buildUnsignedSpend: ${kindBase} ${branchLabel} requires a positive sequence (CSV)`);
  }

  return { kindBase, branchLabel, isRefundBranch, needsLockTime, needsSequence, value };
}

/**
 * Build the UNSIGNED spend transaction for a single covenant UTXO -> one destination
 * output. The redeem's P2SH script is set as the input's previous scriptPublicKey so the
 * sighash commits the correct script. `sigOpCount` MUST be the value from the pure-core
 * sigOpCount() for the kind (the node enforces it).
 *
 * @param {object} p
 * @param {{ transactionId: string, index: number, amount: bigint|number, scriptPublicKey?: any }} p.utxo
 * @param {string} p.redeemHex   - hex of the redeem script (used to derive the P2SH spk)
 * @param {string} p.destAddr - destination Kaspa address (kaspa:...)
 * @param {string} p.networkId   - 'mainnet' | 'mainnet-1'; the dest address prefix is validated against it
 * @param {bigint|number} p.fee   - fee in sompi (REQUIRED); the sole output value is DERIVED as utxo.amount - fee
 * @param {string} p.kind - kind string; canonicalized via canonicalKindBase (a ':param'
 * suffix like 'htlc:475165565' and the wizard's 'relative_timelock'
 *                                 alias both fold to the base the gates + sigOpCount key on)
 * @param {string} [p.branch]    - branch label; normalized via normalizeBranchLabel (deadman
 *                                 'heir' -> refund, the backend's snake_case 'reveal_a'/'reveal_b',
 *                                 an omitted branch -> the kind's default arm). Unused for the tx
 *                                 shape, but it gates the CLTV/CSV operands; a label the kind
 *                                 does not have throws (fail-closed).
 * @param {bigint|number} [p.lockTime] - tx lockTime (required for timelock/CLTV claims)
 * @param {bigint|number} [p.sequence] - input sequence (required for CSV/rcsv & refund branches)
 * @param {number} [p.total]     - multisig/oracle_enforced N, for sigOpCount
 * @param {string} [p.payloadHex] - tx payload hex. DEFAULT EMPTY, and callers that go on to sign
 *   this tx with signInput MUST leave it that way (see the payload note in the body). It exists
 * for ONE caller: buildWalletSpendPayload, which hands the tx to an EXTERNAL wallet and needs
 *   the wallet to see the same transaction the backend will broadcast, marker payload included.
 * @returns {Promise<object>} an unsigned kaspa-wasm Transaction
 */
export async function buildUnsignedSpend(p) {
  // ---- Fail-closed invariants + hoisted kind/branch canonicalization. PURE and run
  // BEFORE loadWasm() (unit-testable in CI without the wasm; a wired UI cannot leak funds
  // via bad inputs). See validateUnsignedSpendParams for every gate. ----
  const { kindBase, value } = validateUnsignedSpendParams(p);

  const k = await loadWasm();
  // @onekeyfe/kaspa-wasm 1.0.2 exposes the address -> scriptPublicKey helper as
  // payToAddressScript(address). addressToScriptPublicKey is NOT exported in this build, so
  // destructuring it yielded `undefined` and the call threw "addressToScriptPublicKey is not a
  // function" at sign time (verified in Chrome with the standalone covex-claim tool).
  const { Transaction, payToScriptHashScript, payToAddressScript } = k;

  const redeem = hexToBytes(p.redeemHex);
  // P2SH script the UTXO is locked to (what the sighash must commit as the input's spk).
  const p2sh = payToScriptHashScript(redeem);

  // sigOpCount keys on the canonical base (hoisted above), so a ':param'-suffixed kind
  // string reaches the same committed count as its base instead of throwing 'unsupported'.
  const ops = sigOpCount(kindBase, { total: p.total });
  const seq = p.sequence !== undefined ? BigInt(p.sequence) : 0n;

  const outpoint = {
    transactionId: p.utxo.transactionId,
    index: p.utxo.index >>> 0,
  };
  const input = {
    previousOutpoint: outpoint,
    signatureScript: new Uint8Array(0), // filled by assembleSigScript after signing
    sequence: seq,
    sigOpCount: ops,
    // The previous output's value+script: required so the wasm can compute the sighash.
    utxo: {
      // The kaspa-wasm 1.0.2 UtxoEntryReference deserializer requires the outpoint INSIDE the
      // utxo entry (matching IUtxoEntry.outpoint), not only on the input. Omitting it makes
      // serde fail with a misleading "outpoint is not an object" (verified in Chrome).
      outpoint,
      address: undefined,
      amount: BigInt(p.utxo.amount),
      scriptPublicKey: p.utxo.scriptPublicKey || p2sh,
      blockDaaScore: 0n,
      isCoinbase: false,
    },
  };

  const outputScript = payToAddressScript(p.destAddr);
  const output = { value, scriptPublicKey: outputScript };

  const tx = new Transaction({
    version: 0,
    inputs: [input],
    outputs: [output],
    lockTime: p.lockTime !== undefined ? BigInt(p.lockTime) : 0n,
    subnetworkId: new Uint8Array(20),
    gas: 0n,
    // EMPTY payload BY DEFAULT, and every caller that goes on to sign this tx with signInput
    // MUST leave it empty. The @onekeyfe/kaspa-wasm 1.0.2 signer this redeemer uses is
    // PRE-Toccata: for a native-subnetwork tx it commits payload_hash = ZERO_HASH and IGNORES
    // the payload bytes entirely (proven in __tests__/wasmNativePayloadRule.test.js and
    // __tests__/sighash_parity.test.js). So setting this to the backend marker
    // b"covex-p2sh-spend" would NOT change what signInput signs; it would only make the
    // browser-built tx a non-empty tx whose Toccata node sighash the wasm signature no longer
    // matches -> node rejects the spend. Paths that build AND broadcast their own tx
    // (Recover.jsx offline recovery) are self-consistent on this empty rule and are node-valid.
    // Paths that submit to the backend for broadcast must NOT rely on signInput for the
    // backend's non-empty tx; they must sign the backend's Toccata prep.sighash with a raw
    // schnorr.sign after local verification. See docs/SIGHASH_PARITY.md.
    //
    // THE ONE CALLER THAT PASSES A PAYLOAD, and why it is the opposite case: a tx handed to an
    // EXTERNAL wallet is never signed by signInput here. The wallet computes its own digest, and
    // Covex then verifies the returned signature against the digest of the transaction the
    // BACKEND will broadcast - which carries the marker. Handing the wallet an empty-payload tx
    // while grading it against the marker-payload digest meant an honest wallet could not pass:
    // it signed exactly what it was given, and was told its signature was wrong. Passing the
    // plan's payload here makes the transaction shown, the transaction verified, and the
    // transaction broadcast the same transaction.
    payload: p.payloadHex ? hexToBytes(p.payloadHex) : new Uint8Array(0),
  });
  return tx;
}

/**
 * STRICT shape validation + normalization of a wasm-returned input signature to the RAW
 * 64-byte BIP340 form (pure; exported so CI pins it without loading the wasm).
 *
 * @onekeyfe/kaspa-wasm 1.0.2's createInputSignature returns the 66-byte PUSH-READY framing
 * [OpData65 (0x41)] [64-byte sig] [SIGHASH_ALL (0x01)]; other/older builds return 65
 * (sig || sighashtype) or a raw 64. The pure-core push65() re-adds the framing when it
 * assembles the satisfier, so callers MUST get the bare 64-byte signature here. Without
 * unwrapping the 66-byte form, the satisfier would double-frame the push and the node
 * would reject the spend (this was the in-app bug; the standalone tool's fix is verified
 * in Chrome).
 *
 * FAIL-CLOSED (redeem-path P1 hardening): the length must be EXACTLY one of {64 raw,
 * 65 sig||sighashtype, 66 canonically 0x41-framed}. Any other length - or a 66-byte blob
 * without the canonical framing - throws a specific error naming the observed length and
 * the accepted shapes, so a future wasm build that changes its return shape fails loudly
 * here instead of being silently mis-sliced into a double-framed (node-rejected) satisfier.
 *
 * @param {Uint8Array|number[]} sigBytes - the raw createInputSignature return, as bytes
 * @returns {Uint8Array} the bare 64-byte BIP340 signature (feed to buildSatisfier)
 */
export function normalizeWasmSignature(sigBytes) {
  const sig = sigBytes instanceof Uint8Array ? sigBytes : new Uint8Array(sigBytes);
  if (sig.length === 64) return sig; // already the raw BIP340 form
  if (sig.length === 65) return sig.slice(0, 64); // sig || sighashtype
  if (sig.length === 66) {
    if (sig[0] === OPCODES.OpData65 && sig[65] === SIG_HASH_ALL) return sig.slice(1, 65);
    throw new Error(
      `signInput: 66-byte signature lacks the canonical [0x41 || sig64 || 0x01] push framing `
      + `(leading 0x${sig[0].toString(16).padStart(2, '0')}, trailing 0x${sig[65].toString(16).padStart(2, '0')}); `
      + `refusing to guess which 64 bytes are the signature`,
    );
  }
  throw new Error(
    `signInput: wasm returned a ${sig.length}-byte signature; accepted shapes are exactly `
    + `64 (raw BIP340), 65 (sig64 || sighashtype), or 66 (0x41 || sig64 || 0x01 push framing). `
    + `Refusing to normalize an unknown shape: a silent slice could double-frame the satisfier `
    + `and the node would reject the spend.`,
  );
}

/**
 * Produce the 64-byte BIP340 signature for input `idx` over the tx's sighash, using a
 * private key held entirely in the browser. Uses kaspa-wasm's createInputSignature with
 * the default SIG_HASH_ALL. The key never leaves this function.
 *
 * @param {object} tx     - the unsigned Transaction (or SignableTransaction) from buildUnsignedSpend
 * @param {number} idx    - input index to sign
 * @param {string} privKeyHex - 32-byte secret key hex (browser-held; never transmitted)
 * @returns {Promise<Uint8Array>} the 64-byte schnorr signature (feed to buildSatisfier)
 */
export async function signInput(tx, idx, privKeyHex) {
  const k = await loadWasm();
  const { PrivateKey, createInputSignature, SighashType } = k;
  const pk = new PrivateKey(privKeyHex);
  try {
    // createInputSignature(tx, inputIndex, privateKey, sighashType) -> hex/bytes.
    const sighashAll = SighashType ? SighashType.All : undefined;
    const sigRaw = createInputSignature(tx, idx, pk, sighashAll);
    const sigBytes = typeof sigRaw === 'string' ? hexToBytes(sigRaw) : new Uint8Array(sigRaw);
    // STRICT normalization to the RAW 64-byte BIP340 signature (fail-closed on any shape
    // other than 64 / 65 / canonically-framed 66; see normalizeWasmSignature).
    return normalizeWasmSignature(sigBytes);
  } finally {
    if (pk && typeof pk.free === 'function') pk.free();
  }
}

/**
 * Assemble the final input signature_script: the satisfier bytes (from the pure-core
 * buildSatisfier) followed by the canonical redeem-script push, exactly as the Rust
 * pay_to_script_hash_signature_script does (backend/src/covenant_builder.rs:1227). We
 * delegate to the wasm so the redeem push and any length encoding are produced by the
 * same library the node validates against.
 *
 * @param {string} redeemHex      - hex of the redeem script
 * @param {Uint8Array} satisfierBytes - output of buildSatisfier()
 * @returns {Promise<Uint8Array>} the full signature_script for the input
 */
export async function assembleSigScript(redeemHex, satisfierBytes) {
  const k = await loadWasm();
  const { payToScriptHashSignatureScript } = k;
  const redeem = hexToBytes(redeemHex);
  const script = payToScriptHashSignatureScript(redeem, satisfierBytes);
  return typeof script === 'string' ? hexToBytes(script) : new Uint8Array(script);
}

/**
 * Trust-audit item #1: verify a server `spend_plan` CLIENT-SIDE, then sign - so the main
 * spend/claim flow no longer blind-signs a server-computed digest over a tx it never sees.
 *
 * Rebuilds the EXACT tx from the plan, asserts it pays the user's OWN `intendedDest` the derived
 * amount (input - fee) and nothing else, asserts the fee + sig-op count are sane, then signs the
 * LOCAL tx via buildUnsignedSpend + signInput. The returned signature is valid ONLY for that
 * locally-built, output-verified tx: a server that stored a different tx than it described would
 * have a different sighash and the node would reject the broadcast, so the server cannot redirect
 * funds. FAIL-CLOSED: throws BEFORE signing on any mismatch (or a missing plan), which only blocks
 * the spend - the safe direction - and never risks funds.
 *
 * @param {object} plan         - the `spend_plan` from /covenant/p2sh/prepare-spend
 * @param {string} privKeyHex   - 32-byte browser-held key (never transmitted)
 * @param {{intendedDest: string, networkId: string, maxFee?: bigint|number}} opts
 * intendedDest: the destination the USER chose in the UI (NOT the server's echo).
 * @returns {Promise<{ signatureHex: string }>} the 64-byte BIP340 sig hex for submit-signed
 */
export async function verifyAndSignSpend(plan, privKeyHex, opts = {}) {
  if (!plan || typeof plan !== 'object' || !plan.input) {
    throw new Error('Local verify FAILED: the server did not return a verifiable spend_plan. Refusing to blind-sign.');
  }
  const { intendedDest, networkId } = opts;
  if (!intendedDest) throw new Error('verifyAndSignSpend: opts.intendedDest (your destination) is required.');
  if (!networkId) throw new Error('verifyAndSignSpend: opts.networkId is required.');

  // (1) The server must spend TO the destination the user chose. We BUILD with intendedDest below
  //     regardless (so the output is the user's by construction); this catches a quiet swap early.
  if (plan.destination_addr !== intendedDest) {
    throw new Error('Local verify FAILED: the server changed the destination address. Refusing to sign.');
  }
  // (2) Fee positive and below a sane cap (the server cannot siphon value as "fee").
  const fee = BigInt(plan.fee_sompi);
  const maxFee = BigInt(opts.maxFee !== undefined ? opts.maxFee : spendFeeCeiling(plan, sigOpCount(plan.kind_base, { total: plan.total })));
  if (fee <= 0n || fee > maxFee) {
    throw new Error(`Local verify FAILED: fee ${fee} sompi is out of bounds (0, ${maxFee}]. Refusing to sign.`);
  }
  // (3) The sole output value must be exactly input - fee.
  const inAmt = BigInt(plan.input.amount_sompi);
  const outAmt = BigInt(plan.output_amount_sompi);
  if (outAmt !== inAmt - fee) {
    throw new Error(`Local verify FAILED: output ${outAmt} != input ${inAmt} - fee ${fee}. Refusing to sign.`);
  }
  // (4) The committed sig-op count must match the pure-core value for the kind (else the sighash
  //     would differ from the server's stored tx and the broadcast would silently fail).
  const localOps = sigOpCount(plan.kind_base, { total: plan.total });
  if (Number(plan.sig_op_count) !== Number(localOps)) {
    throw new Error(`Local verify FAILED: sig_op_count ${plan.sig_op_count} != local ${localOps} for ${plan.kind_base}. Refusing to sign.`);
  }
  // (5) Rebuild the EXACT tx locally. buildUnsignedSpend derives the output as inAmt - fee paying
  //     intendedDest, validates the address prefix vs networkId, and couples lockTime/sequence to
  //     the kind/branch - so the output is non-redirectable by construction.
  const tx = await buildUnsignedSpend({
    utxo: { transactionId: plan.input.transaction_id, index: Number(plan.input.index), amount: inAmt },
    redeemHex: plan.redeem_hex,
    destAddr: intendedDest,
    networkId,
    fee,
    kind: plan.kind_base,
    branch: plan.branch || undefined,
    lockTime: plan.lock_time,
    sequence: plan.sequence,
    total: plan.total,
  });
  // (6) Sign the LOCAL tx. The sig binds to the locally-built, output-verified tx.
  //
  // KNOWN-INCOMPLETE for the backend-submit path (docs/SIGHASH_PARITY.md): signInput uses
  // the pre-Toccata wasm, so this signature is over the EMPTY-payload (ZERO_HASH) sighash.
  // That is node-valid ONLY when the SAME tx is broadcast (Recover.jsx offline recovery,
  // which broadcasts this exact tx). When the caller instead submits to the backend, which
  // broadcasts its OWN non-empty-payload (b"covex-p2sh-spend") tx, the Toccata node computes
  // a different sighash and rejects this signature. Both fail SAFE (the sig is bound to a
  // locally output-verified tx paying the user's own dest, so funds stay recoverable): the
  // EnforcedDeploy MULTISIG path catches it locally via Tripwire 2 (localSighash !=
  // prep.sighash), while the SINGLE-SIGNER non-custodial kinds have no such tripwire and
  // fail on NODE rejection of the ZERO_HASH signature. The fix is to sign the backend's
  // Toccata prep.sighash with a raw schnorr.sign after local verification (the games/pot
  // pattern), NOT to rely on this signInput signature. Gated on a real TN12 e2e before shipping.
  const sig = await signInput(tx, 0, privKeyHex);
  return { signatureHex: bytesToHex(sig) };
}

// ===========================================================================
// DEPLOY (the money-LOCKING step): client-side verify-before-sign for the funding tx.
// Trust-audit sibling of verifyAndSignSpend. Deploy is the ONE signing path with no client-side
// output check: EnforcedDeploy still blind-signs the server's per-input sighash.
//
// STATUS (honest): this is the verifier, IMPLEMENTED + UNIT-TESTED, but NOT yet wired into the live
// deploy UI, and it depends on the backend prepare-deploy emitting a `deploy_plan` (the `outputs`,
// `deployer_addr`, and string-sompi fields verifyDeployPlan consumes), which it does not emit today.
// Until BOTH land (backend deploy_plan + the EnforcedDeploy wiring, each behind CI + a human gate),
// the live deploy is UNCHANGED and still blind-signs. When wired, this closes the blind-sign hole
// the same way verifyAndSignSpend does for the spend path. Do NOT describe the hole as closed yet.
//
// The pure verifyDeployPlan holds the whole safety check (unit-tested without wasm); buildUnsignedDeploy
// mirrors the backend funding tx byte-for-byte (covenant_builder.rs prepare_deploy_handler).
// ===========================================================================

// 1 KAS ceiling; a deploy fee above this is rejected as abusive. Exported so the deploy
// sighash recomputation in spendSighash.js applies the SAME ceiling verifyDeployPlan does,
// rather than carrying a second copy of the number that could drift away from this one.
export const MAX_DEPLOY_FEE_SOMPI = 100_000_000n;

// Coerce a sompi field to an EXACT BigInt, fail-closed. The deploy_plan must carry sompi as decimal
// strings (or safe integers): a u64 that crossed the wire as a JSON number > 2^53 has ALREADY lost
// precision in JSON.parse, so an exact money comparison would be meaningless - reject it rather than
// sign over a rounded value.
function exactSompi(v, field) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!/^[0-9]+$/.test(s)) throw new Error(`Local verify FAILED: ${field} is not a non-negative integer. Refusing to sign.`);
    return BigInt(s);
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`Local verify FAILED: ${field} crossed the wire as an unsafe JSON number; sompi must be a decimal string. Refusing to sign.`);
    return BigInt(v);
  }
  throw new Error(`Local verify FAILED: ${field} has an unexpected type (${typeof v}). Refusing to sign.`);
}

// A script_public_key may arrive as bare script hex OR a serialized object {version, script} (the
// backend's ScriptPublicKey serializes as an object). Return the lowercased SCRIPT hex; version must
// be 0 for the P2SH/P2PK scripts a deploy uses.
function scriptHex(spk, field) {
  if (typeof spk === 'string') return spk.trim().toLowerCase();
  if (spk && typeof spk === 'object' && typeof spk.script === 'string') {
    if (spk.version !== undefined && Number(spk.version) !== 0) {
      throw new Error(`Local verify FAILED: ${field} has a non-zero script version. Refusing to sign.`);
    }
    return spk.script.trim().toLowerCase();
  }
  throw new Error(`Local verify FAILED: ${field} is not a script_public_key. Refusing to sign.`);
}

// Address prefix for a networkId: any 'mainnet*' -> kaspa:; everything else throws. This mirrors
// the deploy gate's is_mainnet check (covenant_builder.rs: req.network.starts_with("mainnet")).
// MAINNET ONLY (owner directive 2026-08-10): the testnet arm that returned kaspatest: is gone -
// the backend refuses to serve those networks, so a prefix for them is a promise this app
// cannot keep. Throws on any non-mainnet network. Exported so the normalization is tested.
export function deployAddrPrefix(networkId) {
  const n = String(networkId);
  if (n.startsWith('mainnet')) return 'kaspa:';
  throw new Error(`unsupported networkId '${networkId}' (this app is mainnet-only)`);
}

/**
 * The deploy funding-tx payload, byte-identical to the backend (covenant_builder.rs):
 *   0xaa 0x20 || blake2b256(redeem) || redeem
 * blake2b256 is plain blake2b-256 (no key) == the backend's blake2b256 == the 32-byte hash inside
 * the Kaspa P2SH script, so the payload (which the sighash commits) matches the server's tx.
 * @param {Uint8Array} redeem
 * @returns {Uint8Array}
 */
export function deployPayload(redeem) {
  const hash = blake2b(redeem, { dkLen: 32 });
  const out = new Uint8Array(2 + 32 + redeem.length);
  out[0] = 0xaa; // OP_BLAKE2B
  out[1] = 0x20; // push 32
  out.set(hash, 2);
  out.set(redeem, 34);
  return out;
}

/**
 * Hex of the P2SH locking script for a redeem: OP_BLAKE2B push-32 <blake2b256(redeem)> OP_EQUAL
 * = `aa20` + hash + `87`. This is exactly Output 0's script (script bytes) for a deploy, so the
 * client can verify the server's plan locks the stake to the DISPLAYED covenant.
 * @param {Uint8Array} redeem
 * @returns {string} hex of the 35-byte P2SH script
 */
export function expectedP2shScriptHex(redeem) {
  const hash = blake2b(redeem, { dkLen: 32 });
  const script = new Uint8Array(2 + 32 + 1);
  script[0] = 0xaa; // OP_BLAKE2B
  script[1] = 0x20; // push 32
  script.set(hash, 2);
  script[34] = 0x87; // OP_EQUAL
  return bytesToHex(script);
}

/**
 * PURE (no wasm): verify a server `deploy_plan` against the user's intent, fail-closed. Returns the
 * params to rebuild the funding tx locally, or THROWS. This holds the ENTIRE money-locking safety
 * check, so it is unit-tested without wasm.
 *
 * On success it guarantees: Output 0 locks EXACTLY the user's stake to P2SH(the displayed redeem);
 * there is at most one other output (change) with a positive value; the implied fee is sane; and the
 * deployer (funder + change recipient) is the user's own address. The returned change is paid, on
 * rebuild, to the user's OWN derived script - so even a plan that lied about the change/extra-output
 * scripts cannot redirect funds (the rebuild ignores the plan's output scripts except to VERIFY
 * Output 0, and pays change to the user by construction).
 *
 * @param {object} plan { redeem_script_hex, stake_sompi(str), deployer_addr, inputs:[{index,outpoint_tx,outpoint_index,amount_sompi(str)}], outputs:[{value(str),script_public_key}] }
 * @param {{networkId:string, intendedStakeSompi:bigint|number|string, deployerAddr:string, maxFeeSompi?:bigint|number}} opts
 * @returns {{ redeemHex:string, stakeSompi:bigint, changeSompi:bigint, deployerAddr:string, networkId:string, inputs:Array<{transactionId:string,index:number,amount:bigint}> }}
 */
export function verifyDeployPlan(plan, opts = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.inputs) || plan.inputs.length === 0
      || !Array.isArray(plan.outputs) || plan.outputs.length === 0) {
    throw new Error('Local verify FAILED: the server did not return a verifiable deploy_plan (inputs + outputs). Refusing to blind-sign.');
  }
  const { networkId, intendedStakeSompi, deployerAddr } = opts;
  if (!networkId) throw new Error('verifyDeployPlan: opts.networkId is required.');
  if (intendedStakeSompi === undefined || intendedStakeSompi === null) throw new Error('verifyDeployPlan: opts.intendedStakeSompi is required.');
  if (!deployerAddr) throw new Error('verifyDeployPlan: opts.deployerAddr (your address) is required.');

  const stake = exactSompi(intendedStakeSompi, 'intendedStakeSompi');
  if (stake <= 0n) throw new Error('Local verify FAILED: intended amount must be > 0.');

  // (1) The server must not change WHO funds / receives change (both are the user's own address).
  if (plan.deployer_addr !== deployerAddr) {
    throw new Error('Local verify FAILED: the server changed the deployer address. Refusing to sign.');
  }
  // (2) The server must lock EXACTLY the user's stake (the number the UI shows).
  if (exactSompi(plan.stake_sompi, 'plan.stake_sompi') !== stake) {
    throw new Error(`Local verify FAILED: server amount ${plan.stake_sompi} != your ${stake}. Refusing to sign.`);
  }
  // The backend's field is `redeem_script_hex`; accept `redeem_hex` too for forward-compat.
  const redeemHex = plan.redeem_script_hex || plan.redeem_hex;
  if (!redeemHex || typeof redeemHex !== 'string') {
    throw new Error('Local verify FAILED: plan has no redeem_script_hex. Refusing to sign.');
  }
  const redeem = hexToBytes(redeemHex);

  // (3) Output 0 MUST lock exactly the stake to P2SH(redeem): the covenant the user is funding.
  const out0 = plan.outputs[0];
  if (!out0 || exactSompi(out0.value, 'output[0].value') !== stake) {
    throw new Error(`Local verify FAILED: output[0] value ${out0 && out0.value} != amount ${stake}. Refusing to sign.`);
  }
  if (scriptHex(out0.script_public_key, 'output[0].script_public_key') !== expectedP2shScriptHex(redeem)) {
    throw new Error('Local verify FAILED: output[0] is not P2SH(redeem) for the displayed covenant. Refusing to sign.');
  }
  // (4) At most ONE other output (change). A third output would siphon funds.
  if (plan.outputs.length > 2) {
    throw new Error(`Local verify FAILED: funding tx has ${plan.outputs.length} outputs (max 2: deposit + change). Refusing to sign.`);
  }
  let changeSompi = 0n;
  if (plan.outputs.length === 2) {
    changeSompi = exactSompi(plan.outputs[1].value, 'output[1].value');
    if (changeSompi <= 0n) throw new Error('Local verify FAILED: change output is non-positive. Refusing to sign.');
  }

  // (5) Inputs: validate the outpoint shape, reject duplicates (a dup would inflate the fee-headroom
  //     check; the node also rejects dup inputs), sum the amounts.
  let totalIn = 0n;
  const seen = new Set();
  const inputs = plan.inputs.map((i, n) => {
    if (typeof i.outpoint_tx !== 'string' || !/^[0-9a-fA-F]{64}$/.test(i.outpoint_tx)) {
      throw new Error(`Local verify FAILED: input ${n} has a malformed outpoint_tx. Refusing to sign.`);
    }
    const vout = Number(i.outpoint_index);
    if (!Number.isInteger(vout) || vout < 0) {
      throw new Error(`Local verify FAILED: input ${n} has a missing or invalid outpoint_index. Refusing to sign.`);
    }
    const key = `${i.outpoint_tx.toLowerCase()}:${vout}`;
    if (seen.has(key)) throw new Error(`Local verify FAILED: input ${n} is a duplicate outpoint (${key}). Refusing to sign.`);
    seen.add(key);
    const amount = exactSompi(i.amount_sompi, `input[${n}].amount_sompi`);
    if (amount <= 0n) throw new Error(`Local verify FAILED: input ${n} has a non-positive amount. Refusing to sign.`);
    totalIn += amount;
    return { transactionId: i.outpoint_tx, index: vout, amount };
  });
  // (6) Fee sanity: implied fee = sum(inputs) - stake - change. Underfunded => reject; a gross fee
  //     (> ceiling) is rejected too (the loss would go to miners, not the server, but it is still
  //     not what the user chose).
  const impliedFee = totalIn - stake - changeSompi;
  if (impliedFee <= 0n) {
    throw new Error(`Local verify FAILED: inputs ${totalIn} do not cover deposit ${stake} + change ${changeSompi} + fee. Refusing to sign.`);
  }
  const maxFee = opts.maxFeeSompi !== undefined ? exactSompi(opts.maxFeeSompi, 'maxFeeSompi') : MAX_DEPLOY_FEE_SOMPI;
  if (impliedFee > maxFee) {
    throw new Error(`Local verify FAILED: implied fee ${impliedFee} sompi exceeds the ${maxFee} ceiling. Refusing to sign.`);
  }

  return { redeemHex, stakeSompi: stake, changeSompi, deployerAddr, networkId, inputs };
}

/**
 * Build the UNSIGNED deploy funding tx, byte-identical to the backend's prepare_deploy_handler
 * (covenant_builder.rs): version 0, lockTime 0, subnetwork zero, gas 0; inputs (sequence 0,
 * sigOpCount 1) spending the deployer's UTXOs; outputs [stake -> P2SH(redeem)] + optional
 * [change -> the deployer's OWN script]; payload 0xaa 0x20 || blake2b256(redeem) || redeem.
 *
 * Outputs and the input scripts are derived from the USER's own redeem + address, so the signed tx
 * is non-redirectable: a server that stored a different funding tx gets a sighash mismatch and the
 * node rejects the broadcast.
 *
 * @param {{ inputs:Array<{transactionId:string,index:number,amount:bigint|number}>, stakeSompi:bigint|number, redeemHex:string, deployerAddr:string, changeSompi?:bigint|number, networkId:string }} p
 * @returns {Promise<object>} an unsigned kaspa-wasm Transaction
 */
export async function buildUnsignedDeploy(p) {
  if (!p || typeof p !== 'object') throw new Error('buildUnsignedDeploy: params object required');
  if (!Array.isArray(p.inputs) || p.inputs.length === 0) throw new Error('buildUnsignedDeploy: p.inputs (>=1) required');
  if (!p.redeemHex) throw new Error('buildUnsignedDeploy: p.redeemHex required');
  if (!p.deployerAddr) throw new Error('buildUnsignedDeploy: p.deployerAddr required');
  const prefix = deployAddrPrefix(p.networkId); // mainnet* -> kaspa:, anything else throws
  if (!String(p.deployerAddr).startsWith(prefix)) {
    throw new Error(`buildUnsignedDeploy: deployer ${p.deployerAddr} is not a ${p.networkId} address (expected ${prefix})`);
  }
  const stake = BigInt(p.stakeSompi);
  if (stake <= 0n) throw new Error('buildUnsignedDeploy: stakeSompi must be > 0');
  const change = p.changeSompi !== undefined ? BigInt(p.changeSompi) : 0n;
  if (change < 0n) throw new Error('buildUnsignedDeploy: changeSompi must be >= 0');

  const k = await loadWasm();
  const { Transaction, payToScriptHashScript, payToAddressScript } = k;
  const redeem = hexToBytes(p.redeemHex);
  const p2sh = payToScriptHashScript(redeem);            // Output 0 lock
  const deployerSpk = payToAddressScript(p.deployerAddr); // the deployer's own script (inputs + change)

  const outputs = [{ value: stake, scriptPublicKey: p2sh }];
  if (change > 0n) outputs.push({ value: change, scriptPublicKey: deployerSpk });

  const inputs = p.inputs.map((inp) => {
    const outpoint = { transactionId: inp.transactionId, index: inp.index >>> 0 };
    return {
      previousOutpoint: outpoint,
      signatureScript: new Uint8Array(0), // filled by the backend after the wallet signs
      sequence: 0n,
      sigOpCount: 1,
      utxo: {
        outpoint,
        address: undefined,
        amount: BigInt(inp.amount),
        scriptPublicKey: deployerSpk,
        blockDaaScore: 0n,
        isCoinbase: false,
      },
    };
  });

  return new Transaction({
    version: 0,
    inputs,
    outputs,
    lockTime: 0n,
    subnetworkId: new Uint8Array(20),
    gas: 0n,
    payload: deployPayload(redeem),
  });
}

/**
 * Verify a server `deploy_plan` CLIENT-SIDE, then sign the LOCALLY-rebuilt funding tx. Sibling of
 * verifyAndSignSpend. NOTE: not yet wired into EnforcedDeploy (the live deploy still blind-signs);
 * this is the ready-to-wire verifier, pending the backend deploy_plan + the UI wiring (both gated).
 *
 * @param {object} plan - deploy_plan from /covenant/p2sh/prepare-deploy
 * @param {string} privKeyHex - 32-byte browser-held key (never transmitted)
 * @param {{networkId:string, intendedStakeSompi:bigint|number|string, deployerAddr:string, maxFeeSompi?:bigint|number}} opts
 * @returns {Promise<{ signatures:Array<{index:number, signature_hex:string}> }>} one sig per input,
 *          in the shape /covenant/p2sh/submit-deploy expects.
 */
export async function verifyAndSignDeploy(plan, privKeyHex, opts = {}) {
  // PURE, fail-closed verification holds the whole safety check; it throws BEFORE any signing.
  const v = verifyDeployPlan(plan, opts);
  const tx = await buildUnsignedDeploy({
    inputs: v.inputs,
    stakeSompi: v.stakeSompi,
    redeemHex: v.redeemHex,
    deployerAddr: v.deployerAddr,
    changeSompi: v.changeSompi,
    networkId: v.networkId,
  });
  // Sign EACH input over the LOCALLY-built, output-verified tx. The sigs bind to that tx, so the
  // server cannot redirect the locked funds. The signature's `index` is the INPUT position.
  const signatures = [];
  for (let i = 0; i < plan.inputs.length; i++) {
    const sig = await signInput(tx, i, privKeyHex);
    const idx = plan.inputs[i].index !== undefined ? Number(plan.inputs[i].index) : i;
    signatures.push({ index: idx, signature_hex: bytesToHex(sig) });
  }
  return { signatures };
}

/**
 * Broadcast a fully-signed transaction to the Kaspa network without Covex infrastructure.
 *
 * REST FIRST, wRPC AS FALLBACK, and why (2026-08-17): the original implementation opened a
 * WebSocket to pinned public wRPC URLs with kaspa-wasm's DEFAULT ConnectOptions, whose Retry
 * strategy blocks and retries FOREVER when the endpoint is dead - so with both pinned URLs
 * unreachable, the Recover page's "Sign & broadcast" click simply never returned. The public
 * REST API (`POST /transactions`) is plain HTTPS: it fails fast, needs no WebSocket, and is
 * the exact submission path the wallet core proved live on mainnet (wallet/core/broadcast.js,
 * phase 3 owner round). So the REST submit is now the primary path, and the wRPC WebSocket
 * walk survives only as a fallback with a BOUNDED connect (strategy 'fallback' + timeout),
 * for the case where the REST API is down but a node WebSocket is reachable.
 *
 * A NODE VERDICT IS FINAL: when the REST API relays the node's own rejection of this exact
 * transaction (fee shortfall, script failure - HTTP 4xx with the node's words), that error is
 * thrown as-is and the wRPC fallback is NOT tried, because any node would repeat the verdict.
 * Callers that adapt (the fee retry in Recover.jsx) parse the message they need out of it.
 *
 * @param {object} signedTx   - a Transaction whose input signatureScripts are assembled
 * @param {string} networkId  - 'mainnet' | 'mainnet-1'
 * @param {{ nodeUrl?: string, nodeUrls?: string[], fetchImpl?: typeof fetch }} [opts]
 *        - pin specific wRPC node URL(s) for the fallback walk (Resolver tried last);
 *          fetchImpl is test injection for the REST path.
 * @returns {Promise<string>} the broadcast transaction id
 */
export const BROADCAST_NETWORKS = Object.freeze(['mainnet', 'mainnet-1']);

/** The public mainnet REST API's transaction-submit endpoint (the wallet core's proven path). */
export const MAINNET_REST_BROADCAST_URL = 'https://api.kaspa.org/transactions';
/**
 * The site's own relay: POST /api/broadcast hands the already-signed transaction to the node
 * this site runs (no key, no signing, no crediting) and answers in the same shape as the public
 * endpoint. It is asked FIRST (owner decision, 2026-09-06: a spend no longer tells a third
 * party about the visitor when this site is up); the public endpoint survives as the fallback
 * for the case this site is down, which is the case the recover page exists for.
 */
export function sameOriginBroadcastUrl() {
  return apiUrl('/broadcast');
}
/** The REST endpoints one broadcast walks, in order. `opts.restUrls` pins the list (tests). */
export function restBroadcastEndpoints(opts = {}) {
  if (opts && Array.isArray(opts.restUrls)) return opts.restUrls.filter(Boolean);
  return [sameOriginBroadcastUrl(), MAINNET_REST_BROADCAST_URL];
}
/** REST submit is bounded so a stalled API falls through to the wRPC walk, never hangs. */
const REST_BROADCAST_TIMEOUT_MS = 10000;
/** Each wRPC connect attempt is bounded; the wasm default would retry a dead endpoint forever. */
const WRPC_CONNECT_TIMEOUT_MS = 5000;

/**
 * Convert a SIGNED wasm Transaction into the public REST API's broadcast shape. This is a
 * FIELD MAPPING of the transaction's own serializeToSafeJSON() output - nothing is re-derived,
 * so the broadcast transaction IS the signed transaction, byte for byte. The mapping is proven
 * against the real wasm in __tests__/restBroadcast.wasm.test.js; on any shape this converter
 * does not recognize it refuses rather than guesses (money path).
 */
export function restTransactionFromSigned(signedTx) {
  if (!signedTx || typeof signedTx.serializeToSafeJSON !== 'function') {
    throw new Error('restTransactionFromSigned: expected a wasm Transaction (serializeToSafeJSON missing)');
  }
  let s = signedTx.serializeToSafeJSON();
  if (typeof s === 'string') s = JSON.parse(s);
  if (!s || !Array.isArray(s.inputs) || !Array.isArray(s.outputs)) {
    throw new Error('restTransactionFromSigned: unrecognized serialized-transaction shape');
  }
  const spkOf = (o) => {
    const spk = o && o.scriptPublicKey;
    if (spk && typeof spk === 'object' && (spk.script !== undefined || spk.scriptPublicKey !== undefined)) {
      return { version: Number(spk.version ?? 0), scriptPublicKey: String(spk.script ?? spk.scriptPublicKey) };
    }
    // The shape this wasm build actually emits (proven by restBroadcast.wasm.test.js): ONE
    // hex string of 2 version bytes followed by the script. Only version 0 exists on mainnet
    // today, so exactly "0000" is accepted and anything else refuses by name - byte order of
    // a nonzero version prefix is not something to guess at on a money path.
    if (typeof spk === 'string' && /^[0-9a-fA-F]{6,}$/.test(spk)) {
      const versionHex = spk.slice(0, 4);
      if (versionHex !== '0000') {
        throw new Error(`restTransactionFromSigned: output scriptPublicKey has version prefix ${versionHex}, and this converter only knows version 0000; refusing to guess on a money path`);
      }
      return { version: 0, scriptPublicKey: spk.slice(4).toLowerCase() };
    }
    throw new Error('restTransactionFromSigned: output scriptPublicKey is in a shape this converter does not know; refusing to guess on a money path');
  };
  return {
    transaction: {
      version: Number(s.version ?? 0),
      inputs: s.inputs.map((i) => ({
        previousOutpoint: { transactionId: String(i.transactionId), index: Number(i.index) },
        signatureScript: String(i.signatureScript || ''),
        sequence: Number(i.sequence ?? 0),
        sigOpCount: Number(i.sigOpCount ?? 1),
      })),
      outputs: s.outputs.map((o) => ({
        amount: String(o.value),
        scriptPublicKey: spkOf(o),
      })),
      lockTime: Number(s.lockTime ?? 0),
      subnetworkId: String(s.subnetworkId || '0'.repeat(40)),
      payload: String(s.payload || ''),
    },
    allowOrphan: false,
  };
}

// One REST submit. Throws with `nodeVerdict: true` on any outcome where a second submission
// path must NOT be tried: the node refused this exact tx, or the endpoint answered ambiguously
// (the tx may already be accepted; only the explorer knows). A same-origin failure that carries
// no verdict (the site's node is down: 503; no API on this host: 404/405; rate limited: 429;
// any other 5xx) throws WITHOUT the flag so the walk moves on to the public endpoint.
async function broadcastRestOnce(url, restTx, opts = {}) {
  const doFetch = (opts && opts.fetchImpl) || fetch;
  const isSameOrigin = url !== MAINNET_REST_BROADCAST_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REST_BROADCAST_TIMEOUT_MS);
  let res;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(restTx),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const bodyText = await res.text();
  if (!res.ok) {
    const words = bodyText.slice(0, 500);
    if (isSameOrigin && res.status === 504) {
      // The site's node took the transaction and went silent: it MAY be in the mempool.
      // Submitting it elsewhere would either double-spend the same coins or come back as a
      // misleading "already known" rejection, so this is final.
      const err = new Error(`The Covex node took the transaction but did not answer in time; the broadcast outcome is UNKNOWN. Check the covenant address on an explorer before doing anything else. ${words}`);
      err.nodeVerdict = true;
      throw err;
    }
    if (isSameOrigin && res.status !== 400) {
      // No verdict from the site (it could not relay); the public endpoint is asked next.
      const err = new Error(`${url} could not relay the transaction (HTTP ${res.status}): ${words}`);
      err.noRelay = true;
      throw err;
    }
    // Surface the node's own words verbatim: they name the real reason (fee shortfall,
    // script failure), and the fee-adaptive caller parses its number out of them.
    const err = new Error(`The node rejected the transaction (HTTP ${res.status}): ${words}`);
    if (res.status >= 400 && res.status < 500) err.nodeVerdict = true;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    const err = new Error('The node answered but not with JSON; the broadcast outcome is UNKNOWN. Check the covenant address on an explorer before doing anything else.');
    err.nodeVerdict = true;
    throw err;
  }
  const txid = parsed && (parsed.transactionId || parsed.txId || parsed.tx_id);
  if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid)) {
    const err = new Error('The node accepted but returned no readable transaction id; verify the covenant address on an explorer before doing anything else.');
    err.nodeVerdict = true;
    throw err;
  }
  return txid.toLowerCase();
}

// Walk the REST endpoints in order (the site's relay, then the public API). A verdict from
// either is final; anything else moves on, and the last transport-level error is what the
// caller sees if nothing answered.
async function broadcastRest(restTx, opts = {}) {
  const urls = restBroadcastEndpoints(opts);
  let lastErr = null;
  for (let i = 0; i < urls.length; i += 1) {
    try {
      return await broadcastRestOnce(urls[i], restTx, opts);
    } catch (e) {
      if (e && e.nodeVerdict) throw e;
      lastErr = e;
      if (i < urls.length - 1) {
        console.warn(`[broadcast] ${urls[i]} gave no verdict (${e && e.message ? e.message.slice(0, 120) : 'network error'}); trying ${urls[i + 1]}`);
      }
    }
  }
  throw lastErr || new Error('No REST endpoint answered the broadcast.');
}

export async function broadcast(signedTx, networkId, opts = {}) {
  if (!BROADCAST_NETWORKS.includes(networkId)) {
    throw new Error(`broadcast: unsupported networkId '${networkId}' (expected one of ${BROADCAST_NETWORKS.join(', ')})`);
  }

  // 1) REST first (fail-fast HTTPS; the proven path): the site's own relay, then the public
  //    API. A node verdict from either is FINAL.
  let restErr;
  try {
    return await broadcastRest(restTransactionFromSigned(signedTx), opts);
  } catch (e) {
    if (e && e.nodeVerdict) throw e;
    restErr = e; // transport-level only (both APIs unreachable/stalled/5xx): try the wRPC walk
  }

  const k = await loadWasm();
  const { RpcClient, Resolver } = k;

  // 2) wRPC fallback walk: caller-pinned node URL(s) first, then the public Resolver. Only
  // the fully-signed tx is sent (its sig + any revealed preimage are public on-chain anyway);
  // the private key never touches this path.
  const pinned = [];
  if (opts && Array.isArray(opts.nodeUrls)) pinned.push(...opts.nodeUrls.filter(Boolean));
  if (opts && opts.nodeUrl) pinned.push(opts.nodeUrl);
  const makers = pinned.map((url) => () => new RpcClient({ url, networkId }));
  // Resolver fallback: the public Resolver serves mainnet nodes.
  makers.push(() => new RpcClient({ resolver: new Resolver(), networkId }));

  let lastErr = null;
  for (const make of makers) {
    let rpc = null;
    try {
      rpc = make();
      // BOUNDED connect: the wasm default (Retry strategy) blocks forever on a dead
      // endpoint, which is exactly the hang this function exists to prevent.
      await rpc.connect({
        blockAsyncConnect: true,
        strategy: 'fallback',
        timeoutDuration: WRPC_CONNECT_TIMEOUT_MS,
      });
      const res = await rpc.submitTransaction({ transaction: signedTx, allowOrphan: false });
      return res.transactionId || res.txId || res;
    } catch (e) {
      lastErr = e;
    } finally {
      if (rpc) {
        try {
          await rpc.disconnect();
        } catch {
          /* best effort */
        }
      }
    }
  }
  // REST and every node + the Resolver failed. Surface an honest, actionable error: the
  // signed tx is complete and can still be broadcast via Sign-and-export from any node.
  const restDetail = restErr && restErr.message ? restErr.message : String(restErr || 'not attempted');
  const detail = lastErr && lastErr.message ? lastErr.message : String(lastErr || 'no node reachable');
  throw new Error(`Could not reach a Kaspa node to broadcast on ${networkId} (REST: ${restDetail}; wRPC: ${detail}). The transaction is fully signed - use Sign & export and submit it from any node or block explorer.`);
}

/**
 * Export a signed transaction as JSON for the cold/offline tool (broadcast elsewhere).
 * Falls back gracefully across the kaspa-wasm serialization API surface.
 *
 * @param {object} signedTx
 * @returns {Promise<string>} a JSON string the standalone cold tool can submit
 */
export async function exportSignedTxJson(signedTx) {
  await loadWasm(); // ensure wasm types are initialized for any lazy getters
  if (signedTx && typeof signedTx.serializeToSafeJSON === 'function') {
    return signedTx.serializeToSafeJSON();
  }
  if (signedTx && typeof signedTx.toJSON === 'function') {
    return JSON.stringify(signedTx.toJSON());
  }
  return JSON.stringify(signedTx);
}
