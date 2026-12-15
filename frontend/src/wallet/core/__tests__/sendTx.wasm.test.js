// sendTx.wasm.test.js - the OFFICIAL-consensus digest oracle for the plain send.
//
// WHY THIS FILE CARRIES THE DIGEST PROOF AND THE RUST TEST DOES NOT. The vendored
// consensus copy (backend/vendor/kaspa-consensus-core/src/hashing/sighash.rs, payload_hash)
// DELIBERATELY diverges from the official Toccata rule in exactly one case: a native
// transaction with an EMPTY payload (official -> ZERO_HASH; vendored -> hash of
// write_var_bytes(&[])), because "Covex never emits" empty payloads - every covenant tx
// carries a marker. A plain wallet send is the FIRST Covex transaction shape with an
// empty payload, so the vendored calc cannot grade its digest (in debug builds it even
// debug_asserts unreachable - the exact tripwire AGENTS.md rule 5 documents).
//
// The node runs the OFFICIAL rule, so the official rule is what the wallet must match.
// This test proves it against the real wasm signer (compiled from the official source):
// build the fixture transaction with the wasm SDK, ask createInputSignature to sign each
// input, and recover the digest it actually committed via schnorr.verify - a candidate
// 32-byte hash H is the signed message iff verify(sig, H, xonly) is true (the technique
// proven in sighash_parity.test.js). If the wasm's digest is byte-identical to
// sendTx.js's sighash for every input, the wallet signs what consensus verifies.
//
// The vendored ENGINE still grades the transaction STRUCTURE (script framing, spk
// shapes, input binding) in backend/src/wallet_send_fixture.rs, with signatures made
// over the engine's own digest.

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { schnorr } from '@noble/curves/secp256k1';
import { initSync } from '@onekeyfe/kaspa-wasm/kaspa.js';
import * as kaspa from '@onekeyfe/kaspa-wasm/kaspa.js';

import { buildSendTransaction } from '../sendTx.js';
import { mnemonicSeed, deriveKey, entropyMnemonic } from '../derivation.js';

const FIXTURE = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../../../tests/fixtures/wallet-core-send.json', import.meta.url)), 'utf8'));

beforeAll(() => {
  const wasmPath = fileURLToPath(new URL('../../../../node_modules/@onekeyfe/kaspa-wasm/kaspa_bg.wasm.bin', import.meta.url));
  initSync({ module: new Uint8Array(readFileSync(wasmPath)) });
});

const seed = mnemonicSeed(entropyMnemonic(new Uint8Array(16)));
const sender = deriveKey(seed, 0, 0);
const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
const privHex = toHex(sender.privateKey);

describe('the official wasm signer commits exactly our send sighashes', () => {
  it('recovered wasm digest == sendTx.js sighash, for every input', () => {
    const built = buildSendTransaction({
      utxos: FIXTURE.utxos.map((u) => ({ txid: u.txid, index: u.index, amountSompi: u.amountSompi })),
      toAddress: FIXTURE.toAddress,
      amountSompi: FIXTURE.amountSompi,
      feeSompi: FIXTURE.feeSompi,
      changeAddress: FIXTURE.changeAddress,
      senderXonlyHex: sender.xonlyHex,
    });

    // The same transaction, in the wasm SDK's own shape (empty payload, native subnet).
    // Construction mirrors walletSigner.js buildUnsignedDeploy verbatim: plain objects,
    // byte arrays, and `new ScriptPublicKey(version, scriptBytes)` - the shapes the wasm
    // bindings actually accept.
    const hexBytes = (h) => Uint8Array.from(h.match(/.{2}/g).map((b) => parseInt(b, 16)));
    const tx = new kaspa.Transaction({
      version: 0,
      inputs: built.inputs.map((inp) => {
        const outpoint = { transactionId: inp.transactionId, index: inp.index };
        return {
          previousOutpoint: outpoint,
          signatureScript: new Uint8Array(0),
          sequence: 0n,
          sigOpCount: 1,
          utxo: {
            outpoint,
            address: undefined,
            amount: BigInt(inp.amountSompi),
            scriptPublicKey: new kaspa.ScriptPublicKey(0, hexBytes(inp.prevSpkHex)),
            blockDaaScore: 0n,
            isCoinbase: false,
          },
        };
      }),
      outputs: built.outputs.map((o) => ({
        value: BigInt(o.valueSompi),
        scriptPublicKey: new kaspa.ScriptPublicKey(0, hexBytes(o.scriptHex)),
      })),
      lockTime: 0n,
      subnetworkId: new Uint8Array(20),
      gas: 0n,
      payload: new Uint8Array(0),
    });

    const pk = new kaspa.PrivateKey(privHex);
    try {
      for (let i = 0; i < built.inputs.length; i++) {
        const raw = kaspa.createInputSignature(tx, i, pk, kaspa.SighashType.All);
        const bytes = typeof raw === 'string'
          ? Uint8Array.from(raw.replace(/^0x/, '').match(/.{2}/g).map((b) => parseInt(b, 16)))
          : new Uint8Array(raw);
        // Wasm may return 64, 65 (sig+type) or 66 (0x41-framed) bytes; the sig is the
        // first 64 after any 0x41 frame byte (covenantRedeemer's documented shapes).
        const sig = bytes.length === 66 ? bytes.slice(1, 65) : bytes.slice(0, 64);
        expect(
          schnorr.verify(sig, built.sighashes[i], sender.xonlyHex),
          `input ${i}: the wasm signed a DIFFERENT digest than sendTx.js computed - ` +
          'the wallet would sign transactions consensus refuses',
        ).toBe(true);
      }
    } finally {
      pk.free?.();
    }
  });
});
