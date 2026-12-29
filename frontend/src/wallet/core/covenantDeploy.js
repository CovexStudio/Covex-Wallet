// covenantDeploy.js - Covex Wallet core: build and sign a covenant DEPLOY, purely.
//
// This is the PRO capability: create a covenant yourself, straight from the wallet. A deploy
// funds a P2SH(redeem) address from the deployer's own coins and commits the covenant in the
// transaction payload, so the network (and the Covex indexer) recognises it as a covenant that
// can later be redeemed. Its sibling covenantSpend.js does the claim side; together they are the
// round-trip the plan requires a wallet to guarantee before it charges for either.
//
// STRUCTURE. A deploy is, mechanically, a send from the deployer's normal P2PK coins to one
// special output plus change:
//   Output 0 = the STAKE, locked to expectedP2shScriptHex(redeem) = OpBlake2b <hash> OpEqual.
//              Derived from the redeem itself, never taken as an address, so funds cannot be
//              locked to a script that does not hash to the covenant the user chose.
//   Output 1 = CHANGE, back to the deployer's own P2PK, when above the dust fold.
//   Payload  = deployPayload(redeem) = aa20 + blake2b256(redeem) + redeem, the commitment the
//              indexer reads. It is NON-EMPTY, so the vendored sighash equals official consensus
//              (covex-vendored-payload-divergence bites only native+EMPTY), which is why the
//              vendored TxScriptEngine can grade a deploy with no wasm - see
//              backend/src/wallet_deploy_fixture.rs.
// The inputs are the deployer's own P2PK UTXOs (prev spk 20<xonly>ac), signed with the deployer
// key exactly like a plain send: sig script = push65(sig) = 0x41 || sig64 || 0x01.
//
// PURE JS, NO WASM (the noBareWasm sweep covers this file). Reuses the proven multi-input sighash
// (calcTxSighashHex) and the deploy commitment helpers (deployPayload, expectedP2shScriptHex).

import { assertOpcodeOperation } from '../../lib/opcodePolicy.js';
import { schnorr } from '@noble/curves/secp256k1';
import { calcTxSighashHex } from '../../lib/redeemer/spendSighash.js';
import { deployPayload, expectedP2shScriptHex, hexToBytes, bytesToHex } from '../../lib/redeemer/covenantRedeemer.js';
import { addressFromScriptHex, assertReviewAllowsSign, reviewBuiltTransaction } from './txReview.js';

/** Change below this folds into the fee instead of minting a dust UTXO (KIP-9 storage mass). */
export const DEPLOY_CHANGE_DUST_SOMPI = 3000000n; //  was 10000; smaller change is refused by the node (KIP-9 storage mass)

const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');

function toSompi(value, field) {
  let v;
  try { v = typeof value === 'bigint' ? value : BigInt(String(value ?? '').trim()); }
  catch { throw new Error(`${field} is not an integer sompi amount.`); }
  if (v < 0n) throw new Error(`${field} is negative.`);
  return v;
}

/** The mainnet P2SH address a redeem locks to - what the deployer confirms before funding it. */
export function covenantAddressFromRedeem(redeemHex, encodeP2sh) {
  const redeem = hexToBytes(redeemHex);
  if (redeem.length === 0) throw new Error('redeemHex is empty.');
  assertOpcodeOperation(redeemHex, {network:'mainnet', operation:'inspect'});
  const spkHex = expectedP2shScriptHex(redeem); // aa20<hash>87
  return encodeP2sh(spkHex.slice(4, 4 + 64));
}

/**
 * Build and sign a covenant deploy.
 *
 * @param {object} p
 * @param {string} p.redeemHex                - the covenant redeem script to lock the stake to
 * @param {Array<{txid:string,index:number,amountSompi:bigint|string}>} p.utxos - deployer P2PK UTXOs
 * @param {bigint|string} p.stakeSompi        - how much to lock into the covenant
 * @param {bigint|string} p.feeSompi          - the network fee
 * @param {Uint8Array} p.privateKey           - the deployer key (all inputs are the deployer's)
 * @returns {{ restTransaction: object, sighashes: string[], p2shScriptHex: string,
 * stakeSompi: string, changeSompi: string }}
 */
export function buildAndSignCovenantDeploy(p) {
  const redeem = hexToBytes(p.redeemHex);
  if (redeem.length === 0) throw new Error('redeemHex is empty.');
  assertOpcodeOperation(p.redeemHex, {network:'mainnet', operation:'fund'});
  if (!(p.privateKey instanceof Uint8Array) || p.privateKey.length !== 32) {
    throw new Error('privateKey must be 32 raw bytes.');
  }
  const stake = toSompi(p.stakeSompi, 'stakeSompi');
  const fee = toSompi(p.feeSompi, 'feeSompi');
  if (stake <= 0n) throw new Error('stakeSompi must be positive.');
  if (fee <= 0n) throw new Error('feeSompi must be positive (the node refuses zero-fee).');

  const xonly = toHex(schnorr.getPublicKey(p.privateKey));
  const deployerSpk = `20${xonly}ac`;
  const p2shScriptHex = expectedP2shScriptHex(redeem);
  const payloadHex = bytesToHex(deployPayload(redeem));

  if (!Array.isArray(p.utxos) || p.utxos.length === 0) {
    throw new Error('No deployer UTXOs: fund the wallet before deploying a covenant.');
  }
  const pool = p.utxos
    .map((u, i) => {
      const txid = String(u.txid || '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error(`UTXO ${i}: txid must be 64 hex chars.`);
      const index = Number(u.index);
      if (!Number.isInteger(index) || index < 0) throw new Error(`UTXO ${i}: bad index.`);
      return { txid, index, amount: toSompi(u.amountSompi, `UTXO ${i} amountSompi`) };
    })
    .sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount ? -1 : 1));

  const need = stake + fee;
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
    if (left <= 0n || left >= DEPLOY_CHANGE_DUST_SOMPI) break;
    if (selected.includes(u)) continue;
    // Only a coin that lifts the change clear of the floor, input fee included, is worth adding.
    if (left + u.amount < DEPLOY_CHANGE_DUST_SOMPI + 500000n) continue;
    selected.push(u);
    totalIn += u.amount;
  }
  if (totalIn < need) {
    throw new Error(`Insufficient funds: need ${need} sompi (stake + fee), have ${totalIn} sompi.`);
  }

  let change = totalIn - need;
  let foldedDust = 0n;
  if (change > 0n && change < DEPLOY_CHANGE_DUST_SOMPI) {
    foldedDust = change;
    change = 0n;
  }

  const outputs = [{ valueSompi: stake, version: 0, scriptHex: p2shScriptHex }];
  if (change > 0n) outputs.push({ valueSompi: change, version: 0, scriptHex: deployerSpk });

  const inputs = selected.map((u) => ({
    transactionId: u.txid,
    index: u.index,
    amountSompi: u.amount,
    sequence: 0n,
    sigOpCount: 1,
    prevSpkVersion: 0,
    prevSpkHex: deployerSpk,
  }));

  const reviewOutputs = outputs.map((o) => ({
    valueSompi: o.valueSompi,
    version: o.version,
    scriptHex: o.scriptHex,
    address: addressFromScriptHex(o.scriptHex),
  }));
  assertReviewAllowsSign(reviewBuiltTransaction({
    inputs,
    outputs: reviewOutputs,
    feeSompi: fee,
    foldedDustSompi: foldedDust,
    lockTime: 0n,
  }, {
    network: 'mainnet',
    amountSompi: stake,
    toAddress: reviewOutputs[0]?.address,
    changeAddress: reviewOutputs[1]?.address,
    feeSompi: fee,
  }, 'Sign this covenant deploy'));

  const sighashInputs = inputs.map((i) => ({
    transactionId: i.transactionId, index: i.index, amountSompi: i.amountSompi,
    sequence: 0n, sigOpCount: 1, prevSpkVersion: 0, prevSpkHex: deployerSpk,
  }));
  const sighashOutputs = outputs.map((o) => ({ valueSompi: o.valueSompi, scriptVersion: o.version, scriptHex: o.scriptHex }));

  const sighashes = [];
  const sigScripts = [];
  for (let i = 0; i < inputs.length; i++) {
    const sighashHex = calcTxSighashHex({
      version: 0, inputs: sighashInputs, outputs: sighashOutputs, lockTime: 0n, payloadHex, inputIndex: i,
    });
    const sig = schnorr.sign(sighashHex, p.privateKey);
    if (!schnorr.verify(sig, sighashHex, xonly)) {
      throw new Error(`Deploy signature ${i} failed self-verification; refusing to broadcast.`);
    }
    sighashes.push(sighashHex);
    sigScripts.push(`41${toHex(sig)}01`);
  }

  return {
    sighashes,
    p2shScriptHex,
    stakeSompi: stake.toString(),
    changeSompi: change.toString(),
    foldedDustSompi: foldedDust.toString(),
    restTransaction: {
      transaction: {
        version: 0,
        inputs: inputs.map((inp, i) => ({
          previousOutpoint: { transactionId: inp.transactionId, index: inp.index },
          signatureScript: sigScripts[i],
          sequence: 0,
          sigOpCount: 1,
        })),
        outputs: outputs.map((o) => ({
          amount: o.valueSompi.toString(),
          scriptPublicKey: { version: o.version, scriptPublicKey: o.scriptHex },
        })),
        lockTime: 0,
        subnetworkId: '0000000000000000000000000000000000000000',
        payload: payloadHex,
      },
      allowOrphan: false,
    },
  };
}
