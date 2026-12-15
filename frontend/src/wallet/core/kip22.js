// kip22.js - KIP-22 Pay-to-Public-Key-Hash via P2SH (draft, 2026-10-19, Ori Newman).
//
// Applications-layer wallet convention. No consensus change. Redeem is
// `<P> OP_CHECKSIG` where P is a 32-byte x-only secp256k1 public key. The address is
// the P2SH of that redeem (kaspa:p…), so the public key stays hidden until spend.
//
// HONESTY: this is not a post-quantum signature and it is not quantum-proof. Ordinary
// spends still reveal P and remain vulnerable during confirmation. Do not reuse an
// address after it has been spent. Do not publish the xpub.
//
// Derivation (BIP44 with purpose 22'): m / 22' / 111111' / account' / change / index
// Coin type is 111111' on every network. Imported 32-byte keys have no BIP32 path; those
// wrap the same x-only key as the same redeem so a restored hex key can still receive
// behind a script hash.

import { HDKey } from '@scure/bip32';
import { schnorr } from '@noble/curves/secp256k1';
import { blake2b } from '@noble/hashes/blake2b';
import { encodeKaspaAddress, ADDRESS_VERSION } from '../../lib/multiparty/kaspaAddress.js';
import { KASPA_COIN_TYPE } from './derivation.js';
import { pushData, hexToBytes, bytesToHex } from '../../lib/redeemer/covenantRedeemer.js';

export const KIP22_PURPOSE = 22;
export const KIP22_ACCOUNT_PATH = `m/${KIP22_PURPOSE}'/${KASPA_COIN_TYPE}'/0'`;
export const KIP22_REDEEM_LEN = 34;
/** push65 (66) + push of the 34-byte redeem (35). */
export const KIP22_SIGSCRIPT_BYTES = 101n;

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const blake2b256 = (bytes) => blake2b(bytes, { dkLen: 32 });

function normalizeXonlyHex(xonlyHex) {
  const x = String(xonlyHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(x)) throw new Error('KIP-22 x-only pubkey must be 64 hex characters.');
  return x;
}

/** Redeem `<P> OP_CHECKSIG` as hex: 20<P>ac. */
export function kip22RedeemHex(xonlyHex) {
  return `20${normalizeXonlyHex(xonlyHex)}ac`;
}

export function kip22RedeemBytes(xonlyHex) {
  return hexToBytes(kip22RedeemHex(xonlyHex));
}

/** P2SH script pubkey: OpBlake2b <32> OpEqual. */
export function kip22ScriptPublicKeyHex(xonlyHex) {
  const hash = blake2b256(kip22RedeemBytes(xonlyHex));
  return `aa20${toHex(hash)}87`;
}

export function kip22Address(xonlyHex) {
  const spk = kip22ScriptPublicKeyHex(xonlyHex);
  const scriptHash = hexToBytes(spk.slice(4, 68));
  return encodeKaspaAddress(scriptHash, { version: ADDRESS_VERSION.SCRIPT_HASH });
}

export function kip22SignatureScriptHex(signatureHex, redeemHex) {
  const sig = String(signatureHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(sig)) throw new Error('KIP-22 signature must be 64-byte hex.');
  const redeem = String(redeemHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(redeem) || redeem.length !== KIP22_REDEEM_LEN * 2) {
    throw new Error('KIP-22 redeem must be the 34-byte <P> OP_CHECKSIG script.');
  }
  return `41${sig}01${bytesToHex(pushData(hexToBytes(redeem)))}`;
}

export function kip22RecordFromXonly(xonlyHex, path = 'imported-hex-p2pkh') {
  const x = normalizeXonlyHex(xonlyHex);
  const redeemHex = kip22RedeemHex(x);
  const prevSpkHex = kip22ScriptPublicKeyHex(x);
  return {
    xonlyHex: x,
    redeemHex,
    prevSpkHex,
    address: kip22Address(x),
    path,
  };
}

/**
 * Derive one KIP-22 key of account 0.
 * chain 0 = receive, chain 1 = change. Returns the private key; caller must drop it.
 */
export function deriveKip22Key(seed, chain, index) {
  if (chain !== 0 && chain !== 1) throw new Error('chain must be 0 (receive) or 1 (change)');
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error('index must be a non-negative integer below 2^31');
  }
  if (!(seed instanceof Uint8Array) || seed.length !== 64) {
    throw new Error('KIP-22 derivation needs a 64-byte BIP39 seed.');
  }
  const path = `${KIP22_ACCOUNT_PATH}/${chain}/${index}`;
  const node = HDKey.fromMasterSeed(seed).derive(path);
  if (!node.privateKey) throw new Error('Derivation produced no private key (hardened path expected one).');
  const privateKey = node.privateKey;
  const xonly = schnorr.getPublicKey(privateKey);
  const record = kip22RecordFromXonly(toHex(xonly), path);
  return { privateKey, ...record };
}

export function deriveKip22ReceiveKey(seed, index = 0) {
  return deriveKip22Key(seed, 0, index);
}
