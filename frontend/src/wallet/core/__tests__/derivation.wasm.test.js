// derivation.wasm.test.js - THE independent derivation oracle.
//
// The wallet core derives with @scure/bip39 + @scure/bip32 + @noble/curves (pure JS).
// This test derives the SAME wallets through the real @onekeyfe/kaspa-wasm build - a
// separate implementation compiled from the official Rust - and demands byte-identical
// seeds, private keys, x-only pubkeys and addresses. Two unrelated stacks agreeing on
// every byte is the derivation proof; a bug in either one is a mismatch here.
//
// Three layers, deliberately:
//   1. mnemonic -> seed        (BIP39)                     scure vs wasm Mnemonic.toSeed
//   2. seed -> path keys       (BIP32 arithmetic)          scure vs wasm XPrv.derivePath
//   3. seed -> wallet keys     (the OFFICIAL wallet layout) scure vs wasm PrivateKeyGenerator
// Layer 3 is the one users live on: PrivateKeyGenerator is what the official wallet
// stack uses, so agreement there pins our ACCOUNT_PATH to the real-world layout, not
// just to our own reading of it.
//
// The wasm loading mirrors deploySighash.wasm.test.js (initSync on the .wasm.bin).
// Mnemonics here are TEST FIXTURES derived from fixed entropy - never fund them.

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initSync } from '@onekeyfe/kaspa-wasm/kaspa.js';
import * as kaspa from '@onekeyfe/kaspa-wasm/kaspa.js';

import { mnemonicSeed, deriveKey, ACCOUNT_PATH, entropyMnemonic } from '../derivation.js';

const toHex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

beforeAll(() => {
  const wasmPath = fileURLToPath(new URL('../../../../node_modules/@onekeyfe/kaspa-wasm/kaspa_bg.wasm.bin', import.meta.url));
  initSync({ module: new Uint8Array(readFileSync(wasmPath)) });
});

// Fixed-entropy fixture mnemonics (12 and 24 words; all-zero, all-ff, and a patterned
// value) - deterministic, committed, and covering both entropy sizes plus edge bytes.
const FIXTURE_ENTROPY = [
  '00000000000000000000000000000000',
  'ffffffffffffffffffffffffffffffff',
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  '8080808080808080808080808080808080808080808080808080808080808080',
];

const fixtureMnemonics = () =>
  FIXTURE_ENTROPY.map((hex) => entropyMnemonic(Uint8Array.from(hex.match(/.{2}/g).map((b) => parseInt(b, 16)))));

describe('derivation parity: pure-JS core vs the official wasm implementation', () => {
  it('layer 1: BIP39 mnemonic -> seed matches Mnemonic.toSeed for every fixture', () => {
    for (const phrase of fixtureMnemonics()) {
      const m = new kaspa.Mnemonic(phrase);
      const wasmSeed = m.toSeed().toLowerCase().replace(/^0x/, '');
      m.free();
      expect(toHex(mnemonicSeed(phrase)), `seed for "${phrase.slice(0, 20)}..."`).toBe(wasmSeed);
    }
  });

  it('layer 2: BIP32 arithmetic matches XPrv.derivePath on the account path', () => {
    for (const phrase of fixtureMnemonics()) {
      const seed = mnemonicSeed(phrase);
      const xprv = new kaspa.XPrv(toHex(seed));
      for (const [chain, index] of [[0, 0], [0, 1], [0, 7], [1, 0], [1, 3]]) {
        const ours = deriveKey(seed, chain, index);
        const node = xprv.derivePath(`${ACCOUNT_PATH}/${chain}/${index}`);
        const wasmPriv = node.toPrivateKey ? node.toPrivateKey() : new kaspa.PrivateKey(node.toString());
        expect(ours.privateKey.length).toBe(32);
        expect(toHex(ours.privateKey), `${ACCOUNT_PATH}/${chain}/${index} private key`).toBe(
          wasmPriv.toString().toLowerCase(),
        );
        wasmPriv.free?.();
        node.free?.();
      }
      xprv.free();
    }
  });

  it('layer 3: the official wallet layout - PrivateKeyGenerator account 0', () => {
    for (const phrase of fixtureMnemonics()) {
      const seed = mnemonicSeed(phrase);
      const xprv = new kaspa.XPrv(toHex(seed));
      const gen = new kaspa.PrivateKeyGenerator(xprv, false, 0n);
      for (const index of [0, 1, 2, 5]) {
        const receive = gen.receiveKey(index);
        const change = gen.changeKey(index);
        const ourReceive = deriveKey(seed, 0, index);
        const ourChange = deriveKey(seed, 1, index);
        expect(toHex(ourReceive.privateKey), `receive[${index}]`).toBe(receive.toString().toLowerCase());
        expect(toHex(ourChange.privateKey), `change[${index}]`).toBe(change.toString().toLowerCase());
        // Address parity: our pure encoder vs the wasm's own Address rendering.
        expect(ourReceive.address, `receive[${index}] address`).toBe(receive.toAddress('mainnet').toString());
        expect(ourChange.address, `change[${index}] address`).toBe(change.toAddress('mainnet').toString());
        receive.free?.();
        change.free?.();
      }
      gen.free();
      xprv.free();
    }
  });
});
