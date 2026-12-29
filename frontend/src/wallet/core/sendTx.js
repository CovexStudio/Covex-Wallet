// sendTx.js - Covex Wallet core: build and sign a plain P2PK send transaction.
//
// PLAIN SENDS ARE FREE FOREVER (plan section 3): this module adds no fee output, no
// treasury output, nothing beyond recipient + change. It exists so the wallet can move
// the user's own money with code the repo's own oracles grade.
//
// THE SIGHASH IS NOT COMPUTED HERE. It comes from calcTxSighashHex in
// lib/redeemer/spendSighash.js - the one general implementation, already pinned
// byte-for-byte against the vendored Rust consensus golden AND the real wasm signer.
// Duplicating it here would create the exact two-implementations drift this repo bans
// on money paths. The signature script framing ([0x41, sig64, 0x01]) mirrors
// covenantRedeemer.js's documented canonical shape for the same reason.
//
// EVERY AMOUNT IS A BIGINT INTERNALLY and a decimal STRING in JSON, per the
// kaspaPublicApi.js precision rule: a u64 above 2^53 through Number() has already been
// rounded, and a rounded amount signs for value the coin does not hold.
//
// CONSENSUS ORACLE: tests/fixtures/wallet-core-send.json is built by THIS module
// (deterministic fixture: fixed test entropy, fixed fake UTXOs) and verified by
// backend/src/wallet_send_fixture.rs, which recomputes the sighash with the vendored
// calc_schnorr_signature_hash and executes every input through kaspa-txscript's
// TxScriptEngine - accept for the real signature, reject for a forged one.

import { schnorr } from '@noble/curves/secp256k1';
import { calcTxSighashHex, outputScriptForAddress } from '../../lib/redeemer/spendSighash.js';
import { decodeKaspaAddress, ADDRESS_VERSION } from '../../lib/multiparty/kaspaAddress.js';
import { sendFeeSompi, KIP22_SIGSCRIPT_BYTES, P2PK_SIGSCRIPT_BYTES, quoteWalletFee, enforceWalletFee } from './feeMass.js';
import { assertReviewAllowsSign, reviewBuiltTransaction } from './txReview.js';
import { kip22ScriptPublicKeyHex, kip22SignatureScriptHex } from './kip22.js';

export const SOMPI_PER_KAS = 100000000n;

/** Change below this folds into the fee instead of minting a micro-UTXO. POLICY, not
 * consensus: KIP-9 storage mass makes tiny outputs disproportionately expensive to
 *  spend later, so leaving them behind quietly costs the user more than the dust. */
export const CHANGE_DUST_SOMPI = 3000000n; //  was 10000; smaller change is refused by the node (KIP-9 storage mass over 500000)

const toHex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

function toSompi(value, field) {
  if (!['bigint','number','string'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isSafeInteger(value)) || !/^-?\d{1,20}$/.test(String(value).trim())) {
    throw new Error(`${field} must be an exact integer sompi amount.`);
  }
  let v;
  try {
    v = typeof value === 'bigint' ? value : BigInt(String(value ?? '').trim());
  } catch {
    throw new Error(`${field} is not an integer sompi amount.`);
  }
  if (v < 0n) throw new Error(`${field} is negative.`);
  if (v > 0xffffffffffffffffn) throw new Error(`${field} exceeds the supported sompi range.`);
  return v;
}

/* * PAYMENT NOTE. An optional short ASCII note the wallet writes into the
 * transaction payload, e.g. `covex:tier:v1:BUILDER:kaspa:q...` so Covex credits a tier to the
 *  named address. Native transactions may carry arbitrary payload bytes since Crescendo
 *  (KIP-14); the sighash commits to it (spendSighash payload rule) and so does the txid
 *  (broadcast.js transactionIdFor). This wallet caps a note at MAX_SEND_NOTE_BYTES printable
 * ASCII characters: far below the 100 KB standard size, so the fee rises only by its bytes.
 * No note: the payload stays empty and the transaction is byte identical to before. */
export const MAX_SEND_NOTE_BYTES = 200;

export function normalizeSendNote(raw) {
  if (raw === undefined || raw === null) return '';
  const note = String(raw).trim();
  if (!note) return '';
  if (note.length > MAX_SEND_NOTE_BYTES) {
    throw new Error(`A payment note can be at most ${MAX_SEND_NOTE_BYTES} characters.`);
  }
  if (!/^[\x20-\x7e]+$/.test(note)) {
    throw new Error('A payment note must be plain printable ASCII.');
  }
  return note;
}

export function sendNotePayloadHex(raw) {
  const note = normalizeSendNote(raw);
  return toHex(new TextEncoder().encode(note));
}

/** The sender's own previous script pubkey: P2PK of the x-only key, `20<x>ac`. */
export function p2pkScriptHex(xonlyHex) {
  const x = String(xonlyHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(x)) throw new Error('sender x-only pubkey must be 64 hex chars');
  return `20${x}ac`;
}

/** A recipient must be a real, checksum-valid mainnet address of a kind this wallet can
 * pay: PubKey (schnorr), ECDSA, or P2SH. decodeKaspaAddress rejects everything else. */
function assertPayableAddress(address, label) {
  const { version } = decodeKaspaAddress(address);
  if (![ADDRESS_VERSION.PUBKEY, ADDRESS_VERSION.PUBKEY_ECDSA, ADDRESS_VERSION.SCRIPT_HASH].includes(version)) {
    throw new Error(`${label} address version ${version} is not payable by this wallet.`);
  }
}

/**
 * Build an UNSIGNED send transaction: select UTXOs, form outputs, compute the sighash
 * for every input. Selection is largest-first (fewest inputs, lowest mass).
 *
 * @param {object} p
 * @param {Array<{txid:string,index:number,amountSompi:bigint|string,daaScore?:string}>} p.utxos
 *        - the sender's spendable UTXOs (kaspaPublicApi.js normalized shape)
 * @param {string} p.toAddress - recipient (validated, checksummed, mainnet)
 * @param {bigint|string} p.amountSompi - what the recipient receives, exactly
 * @param {bigint|string} p.feeSompi - the network fee the sender pays
 * @param {string} p.changeAddress - where the remainder returns (the sender's own)
 * @param {string} p.senderXonlyHex - the key every selected UTXO is locked to
 * @returns {{ inputs: Array, outputs: Array, sighashes: string[], changeSompi: bigint,
 * totalInSompi: bigint, feeSompi: bigint, foldedDustSompi: bigint }}
 */
export function buildSendTransaction(p) {
  const amount = toSompi(p.amountSompi, 'amountSompi');
  const fee = toSompi(p.feeSompi, 'feeSompi');
  const note = normalizeSendNote(p.note);
  const payloadHex = sendNotePayloadHex(note);
  if (amount <= 0n) throw new Error('amountSompi must be positive.');
  if (fee <= 0n) throw new Error('feeSompi must be positive (the node refuses zero-fee transactions).');
  assertPayableAddress(p.toAddress, 'Recipient');
  assertPayableAddress(p.changeAddress, 'Change');
  const defaultPrevSpkHex = p2pkScriptHex(p.senderXonlyHex);

  if (!Array.isArray(p.utxos) || p.utxos.length === 0) {
    throw new Error('No spendable UTXOs: the wallet has no funds to send.');
  }
  const pool = p.utxos
    .map((u, i) => {
      const txid = String(u.txid || '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error(`UTXO ${i}: txid must be 64 hex chars.`);
      const index = Number(u.index);
      if (!['bigint','number','string'].includes(typeof u.index) || !/^\d+$/.test(String(u.index)) ||
          !Number.isInteger(index) || index < 0 || index > 0xffffffff) {
        throw new Error(`UTXO ${i}: index must be a uint32 integer.`);
      }
      const scriptKind = u.scriptKind === 'kip22' ? 'kip22' : 'p2pk';
      const xonlyHex = String(u.xonlyHex || p.senderXonlyHex || '').trim().toLowerCase();
      const prevSpkHex = scriptKind === 'kip22'
        ? String(u.prevSpkHex || kip22ScriptPublicKeyHex(xonlyHex)).toLowerCase()
        : String(u.prevSpkHex || defaultPrevSpkHex).toLowerCase();
      const redeemHex = scriptKind === 'kip22'
        ? String(u.redeemHex || `20${xonlyHex}ac`).toLowerCase()
        : null;
      if (scriptKind === 'kip22' && !/^aa20[0-9a-f]{64}87$/.test(prevSpkHex)) {
        throw new Error(`UTXO ${i}: KIP-22 input is not a P2SH script pubkey.`);
      }
      return {
        txid,
        index,
        amount: toSompi(u.amountSompi, `UTXO ${i} amountSompi`),
        scriptKind,
        prevSpkHex,
        redeemHex,
        xonlyHex,
      };
    })
    .sort((a, b) => {
      if (a.amount !== b.amount) return a.amount > b.amount ? -1 : 1;
      const txOrder = a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0;
      return txOrder || a.index - b.index;
    });
  const outpoints = new Set();
  for (const utxo of pool) {
    const outpoint = `${utxo.txid}:${utxo.index}`;
    if (outpoints.has(outpoint)) throw new Error(`Duplicate UTXO outpoint ${outpoint}.`);
    outpoints.add(outpoint);
  }

  const need = amount + fee;
  const selected = [];
  let totalIn = 0n;
  for (const u of pool) {
    if (totalIn >= need) break;
    selected.push(u);
    totalIn += u.amount;
  }
  // a change coin under about 0.03 KAS breaks the node's KIP-9 storage mass
  // limit, so the whole send is refused. Take one more coin while one is left so the change is
  // a normal size; the fold below only applies when the wallet is being emptied.
  for (const u of pool) {
    const left = totalIn - need;
    if (left <= 0n || left >= CHANGE_DUST_SOMPI) break;
    if (selected.includes(u)) continue;
    // Only a coin that lifts the change clear of the floor, input fee included, is worth adding.
    if (left + u.amount < CHANGE_DUST_SOMPI + 500000n) continue;
    selected.push(u);
    totalIn += u.amount;
  }
  if (totalIn < need) {
    throw new Error(
      `Insufficient funds: need ${need} sompi (amount + fee), have ${totalIn} sompi spendable.`,
    );
  }

  if (totalIn > 0xffffffffffffffffn) throw new Error('Total payment inputs exceed the supported sompi range.');
  let change = totalIn - need;
  let foldedDust = 0n;
  if (change > 0n && change < CHANGE_DUST_SOMPI) {
    foldedDust = change; // absorbed into the fee; disclosed in the summary, never silent
    change = 0n;
  }

  const outputs = [
    { valueSompi: amount, ...outputScriptForAddress(p.toAddress), address: p.toAddress },
  ];
  if (change > 0n) {
    outputs.push({ valueSompi: change, ...outputScriptForAddress(p.changeAddress), address: p.changeAddress });
  }

  const inputs = selected.map((u) => ({
    transactionId: u.txid,
    index: u.index,
    amountSompi: u.amount,
    sequence: 0n,
    sigOpCount: 1,
    prevSpkVersion: 0,
    prevSpkHex: u.prevSpkHex,
    scriptKind: u.scriptKind,
    redeemHex: u.redeemHex,
    xonlyHex: u.xonlyHex,
  }));

  const sighashes = signingDigests({inputs,outputs,payloadHex});

  return {
    inputs,
    outputs,
    sighashes,
    changeSompi: change,
    totalInSompi: totalIn,
    feeSompi: fee,
    foldedDustSompi: foldedDust,
    ...(payloadHex ? { note, payloadHex } : {}),
  };
}

function signingDigests({ inputs, outputs, payloadHex }) {
  return inputs.map((_, i) =>
    calcTxSighashHex({
      version: 0,
      inputs,
      outputs: outputs.map((o) => ({ valueSompi: o.valueSompi, scriptVersion: o.version, scriptHex: o.scriptHex })),
      lockTime: 0n,
      ...(payloadHex ? { payloadHex } : {}),
      inputIndex: i,
    }),
  );
}

// Identifies the local v0 compute/transient estimator and safety margin.
// The actual fee and any folded dust remain distinct fields in the review.
export const SEND_FEE_POLICY = 'wallet-v0-compute-transient-1';
export function sendFeeQuote(built, finalInputs) {
  return enforceWalletFee(quoteWalletFee({
    version:0, payloadLen:(built.payloadHex || '').length / 2,
    inputs:built.inputs.map((i,n) => ({
      value:i.amountSompi, scriptLen:i.prevSpkHex.length / 2, sigOps:i.sigOpCount,
      sigScriptLen:finalInputs ? finalInputs[n].signatureScript.length / 2 :
        (i.scriptKind === 'kip22' ? KIP22_SIGSCRIPT_BYTES : P2PK_SIGSCRIPT_BYTES),
    })),
    outputs:built.outputs.map(o => ({value:o.valueSompi, scriptLen:o.scriptHex.length / 2, covenant:o.covenant})),
  }));
}
function checkedSend(built) {
  return { ...built, feePolicy:SEND_FEE_POLICY, feeQuote:sendFeeQuote(built) };
}
function requiredSendFee({inputs, outputs, payloadHex}) {
  return sendFeeSompi(inputs.length, outputs.length,
    inputs.map(input => input.scriptKind || 'p2pk'), (payloadHex || '').length / 2,
    outputs.map(output => output.scriptHex.length / 2));
}

/**
 * Select inputs and price the send as one deterministic fixed-point plan. Starting from
 * the one-input fee, the builder selects the coins required for amount + fee; the fee is
 * then recomputed for exactly that selected count. Repeating converges because both the
 * UTXO pool and the fee schedule are finite and monotonic.
 *
 * Callers use this when they do not have an externally fixed fee. The returned object is
 * the complete transaction plan used for both review and signing.
 */
export function planSendTransaction(p) {
  const poolLength = Array.isArray(p?.utxos) ? p.utxos.length : 0;
  // Begin with the smallest relayable shape so an exact spend that can afford a
  // one-output transaction is not rejected before the planner can discover it.
  const payloadLen = sendNotePayloadHex(p?.note).length / 2;
  let fee = sendFeeSompi(1, 1, null, payloadLen);
  const visited = new Set();
  let previousBuilt = null;
  for (let attempt = 0; attempt < poolLength * 2 + 4; attempt += 1) {
    let built;
    try {
      built = buildSendTransaction({ ...p, feeSompi: fee });
    } catch (error) {
      // At the change-output boundary, the one-output fee can leave enough for a change
      // output while the higher two-output fee exceeds the wallet's complete balance. The
      // transaction is still relay-safe if that remainder becomes an explicitly shown fee.
      // Reaching Insufficient funds means the higher-fee pass already exhausted the entire
      // pool, even if the previous lower-fee selection did not need its smallest coins.
      if (previousBuilt?.outputs.length === 2 && /Insufficient funds/.test(String(error?.message || error))) {
        const amount = previousBuilt.outputs[0].valueSompi;
        const boundaryFee = previousBuilt.totalInSompi - amount;
        const boundary = buildSendTransaction({ ...p, feeSompi: boundaryFee });
        const required = requiredSendFee(boundary);
        if (boundary.outputs.length === 1 && boundaryFee >= required) return checkedSend(boundary);
      }
      throw error;
    }
    const selectedFee = requiredSendFee(built);
    // A fee chosen for the previous, larger shape remains safe when it removes the change
    // output. Returning it breaks the otherwise unavoidable 1-output/2-output oscillation.
    if (selectedFee <= fee) return checkedSend(built);
    const state = `${built.inputs.length}:${built.outputs.length}:${fee}`;
    if (visited.has(state)) {
      // A boundary within CHANGE_DUST_SOMPI can alternate between a one-output exact
      // spend and a two-output change spend. Use the higher observed requirement. It is
      // relay-safe and the builder discloses any folded remainder as fee.
      let conservativeFee = selectedFee > fee ? selectedFee : fee;
      for (let guard = 0; guard < poolLength + 2; guard += 1) {
        const conservative = buildSendTransaction({ ...p, feeSompi: conservativeFee });
        const required = requiredSendFee(conservative);
        if (conservativeFee >= required) return checkedSend(conservative);
        conservativeFee = required;
      }
      throw new Error('Could not produce a relay-safe send plan at the change boundary.');
    }
    visited.add(state);
    previousBuilt = built;
    fee = selectedFee;
  }
  throw new Error('Could not stabilize send input selection and network fee.');
}

function signerBag(keyMaterial) {
  if (keyMaterial instanceof Uint8Array) {
    if (keyMaterial.length !== 32) throw new Error('privateKey must be 32 raw bytes.');
    return { p2pk: keyMaterial };
  }
  const p2pk = keyMaterial?.p2pk;
  if (!(p2pk instanceof Uint8Array) || p2pk.length !== 32) {
    throw new Error('privateKey must be 32 raw bytes.');
  }
  const kip22 = keyMaterial?.kip22;
  if (kip22 != null && (!(kip22 instanceof Uint8Array) || kip22.length !== 32)) {
    throw new Error('KIP-22 privateKey must be 32 raw bytes.');
  }
  return { p2pk, kip22: kip22 || null };
}

function keyForInput(inp, keys) {
  if ((inp.scriptKind || 'p2pk') === 'kip22') {
    if (!keys.kip22) throw new Error('Refusing to sign: a KIP-22 input has no matching key.');
    return keys.kip22;
  }
  return keys.p2pk;
}

/**
 * Sign a built transaction. P2PK inputs use push65(sig). KIP-22 P2SH inputs use
 * push65(sig) || push(<P> OP_CHECKSIG).
 *
 * @param {ReturnType<buildSendTransaction>} built
 * @param {Uint8Array|{p2pk:Uint8Array, kip22?:Uint8Array}} keyMaterial
 * @returns {{ restTransaction: object, signatureScripts: string[] }}
 */
export function signSendTransaction(built, keyMaterial, intended) {
  const review = reviewBuiltTransaction(built, intended || {
    network: 'mainnet',
    amountSompi: built?.outputs?.[0]?.valueSompi,
    feeSompi: built?.feeSompi,
    toAddress: built?.outputs?.[0]?.address,
    changeAddress: built?.outputs?.[1]?.address,
  }, 'Sign this Covex Wallet send');
  assertReviewAllowsSign(review);
  if (built.feeQuote && JSON.stringify(sendFeeQuote(built)) !== JSON.stringify(built.feeQuote)) {
    throw new Error('The fee quote changed. Review the rebuilt transaction.');
  }
  const fresh = signingDigests(built);
  if (fresh.length !== built.sighashes.length || fresh.some((digest,i) => digest !== built.sighashes[i])) {
    throw new Error('Payment digests changed. Review the rebuilt transaction before signing.');
  }
  const keys = signerBag(keyMaterial);
  for (const [i, inp] of built.inputs.entries()) {
    const key = keyForInput(inp, keys);
    const xonly = toHex(schnorr.getPublicKey(key));
    const expectedSpk = (inp.scriptKind || 'p2pk') === 'kip22'
      ? kip22ScriptPublicKeyHex(xonly)
      : p2pkScriptHex(xonly);
    if (inp.prevSpkHex !== expectedSpk) {
      throw new Error(`Refusing to sign: input ${i} is not locked to this key.`);
    }
  }
  const signatureScripts = built.sighashes.map((sighashHex, i) => {
    const inp = built.inputs[i];
    const key = keyForInput(inp, keys);
    const xonly = toHex(schnorr.getPublicKey(key));
    const sig = schnorr.sign(sighashHex, key);
    if (!schnorr.verify(sig, sighashHex, xonly)) {
      throw new Error(`Signature ${i} failed self-verification; refusing to broadcast.`);
    }
    if ((inp.scriptKind || 'p2pk') === 'kip22') {
      return kip22SignatureScriptHex(toHex(sig), inp.redeemHex);
    }
    return `41${toHex(sig)}01`;
  });

  const signed = {
    signatureScripts,
    restTransaction: {
      transaction: {
        version: 0,
        inputs: built.inputs.map((inp, i) => ({
          previousOutpoint: { transactionId: inp.transactionId, index: inp.index },
          signatureScript: signatureScripts[i],
          sequence: 0,
          sigOpCount: 1,
        })),
        outputs: built.outputs.map((o) => ({
          amount: o.valueSompi.toString(),
          scriptPublicKey: { version: o.version, scriptPublicKey: o.scriptHex },
        })),
        lockTime: 0,
        subnetworkId: '0000000000000000000000000000000000000000',
        ...(built.payloadHex ? { payload: built.payloadHex } : {}),
      },
      allowOrphan: false,
    },
  };
  assertFinalSendShape(built, signed.restTransaction);
  return signed;
}

// Never repair a changed or larger signed transaction automatically. Its
// sender must see a new review, fee and consent before any submission.
export function assertFinalSendShape(built, body) {
  const tx = body?.transaction;
  if (tx?.version !== 0 || Object.keys(body).some(k => !['transaction','allowOrphan'].includes(k)) ||
      !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs) || tx.lockTime !== 0 || tx.subnetworkId !== '00'.repeat(20) ||
      tx.payload !== built.payloadHex || tx.inputs?.length !== built.inputs.length ||
      Object.keys(tx).some(k => !['version','inputs','outputs','lockTime','subnetworkId','payload'].includes(k)) ||
      tx.outputs?.length !== built.outputs.length || body.allowOrphan !== false) {
    throw new Error('Payment structure changed. Review the transaction again.');
  }
  for (const [i,input] of tx.inputs.entries()) {
    const source = built.inputs[i];
    const budget = source.scriptKind === 'kip22' ? KIP22_SIGSCRIPT_BYTES : P2PK_SIGSCRIPT_BYTES;
    if (source.transactionId !== input?.previousOutpoint?.transactionId || source.index !== input.previousOutpoint.index ||
        Object.keys(input.previousOutpoint).some(k => !['transactionId','index'].includes(k)) ||
        input.sequence !== 0 || input.sigOpCount !== 1 || typeof input.signatureScript !== 'string' ||
        input.signatureScript.length !== Number(budget)*2 || !/^41[0-9a-f]{128}01/.test(input.signatureScript) ||
        Object.keys(input).some(k => !['previousOutpoint','signatureScript','sequence','sigOpCount'].includes(k)) ||
        (source.scriptKind === 'kip22' && input.signatureScript.slice(132) !== '22' + source.redeemHex)) {
      throw new Error('An input or witness differs from the quote. Review the payment again.');
    }
  }
  let total = 0n;
  for (const [i,output] of tx.outputs.entries()) {
    const planned = built.outputs[i];
    if (output?.amount !== planned.valueSompi.toString() || output.scriptPublicKey?.version !== planned.version ||
        output.scriptPublicKey.scriptPublicKey !== planned.scriptHex ||
        Object.keys(output).some(k => !['amount','scriptPublicKey'].includes(k)) ||
        Object.keys(output.scriptPublicKey).some(k => !['version','scriptPublicKey'].includes(k))) {
      throw new Error('An amount or destination changed. Review the payment again.');
    }
    total += planned.valueSompi;
  }
  const paidFee = built.inputs.reduce((amount,input) => amount + input.amountSompi,0n) - total;
  if (paidFee !== built.feeSompi + built.foldedDustSompi ||
      (built.feeQuote && JSON.stringify(sendFeeQuote(built,tx.inputs)) !== JSON.stringify(built.feeQuote)) ||
      (built.feePolicy && (built.feePolicy !== SEND_FEE_POLICY || paidFee < requiredSendFee(built)))) {
    throw new Error('The fee no longer matches the review. Build a fresh quote.');
  }
}
