// address.roundtrip.test.js - the encoder against the proven decoder, and against the
// repo's own committed mainnet addresses.
//
// decodeKaspaAddress is pinned to wasm-generated ground truth and verifies the checksum
// for real, so it is the encoder's checksum oracle: every encoded address must decode to
// exactly the payload that produced it, and the repo's three committed real addresses
// (dev wallets, treasury - public strings in backend/src/dev_wallets.rs) must survive
// decode -> encode unchanged. Direct wasm parity for freshly derived keys lives in
// derivation.wasm.test.js layer 3.

import { describe, it, expect } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1';
import { encodeKaspaAddress, decodeKaspaAddress, ADDRESS_VERSION } from '../../../lib/multiparty/kaspaAddress.js';

// The committed mainnet identities (PUBLIC data, exact strings from dev_wallets.rs).
const COMMITTED = [
  'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m',
  'kaspa:qrc3hfvy38dw9228za3y78hfffqfqmrnc7gc54exadmyl6d2hwrcz6e3spgde',
  'kaspa:qpclk9jdt007p7u502tf665p4whqswj9vaglu7t7g9t28n9qyqt65m9kmzlvx',
];

const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');

describe('encodeKaspaAddress', () => {
  it('re-encodes the committed mainnet addresses to themselves', () => {
    for (const addr of COMMITTED) {
      const { version, payload } = decodeKaspaAddress(addr);
      expect(version).toBe(ADDRESS_VERSION.PUBKEY);
      expect(encodeKaspaAddress(payload)).toBe(addr);
    }
  });

  it('roundtrips 64 deterministic on-curve keys through the checksum-verifying decoder', () => {
    // Deterministic keys: sequential scalars are valid secp256k1 private keys, and their
    // schnorr pubkeys are guaranteed-on-curve x-only payloads.
    for (let k = 1; k <= 64; k++) {
      const priv = new Uint8Array(32);
      priv[31] = k;
      const xonly = schnorr.getPublicKey(priv);
      const addr = encodeKaspaAddress(xonly);
      const back = decodeKaspaAddress(addr);
      expect(back.version).toBe(ADDRESS_VERSION.PUBKEY);
      expect(toHex(back.payload)).toBe(toHex(xonly));
    }
  });

  it('refuses an off-curve x (funds sent there would be unspendable)', () => {
    // x = 5 is a known non-residue case: not the x-coordinate of any secp256k1 point.
    const offCurve = new Uint8Array(32);
    offCurve[31] = 5;
    expect(() => encodeKaspaAddress(offCurve)).toThrow(/not a valid public key/i);
  });

  it('refuses wrong payload lengths, unknown versions, foreign prefixes', () => {
    expect(() => encodeKaspaAddress(new Uint8Array(31))).toThrow(/exactly 32 bytes/);
    expect(() => encodeKaspaAddress(new Uint8Array(32), { version: 3 })).toThrow(/Unknown address version/);
    expect(() => encodeKaspaAddress(new Uint8Array(32), { prefix: 'kaspatest' })).toThrow(/mainnet/);
  });

  it('encodes P2SH payloads too (no on-curve requirement: it is a script hash)', () => {
    const hash = new Uint8Array(32).fill(7);
    const addr = encodeKaspaAddress(hash, { version: ADDRESS_VERSION.SCRIPT_HASH });
    const back = decodeKaspaAddress(addr);
    expect(back.version).toBe(ADDRESS_VERSION.SCRIPT_HASH);
    expect(toHex(back.payload)).toBe(toHex(hash));
  });
});
