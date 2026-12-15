// covenantSpend.test.js - the wallet's native covenant spend, structurally.
//
// This grades the pure builder: a hashlock claim assembles the exact satisfier the Rust
// builders emit (push65(sig) + pushData(preimage)), frames it as satisfier || push(redeem),
// carries the marker payload, and self-verifies its own signature. The CONSENSUS proof -
// that the vendored TxScriptEngine ACCEPTS this exact spend and REJECTS a forged one -
// is backend/src/wallet_covenant_fixture.rs against a committed fixture (increment 2).

import { describe, it, expect } from 'vitest';
import { blake2b } from '@noble/hashes/blake2b';
import { schnorr } from '@noble/curves/secp256k1';
import { buildAndSignCovenantSpend, p2shScriptHex, COVENANT_SPEND_PAYLOAD } from '../covenantSpend.js';
import { deriveReceiveKey, mnemonicSeed, entropyMnemonic } from '../derivation.js';

const blake2b256 = (b) => blake2b(b, { dkLen: 32 });
const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');

// The wallet key that satisfies the hashlock's OpCheckSig (the published test wallet).
const seed = mnemonicSeed(entropyMnemonic(new Uint8Array(16)));
const signer = deriveReceiveKey(seed, 0);
const SIGNER_XONLY = signer.xonlyHex;

// A hashlock redeem: OpBlake2b OpData32 <H> OpEqualVerify OpData32 <xonly> OpCheckSig.
// The claimant pushes the preimage; the script hashes it, checks it equals H, then checks
// the signature against the pinned key. H = blake2b256(preimage).
const PREIMAGE = new TextEncoder().encode('the covex wallet hashlock preimage, 32b+');
const H = toHex(blake2b256(PREIMAGE));
const REDEEM_HEX = `aa20${H}88` + `20${SIGNER_XONLY}ac`;

const UTXO = { txid: 'aa'.repeat(32), index: 0, amountSompi: '5000000' };
const DEST = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';

const baseParams = () => ({
  redeemHex: REDEEM_HEX,
  utxos: [UTXO],
  toAddress: DEST,
  amountSompi: '4990000', // input - fee
  kind: 'hashlock',
  preimage: PREIMAGE,
  blake2b256,
  privateKey: signer.privateKey,
});

describe('buildAndSignCovenantSpend (hashlock)', () => {
  it('the P2SH script pubkey is aa20<blake2b(redeem)>87', () => {
    const redeem = Uint8Array.from(REDEEM_HEX.match(/.{2}/g).map((b) => parseInt(b, 16)));
    expect(p2shScriptHex(redeem, blake2b256)).toBe(`aa20${toHex(blake2b256(redeem))}87`);
  });

  it('builds a spend whose sig script is push65(sig) + pushData(preimage) + push(redeem)', () => {
    const { sigScripts, sighashes } = buildAndSignCovenantSpend(baseParams());
    expect(sighashes).toHaveLength(1);
    expect(sighashes[0]).toMatch(/^[0-9a-f]{64}$/);
    const script = sigScripts[0];
    // push65: 0x41 + 64-byte sig + 0x01 sighashtype = 66 bytes = 132 hex.
    expect(script.slice(0, 2)).toBe('41');
    const sig = script.slice(2, 130);
    // sighashtype byte, then the preimage push: len(0x28 = 40) + preimage.
    expect(script.slice(130, 132)).toBe('01');
    expect(script.slice(132, 134)).toBe(PREIMAGE.length.toString(16).padStart(2, '0'));
    // The signature verifies against the sighash and the signer key.
    expect(schnorr.verify(sig, sighashes[0], SIGNER_XONLY)).toBe(true);
    // The redeem is pushed at the tail (OpPushData1 for a >75-byte script).
    expect(script.endsWith(REDEEM_HEX)).toBe(true);
  });

  it('carries the marker payload (keeps vendored == official consensus for this shape)', () => {
    const { restTransaction } = buildAndSignCovenantSpend(baseParams());
    expect(restTransaction.transaction.payload).toBe(toHex(COVENANT_SPEND_PAYLOAD));
    expect(restTransaction.transaction.outputs[0].amount).toBe('4990000');
    expect(restTransaction.transaction.inputs[0].sigOpCount).toBe(1);
  });

  it('REFUSES a key that does not satisfy the branch, before signing (critic P2)', () => {
    // The redeem pins SIGNER_XONLY. A different key would make a valid signature over the
    // sighash but the on-chain OpCheckSig would fail, burning the fee. assertSignerForBranch
    // refuses BEFORE any signature exists, naming the mismatch.
    const other = new Uint8Array(32); other[31] = 9;
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), privateKey: other }))
      .toThrow(/NOT the hashlock claim signer/i);
  });

  it('signs a MULTI-UTXO claim over the full input set (critic P1)', () => {
    // Two UTXOs at the same covenant. Each input's digest must commit both inputs, so the
    // engine accepts the whole claim. The engine oracle (wallet_covenant_fixture.rs) has a
    // >=2-input accept fixture; here we pin that both signatures verify against their own
    // (distinct) sighashes and the two sighashes differ (they commit different outpoints).
    const twoUtxos = [UTXO, { txid: 'bb'.repeat(32), index: 1, amountSompi: '3000000' }];
    const res = buildAndSignCovenantSpend({ ...baseParams(), utxos: twoUtxos, amountSompi: '7990000' });
    expect(res.sighashes).toHaveLength(2);
    expect(res.sighashes[0]).not.toBe(res.sighashes[1]); // input-bound
    for (let i = 0; i < 2; i++) {
      const sig = res.sigScripts[i].slice(2, 130);
      expect(schnorr.verify(sig, res.sighashes[i], SIGNER_XONLY)).toBe(true);
    }
  });

  it('refuses a timelock/rcsv claim with no maturity value (critic P2)', () => {
    // singlesig redeem so the signer-branch guard passes; the time-param guard is what fires.
    const ssRedeem = `20${SIGNER_XONLY}ac`;
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), redeemHex: ssRedeem, kind: 'timelock', preimage: undefined }))
      .toThrow(/lockTime the covenant matures/);
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), redeemHex: ssRedeem, kind: 'rcsv', preimage: undefined }))
      .toThrow(/sequence the covenant matures/);
    // With the maturity supplied, a singlesig-style timelock builds.
    const ok = buildAndSignCovenantSpend({ ...baseParams(), redeemHex: ssRedeem, kind: 'timelock', preimage: undefined, lockTime: 12345 });
    expect(ok.restTransaction.transaction.lockTime).toBe(12345);
  });

  it('refuses malformed inputs fail-closed', () => {
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), redeemHex: '' })).toThrow(/redeemHex is empty/);
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), amountSompi: '0' })).toThrow(/must be positive/);
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), blake2b256: undefined })).toThrow(/blake2b256 must be injected/);
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), privateKey: new Uint8Array(31) })).toThrow(/32 raw bytes/);
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), utxos: [] })).toThrow(/No P2SH UTXOs/);
  });

  it('hashlock claim without a preimage is refused by the satisfier builder', () => {
    expect(() => buildAndSignCovenantSpend({ ...baseParams(), preimage: undefined }))
      .toThrow(/preimage/i);
  });
});
