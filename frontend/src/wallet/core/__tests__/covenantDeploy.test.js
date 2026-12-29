// covenantDeploy.test.js - the wallet builds a covenant deploy correctly and fail-closed.
// The consensus proof (the engine accepts the deploy's signature, rejects a forged one) is
// backend/src/wallet_deploy_fixture.rs against a committed fixture.

import { describe, it, expect } from 'vitest';
import { blake2b } from '@noble/hashes/blake2b';
import { schnorr } from '@noble/curves/secp256k1';
import { buildAndSignCovenantDeploy, covenantAddressFromRedeem, DEPLOY_CHANGE_DUST_SOMPI } from '../covenantDeploy.js';
import { deriveReceiveKey, mnemonicSeed, entropyMnemonic } from '../derivation.js';
import { expectedP2shScriptHex } from '../../../lib/redeemer/covenantRedeemer.js';
import { encodeKaspaAddress, ADDRESS_VERSION } from '../../../lib/multiparty/kaspaAddress.js';

const b2 = (b) => blake2b(b, { dkLen: 32 });
const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => Uint8Array.from(h.match(/.{2}/g).map((b) => parseInt(b, 16)));
const encodeP2sh = (hashHex) => encodeKaspaAddress(fromHex(hashHex), { version: ADDRESS_VERSION.SCRIPT_HASH });

const seed = mnemonicSeed(entropyMnemonic(new Uint8Array(16)));
const deployer = deriveReceiveKey(seed, 0);

// A singlesig covenant to deploy: OpData32 <xonly> OpCheckSig. (Any redeem works; the deploy
// only locks the stake to its P2SH - it does not run the redeem.)
const REDEEM_HEX = `20${deployer.xonlyHex}ac`;
const UTXOS = [{ txid: 'cc'.repeat(32), index: 0, amountSompi: '200000000' }]; // 2 KAS

const base = () => ({
  redeemHex: REDEEM_HEX, utxos: UTXOS, stakeSompi: '100000000', feeSompi: '10000', privateKey: deployer.privateKey,
});

describe('buildAndSignCovenantDeploy', () => {
  it('locks the stake to the P2SH of the redeem, and only that', () => {
    const { restTransaction, p2shScriptHex } = buildAndSignCovenantDeploy(base());
    const redeem = fromHex(REDEEM_HEX);
    expect(p2shScriptHex).toBe(expectedP2shScriptHex(redeem)); // aa20<blake2b(redeem)>87
    const outs = restTransaction.transaction.outputs;
    // Output 0 is the stake to the P2SH; output 1 is change to the deployer's own P2PK.
    expect(outs[0].amount).toBe('100000000');
    expect(outs[0].scriptPublicKey.scriptPublicKey).toBe(p2shScriptHex);
    expect(outs[1].scriptPublicKey.scriptPublicKey).toBe(`20${deployer.xonlyHex}ac`);
    expect(BigInt(outs[1].amount)).toBe(200000000n - 100000000n - 10000n);
  });

  it('carries the deploy commitment payload (aa20 + blake2b(redeem) + redeem)', () => {
    const { restTransaction } = buildAndSignCovenantDeploy(base());
    const redeem = fromHex(REDEEM_HEX);
    const expectedPayload = `aa20${toHex(b2(redeem))}${REDEEM_HEX}`;
    expect(restTransaction.transaction.payload).toBe(expectedPayload);
  });

  it('the deployer signatures verify against their own key over the deploy sighash', () => {
    const { restTransaction, sighashes } = buildAndSignCovenantDeploy(base());
    const script = restTransaction.transaction.inputs[0].signatureScript;
    expect(script).toMatch(/^41[0-9a-f]{128}01$/);
    const sig = script.slice(2, 130);
    expect(schnorr.verify(sig, sighashes[0], deployer.xonlyHex)).toBe(true);
  });

  it('covenantAddressFromRedeem shows the same P2SH address the stake is locked to', () => {
    const { p2shScriptHex } = buildAndSignCovenantDeploy(base());
    const addr = covenantAddressFromRedeem(REDEEM_HEX, encodeP2sh);
    expect(addr).toBe(encodeP2sh(p2shScriptHex.slice(4, 4 + 64)));
    expect(addr).toMatch(/^kaspa:p/); // version-8 P2SH addresses start with 'p'
  });

  it('folds sub-dust change into the fee and discloses it', () => {
    const total = 200000000n;
    const fee = 10000n;
    const stake = total - fee - (DEPLOY_CHANGE_DUST_SOMPI - 1n);
    const { restTransaction, foldedDustSompi } = buildAndSignCovenantDeploy({ ...base(), stakeSompi: stake.toString(), feeSompi: fee.toString() });
    expect(restTransaction.transaction.outputs).toHaveLength(1); // no dust change output
    expect(foldedDustSompi).toBe((DEPLOY_CHANGE_DUST_SOMPI - 1n).toString());
  });

  it('fails closed on insufficient funds, empty redeem, zero fee, and bad key', () => {
    expect(() => buildAndSignCovenantDeploy({ ...base(), stakeSompi: '10000000000' })).toThrow(/Insufficient funds/);
    expect(() => buildAndSignCovenantDeploy({ ...base(), redeemHex: '' })).toThrow(/redeemHex is empty/);
    expect(() => buildAndSignCovenantDeploy({ ...base(), feeSompi: '0' })).toThrow(/fee/);
    expect(() => buildAndSignCovenantDeploy({ ...base(), privateKey: new Uint8Array(31) })).toThrow(/32 raw bytes/);
  });
});

it.each(['a6','db','dc','dd','e0','e1','e2','e3','e4','e5'])('blocks funding instruction %s before touching a signer', byte => {
  expect(()=>buildAndSignCovenantDeploy({redeemHex:byte})).toThrow(/unsupported kaspa opcode/i);
  expect(()=>buildAndSignCovenantDeploy({redeemHex:'01'+byte})).toThrow(/privateKey/);
});
