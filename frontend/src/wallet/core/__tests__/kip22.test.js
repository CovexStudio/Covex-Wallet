import { describe, it, expect } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1';
import { mnemonicSeed, entropyMnemonic, deriveKey, KASPA_COIN_TYPE } from '../derivation.js';
import { decodeKaspaAddress, ADDRESS_VERSION } from '../../../lib/multiparty/kaspaAddress.js';
import {
  KIP22_PURPOSE,
  KIP22_ACCOUNT_PATH,
  KIP22_REDEEM_LEN,
  KIP22_SIGSCRIPT_BYTES,
  kip22RedeemHex,
  kip22ScriptPublicKeyHex,
  kip22Address,
  kip22SignatureScriptHex,
  kip22RecordFromXonly,
  deriveKip22Key,
} from '../kip22.js';

const fromHex = (hex) => Uint8Array.from(hex.match(/.{2}/g).map((b) => parseInt(b, 16)));
const seed = mnemonicSeed(entropyMnemonic(new Uint8Array(16)));

describe('KIP-22 P2PKH via P2SH', () => {
  it('pins the draft derivation constants', () => {
    expect(KIP22_PURPOSE).toBe(22);
    expect(KASPA_COIN_TYPE).toBe(111111);
    expect(KIP22_ACCOUNT_PATH).toBe(`m/22'/111111'/0'`);
    expect(KIP22_REDEEM_LEN).toBe(34);
    expect(KIP22_SIGSCRIPT_BYTES).toBe(101n);
  });

  it('redeem is <x-only> OP_CHECKSIG and the address is P2SH, not P2PK', () => {
    const p2pk = deriveKey(seed, 0, 0);
    const k22 = deriveKip22Key(seed, 0, 0);
    expect(k22.path).toBe(`m/22'/111111'/0'/0/0`);
    expect(k22.redeemHex).toBe(kip22RedeemHex(k22.xonlyHex));
    expect(k22.redeemHex).toBe(`20${k22.xonlyHex}ac`);
    expect(k22.redeemHex).toHaveLength(68);
    expect(k22.prevSpkHex).toBe(kip22ScriptPublicKeyHex(k22.xonlyHex));
    expect(k22.prevSpkHex.startsWith('aa20')).toBe(true);
    expect(k22.prevSpkHex.endsWith('87')).toBe(true);
    expect(k22.address).toBe(kip22Address(k22.xonlyHex));
    expect(k22.address.startsWith('kaspa:p')).toBe(true);
    expect(k22.address).not.toBe(p2pk.address);
    expect(k22.xonlyHex).not.toBe(p2pk.xonlyHex);
    const decoded = decodeKaspaAddress(k22.address);
    expect(decoded.version).toBe(ADDRESS_VERSION.SCRIPT_HASH);
    p2pk.privateKey.fill(0);
    k22.privateKey.fill(0);
  });

  it('the abandon-wallet receive-0 KIP-22 address is a committed vector', () => {
    const k22 = deriveKip22Key(seed, 0, 0);
    expect(k22.xonlyHex).toBe('fa507ef4400da1016770879248322820e16cdea980b83261b5bb5d384f2e2b45');
    expect(k22.address).toBe('kaspa:pq02dzckvs0g6hhl9s9c484fv0wsd93sltwct9symfad4yw062w5y4v4mtlxa');
    expect(k22.prevSpkHex).toBe('aa201ea68b16641e8d5eff2c0b8a9ea963dd069630fadd859604da7ada91cfd29d4287');
    k22.privateKey.fill(0);
  });

  it('imported-hex wrap uses the same key hashed, not a second BIP32 child', () => {
    const p2pk = deriveKey(seed, 0, 0);
    const wrapped = kip22RecordFromXonly(p2pk.xonlyHex);
    expect(wrapped.xonlyHex).toBe(p2pk.xonlyHex);
    expect(wrapped.address.startsWith('kaspa:p')).toBe(true);
    expect(wrapped.address).not.toBe(p2pk.address);
    expect(wrapped.path).toBe('imported-hex-p2pkh');
    p2pk.privateKey.fill(0);
  });

  it('signature script is push65(sig) then push(redeem)', () => {
    const k22 = deriveKip22Key(seed, 0, 0);
    const sig = 'ab'.repeat(64);
    const script = kip22SignatureScriptHex(sig, k22.redeemHex);
    expect(script.startsWith('41')).toBe(true);
    expect(script.slice(2, 130)).toBe(sig);
    expect(script.slice(130, 132)).toBe('01');
    expect(script.slice(132, 134)).toBe('22'); // OP_DATA_34
    expect(script.slice(134)).toBe(k22.redeemHex);
    expect(script.length / 2).toBe(Number(KIP22_SIGSCRIPT_BYTES));
    const pub = schnorr.getPublicKey(k22.privateKey);
    expect(Array.from(pub, (b) => b.toString(16).padStart(2, '0')).join('')).toBe(k22.xonlyHex);
    k22.privateKey.fill(0);
  });
});
