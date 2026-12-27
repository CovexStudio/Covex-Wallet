// covenantSpend.js - Covex Wallet core: build and sign a covenant P2SH spend, purely.
//
// THIS IS THE WALLET'S NATIVE /recover EQUIVALENT. Every other Kaspa wallet treats a
// custom P2SH covenant input as an alien object it may not be able to sign (the gap
// documented in walletSigner.js:31-35); Covex Wallet signs it itself, with the recovery
// guarantee built in. Phase 3 of the plan.
//
// PURE JS, NO WASM. Three already-proven pure pieces compose here:
// - the sighash: lib/redeemer/spendSighash.js calcTxSighashHex (the general multi-input
//     form, pinned byte-for-byte to the vendored Rust golden AND the wasm signer);
// - the satisfier: lib/redeemer/covenantRedeemer.js buildSatisfier + push65 + pushData,
//     the exact wire forms the Rust builders emit;
// - the P2SH framing: satisfier || pushData(redeem), which is precisely what the wasm
//     payToScriptHashSignatureScript does (reimplemented here so the wallet stays
//     wasm-free; the noBareWasm sweep covers this file).
// The signature is @noble/curves schnorr over the sighash, exactly as sendTx.js signs a
// plain send.
//
// THE PAYLOAD IS A NON-EMPTY MARKER, DELIBERATELY. A native-subnetwork tx with an EMPTY
// payload hits the vendored consensus copy's documented divergence from official
// consensus (covex-vendored-payload-divergence): the vendored sighash the TxScriptEngine
// validates against would then differ from what the wallet signed, and a correct
// signature would be REJECTED inside the engine. Carrying the marker payload keeps
// vendored == official for this shape, which is exactly why the box kit's proven mainnet
// hashlock round-trip uses a marker payload too. So this module's spends are gradable by
// the vendored TxScriptEngine with no wasm - see backend/src/wallet_covenant_fixture.rs.

import { assertOpcodeOperation } from '../../lib/opcodePolicy.js';
import { schnorr } from '@noble/curves/secp256k1';
import { calcTxSighashHex, outputScriptForAddress } from '../../lib/redeemer/spendSighash.js';
import { assertReviewAllowsSign, reviewBuiltTransaction } from './txReview.js';
import {
  buildSatisfier, pushData, hexToBytes, bytesToHex, sigOpCount, assertSignerForBranch,
} from '../../lib/redeemer/covenantRedeemer.js';

// The marker every wallet-built covenant spend carries in its payload. ASCII, stable,
// and identifiable on-chain (the same role the kit's marker plays), while keeping the
// native+non-empty payload rule that makes the digest unambiguous.
export const COVENANT_SPEND_PAYLOAD = new TextEncoder().encode('covex-wallet-covenant-spend');
const COVENANT_SPEND_PAYLOAD_HEX = bytesToHex(COVENANT_SPEND_PAYLOAD);

const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');

function toSompi(value, field) {
  let v;
  try { v = typeof value === 'bigint' ? value : BigInt(String(value ?? '').trim()); }
  catch { throw new Error(`${field} is not an integer sompi amount.`); }
  if (v < 0n) throw new Error(`${field} is negative.`);
  return v;
}

/** The P2SH script pubkey for a redeem script: OpBlake2b <32> OpEqual, i.e. aa20<hash>87.
 *  Pure; the hash is blake2b-256 of the redeem, via @noble/hashes (already a dep). */
export function p2shScriptHex(redeemBytes, blake2b256) {
  const h = blake2b256(redeemBytes);
  return `aa20${toHex(h)}87`;
}

/**
 * Build and sign a covenant P2SH spend. ONE spend of one-or-more UTXOs locked at the same
 * redeem's P2SH, to ONE output. Returns a broadcast-ready restTransaction plus the
 * per-input sighashes (so a caller can independently re-verify before broadcast).
 *
 * @param {object} p
 * @param {string} p.redeemHex          - the covenant redeem script hex
 * @param {Array<{txid:string,index:number,amountSompi:bigint|string}>} p.utxos - P2SH UTXOs
 * @param {string} p.toAddress          - destination (decoded + validated by spendSighash)
 * @param {bigint|string} p.amountSompi - the sole output value (caller computes input - fee)
 * @param {string} p.kind               - covenant kind (e.g. 'hashlock', 'singlesig')
 * @param {string} [p.branch]           - branch label for branchy kinds
 * @param {Uint8Array} [p.preimage]     - preimage bytes for hashlock/htlc claim
 * @param {number} [p.lockTime=0]
 * @param {number} [p.sequence=0]
 * @param {(input:Uint8Array)=>Uint8Array} p.blake2b256 - injected hash (keeps this pure)
 * @param {Uint8Array} p.privateKey     - the wallet key that satisfies the branch's OpCheckSig
 * @param {object} [p.satisfierExtra]   - extra buildSatisfier args (multisig sigs, etc.)
 * @returns {{ restTransaction: object, sighashes: string[], sigScripts: string[] }}
 */
export function buildAndSignCovenantSpend(p) {
  const redeem = hexToBytes(p.redeemHex);
  if (redeem.length === 0) throw new Error('redeemHex is empty.');
  assertOpcodeOperation(p.redeemHex, {network:'mainnet', operation:'spend'});
  if (!(p.privateKey instanceof Uint8Array) || p.privateKey.length !== 32) {
    throw new Error('privateKey must be 32 raw bytes.');
  }
  if (typeof p.blake2b256 !== 'function') {
    throw new Error('blake2b256 must be injected (keeps this module pure and testable).');
  }
  const amount = toSompi(p.amountSompi, 'amountSompi');
  if (amount <= 0n) throw new Error('amountSompi must be positive.');
  const lockTime = BigInt(p.lockTime ?? 0);
  const sequence = BigInt(p.sequence ?? 0);

  // TIME-LOCKED KINDS NEED THEIR TIME (hostile-critic P2): a CLTV claim without a lockTime
  // and a CSV claim without a sequence commit 0 and the node rejects them. Refuse to build
  // one rather than sign a doomed claim that burns the fee. Not fail-safe silence: a loud
  // refusal so the caller supplies the maturity value.
  if (p.kind === 'timelock' && lockTime <= 0n) {
    throw new Error('A CLTV timelock claim needs the lockTime the covenant matures at.');
  }
  if (p.kind === 'rcsv' && sequence <= 0n) {
    throw new Error('A CSV relative-timelock claim needs the sequence the covenant matures at.');
  }

  // THE WALLET MUST ACTUALLY BE ABLE TO CLAIM THIS BRANCH (hostile-critic P2): the redeem
  // pins the x-only key its OpCheckSig verifies. If that is not the wallet's key, the
  // signature will be valid but the on-chain OpCheckSig fails, so the claim is doomed. Refuse
  // BEFORE signing, with the repo's own key-vs-branch guard, instead of broadcasting a burn.
  const signerXonly = toHex(schnorr.getPublicKey(p.privateKey));
  assertSignerForBranch(p.redeemHex, p.kind, p.branch, signerXonly);

  const ops = sigOpCount(p.kind, p.satisfierExtra || {});
  const prevSpkHex = p2shScriptHex(redeem, p.blake2b256);
  const out = outputScriptForAddress(p.toAddress);

  if (!Array.isArray(p.utxos) || p.utxos.length === 0) {
    throw new Error('No P2SH UTXOs to spend.');
  }
  const inputs = p.utxos.map((u, i) => {
    const txid = String(u.txid || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error(`UTXO ${i}: txid must be 64 hex chars.`);
    const index = Number(u.index);
    if (!Number.isInteger(index) || index < 0) throw new Error(`UTXO ${i}: bad index.`);
    return {
      transactionId: txid,
      index,
      amountSompi: toSompi(u.amountSompi, `UTXO ${i} amountSompi`),
      sequence,
      sigOpCount: ops,
      prevSpkVersion: 0,
      prevSpkHex,
    };
  });

  const outputs = [{ valueSompi: amount, version: out.version, scriptHex: out.scriptHex, address: p.toAddress }];
  const totalIn = inputs.reduce((sum, row) => sum + row.amountSompi, 0n);
  if (totalIn < amount) throw new Error('Covenant spend outputs exceed inputs.');
  assertReviewAllowsSign(reviewBuiltTransaction({
    inputs,
    outputs,
    feeSompi: totalIn - amount,
    foldedDustSompi: 0n,
    lockTime,
  }, {
    network: 'mainnet',
    amountSompi: amount,
    toAddress: p.toAddress,
    feeSompi: totalIn - amount,
  }, 'Sign this covenant spend'));

  // Per-input BIP340 sighash over the marker-payload covenant-spend shape, then sign, then
  // assemble the satisfier for the chosen branch and frame it as satisfier || push(redeem).
  //
  // MULTI-INPUT USES THE GENERAL CALCULATOR. Each input's digest commits the prevOutputs /
  // sequences / sigOpCounts sub-hashes over EVERY input, exactly as the node does. The
  // first cut looped the SINGLE-input calcSpendSighashHex, which hashes those over one
  // input only - correct for a lone UTXO, silently wrong for 2+, so every signature on a
  // multi-UTXO covenant claim was over the wrong digest and the node would reject the whole
  // claim (the hostile-critic P1; a doomed money path in a timed claim window). calcTxSighashHex
  // is the same construction deployPlanSighashes already uses for multi-input deploys.
  const txInputsForSighash = inputs.map((inp) => ({
    transactionId: inp.transactionId,
    index: inp.index,
    amountSompi: inp.amountSompi,
    sequence,
    sigOpCount: ops,
    prevSpkVersion: 0,
    prevSpkHex,
  }));
  const txOutputsForSighash = outputs.map((o) => ({
    valueSompi: o.valueSompi,
    scriptVersion: o.version,
    scriptHex: o.scriptHex,
  }));
  const sighashes = [];
  const sigScripts = [];

  for (let i = 0; i < inputs.length; i++) {
    const sighashHex = calcTxSighashHex({
      version: 0,
      inputs: txInputsForSighash,
      outputs: txOutputsForSighash,
      lockTime,
      payloadHex: COVENANT_SPEND_PAYLOAD_HEX,
      inputIndex: i,
    });
    const sig = schnorr.sign(sighashHex, p.privateKey);
    // Self-verify the signature over the digest we signed. This proves the signature is
    // well-formed; it is NOT proof the on-chain OpCheckSig will accept it - that is what the
    // assertSignerForBranch guard above proves, by refusing a redeem the wallet's key does
    // not satisfy before we ever get here.
    if (!schnorr.verify(sig, sighashHex, signerXonly)) {
      throw new Error(`Covenant signature ${i} failed self-verification; refusing to broadcast.`);
    }
    // buildSatisfier takes the RAW 64-byte signature as `sig65` and frames it with push65
    // itself (the name is the wire form it produces, not the input length). It frames
    // preimage/selectors per kind too. Everything beyond the signature comes from p.
    const satisfier = buildSatisfier({
      kind: p.kind,
      branch: p.branch,
      sig65: sig,
      preimageBytes: p.preimage,
      ...(p.satisfierExtra || {}),
    });
    const sigScript = new Uint8Array([...satisfier, ...pushData(redeem)]);
    sighashes.push(sighashHex);
    sigScripts.push(toHex(sigScript));
  }

  return {
    sighashes,
    sigScripts,
    restTransaction: {
      transaction: {
        version: 0,
        inputs: inputs.map((inp, i) => ({
          previousOutpoint: { transactionId: inp.transactionId, index: inp.index },
          signatureScript: sigScripts[i],
          sequence: Number(sequence),
          sigOpCount: ops,
        })),
        outputs: outputs.map((o) => ({
          amount: o.valueSompi.toString(),
          scriptPublicKey: { version: o.version, scriptPublicKey: o.scriptHex },
        })),
        lockTime: Number(lockTime),
        subnetworkId: '0000000000000000000000000000000000000000',
        payload: COVENANT_SPEND_PAYLOAD_HEX,
      },
      allowOrphan: false,
    },
  };
}
