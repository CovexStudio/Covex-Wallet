// Version 1 (Toccata, KIP-16/17/20/21) signing vectors from the official Kaspa WASM SDK 2.1.0.
//
// fixtures/wallet-v1-sighash-vectors.json is produced by vectors/gen-v1-vectors.mjs: the SDK
// builds each transaction (covenant bindings, compute budgets, payloads, lock times, several
// inputs), serializes it with serializeToSafeJSON (the exact wire shape dapps hand to signPskt)
// and signs it with createInputSignature(SighashType.All). The key is the public BIP340 test
// vector key, never a wallet key.
//
// A Schnorr signature only verifies against the digest it was made over, so "the SDK signature
// verifies against the digest Covex Wallet computes" is a byte-exact check of the wallet's
// version 1 sighash against consensus code, input by input.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { schnorr } from '@noble/curves/secp256k1';
import { previewSignPskt, signPsktWithKey, parseSafeJsonTx } from '../signPskt.js';

const doc = JSON.parse(readFileSync(new URL('./fixtures/wallet-v1-sighash-vectors.json', import.meta.url), 'utf8'));
// Public BIP340 test vector #1 secret key (not a wallet key).
const TEST_KEY = 'b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef';
const hexBytes = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
// SDK signature scripts are one push: 0x41 || sig(64) || sighash type(1).
const sdkSig = (s) => { expect(s.slice(0, 2)).toBe('41'); expect(s.slice(-2)).toBe('01'); return s.slice(2, 130); };

describe('Covex Wallet version 1 sighash matches the Kaspa SDK 2.1.0', () => {
  it('covers version 1 with bindings, compute budgets and a version 0 regression', () => {
    expect(doc.vectors.length).toBeGreaterThanOrEqual(6);
    expect(doc.vectors.filter((v) => v.version === 1).length).toBeGreaterThanOrEqual(5);
    expect(schnorr.getPublicKey(hexBytes(TEST_KEY)).reduce((a, b) => a + b.toString(16).padStart(2, '0'), '')).toBe(doc.testXonlyHex);
  });

  for (const v of doc.vectors) {
    it(`${v.name}: every SDK signature verifies over the wallet digest`, () => {
      const { digests, summary } = previewSignPskt({ txJsonString: v.txJsonString, options: { signInputs: v.signInputs } });
      expect(summary.version).toBe(v.version);
      for (const s of v.sdkSignatures) {
        const d = digests.find((x) => x.index === s.index);
        expect(schnorr.verify(sdkSig(s.sdkSignatureHex), d.sighashHex, doc.testXonlyHex)).toBe(true);
      }
    });

    it(`${v.name}: the wallet's own signature is valid for the same digest`, () => {
      const { signatures, xonlyHex } = signPsktWithKey({ txJsonString: v.txJsonString, options: { signInputs: v.signInputs }, privateKey: hexBytes(TEST_KEY) });
      const { digests } = previewSignPskt({ txJsonString: v.txJsonString, options: { signInputs: v.signInputs } });
      expect(xonlyHex).toBe(doc.testXonlyHex);
      for (const s of signatures) {
        expect(schnorr.verify(s.signatureHex, digests.find((d) => d.index === s.index).sighashHex, xonlyHex)).toBe(true);
      }
    });
  }

  const bound = doc.vectors.find((v) => v.name === 'v1-covenant-coin-plus-funding-mixed-outputs');
  const digest0 = (tx) => previewSignPskt({ txJsonString: JSON.stringify(tx), options: { signInputs: [{ index: 0, sighashType: 1 }] } }).digests[0].sighashHex;

  it('reads the SDK wire shape: computeBudget, utxo covenantId and output bindings', () => {
    const tx = parseSafeJsonTx(bound.txJsonString);
    expect(tx.version).toBe(1);
    expect(tx.inputs.map((i) => i.computeBudget)).toEqual([120, 10]);
    expect(tx.inputs[0].covenantId).toBe('cd'.repeat(32));
    expect(tx.inputs[1].covenantId).toBe(null);
    expect(tx.outputs.map((o) => Boolean(o.covenant))).toEqual([true, false, false]);
  });

  it('a changed covenant id, authorizing input or bound flag changes the digest (the SDK signature stops verifying)', () => {
    const base = JSON.parse(bound.txJsonString);
    const sig = sdkSig(bound.sdkSignatures.find((s) => s.index === 0).sdkSignatureHex);
    const swaps = [
      (t) => { t.outputs[0].covenant.covenantId = 'ce'.repeat(32); },
      (t) => { t.outputs[0].covenant.authorizingInput = 1; },
      (t) => { delete t.outputs[0].covenant; },
      (t) => { t.outputs[1].covenant = { authorizingInput: 0, covenantId: 'cd'.repeat(32) }; },
    ];
    for (const swap of swaps) {
      const t = JSON.parse(JSON.stringify(base));
      swap(t);
      expect(schnorr.verify(sig, digest0(t), doc.testXonlyHex)).toBe(false);
    }
    expect(schnorr.verify(sig, digest0(base), doc.testXonlyHex)).toBe(true);
  });

  it('compute budget and the utxo covenant id are not committed by the version 1 sighash (consensus), so they do not move the digest', () => {
    const base = JSON.parse(bound.txJsonString);
    const t = JSON.parse(bound.txJsonString);
    t.inputs[0].computeBudget = 999;
    t.inputs[0].utxo.covenantId = 'ee'.repeat(32);
    expect(digest0(t)).toBe(digest0(base));
  });

  it('refuses a covenant binding or a covenant coin on a version 0 transaction', () => {
    const t = JSON.parse(bound.txJsonString);
    t.version = 0;
    expect(() => digest0(t)).toThrow(/requires transaction version 1/);
    const u = JSON.parse(bound.txJsonString);
    u.version = 0;
    u.outputs.forEach((o) => { delete o.covenant; });
    expect(() => digest0(u)).toThrow(/covenant coin, which requires transaction version 1/);
  });

  it('refuses a malformed utxo covenant id and an out of range authorizing input', () => {
    const t = JSON.parse(bound.txJsonString);
    t.inputs[0].utxo.covenantId = 'xyz';
    expect(() => digest0(t)).toThrow(/utxo covenantId must be 32 bytes/);
    const u = JSON.parse(bound.txJsonString);
    u.outputs[0].covenant.authorizingInput = 5;
    expect(() => digest0(u)).toThrow(/outside the 2 transaction inputs/);
  });
});
