// derivation.js - Covex Wallet core: BIP39 mnemonic handling and the official Kaspa
// derivation path, m/44'/111111'/0'.
//
// PURE JS, NO WASM. The stack is @scure/bip39 + @scure/bip32 + @noble/curves - audited,
// already partly in the dependency tree, and runnable everywhere the wallet ships
// (extension service worker, popup, desktop, vitest). The app's wasm SDK implements the
// same derivation; it is deliberately NOT imported here (the kasSigner bootstrap rule:
// production code never bare-imports the wasm package) and instead serves as the
// INDEPENDENT parity oracle: __tests__/derivation.wasm.test.js derives the same
// mnemonics through the real wasm build's Mnemonic/XPrv/PrivateKeyGenerator classes and
// demands byte-identical keys and addresses. Two unrelated implementations agreeing is
// the strongest derivation proof available without an official vector file, and the
// derived addresses are ALSO pinned as literal committed vectors in
// __tests__/derivation.vectors.test.js so a regression in EITHER stack goes red.
//
// SECRET DISCIPLINE (plan rule 1): nothing in this module logs, throws, stringifies or
// serializes key material. Error messages carry lengths and kinds, never contents.

import { mnemonicToSeedSync, mnemonicToEntropy, entropyToMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { HDKey } from '@scure/bip32';
import { schnorr } from '@noble/curves/secp256k1';
import { encodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';

/** Kaspa's registered BIP44 coin type. Changing this re-keys every wallet - it is the
 *  exact constant the derivation parity + vector oracles exist to pin. */
export const KASPA_COIN_TYPE = 111111;

/** The one account path this wallet derives (account 0, receive + change chains). */
export const ACCOUNT_PATH = `m/44'/${KASPA_COIN_TYPE}'/0'`;

const toHex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Generate a fresh mnemonic from the platform CSPRNG. 24 words (256-bit entropy) by
 * default; 12 (128-bit) accepted for import parity with other wallets.
 * Creation refuses to run without crypto.getRandomValues and Web Crypto, refuses an
 * all-zero draw, and refuses a draw with too few distinct bytes (a broken CSPRNG).
 */
export function generateWalletMnemonic(words = 24) {
  if (words !== 12 && words !== 24) {
    throw new Error('A wallet mnemonic is 12 or 24 words.');
  }
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('This browser has no CSPRNG. Covex Wallet will not create a key here.');
  }
  if (!crypto.subtle || typeof crypto.subtle.digest !== 'function') {
    throw new Error('This browser has no Web Crypto. Covex Wallet will not create a key here.');
  }
  const size = words === 24 ? 32 : 16;
  const entropy = new Uint8Array(size);
  crypto.getRandomValues(entropy);
  if (entropy.every((b) => b === 0)) {
    throw new Error('CSPRNG returned empty entropy. Refusing to create a wallet.');
  }
  const distinct = new Set(entropy).size;
  if (distinct < (size === 32 ? 16 : 8)) {
    entropy.fill(0);
    throw new Error('CSPRNG returned low-entropy bytes. Refusing to create a wallet.');
  }
  const mnemonic = entropyToMnemonic(entropy, wordlist);
  entropy.fill(0);
  return mnemonic;
}

/** True iff the string is a valid BIP39 english mnemonic (checksum included). */
export function isValidMnemonic(mnemonic) {
  return validateMnemonic(normalizeMnemonic(mnemonic), wordlist);
}

/** Canonical form: letters only, single-spaced, lowercase. Numbered lists, commas, and
 *  paste punctuation from other wallets are stripped so the same words always produce
 *  the same wallet. BIP39 English words are a-z only. */
export function normalizeMnemonic(mnemonic) {
  return String(mnemonic ?? '')
    .replace(/\b\d+[.)]*/g, ' ')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/** mnemonic -> BIP39 entropy bytes (16 or 32). Throws on an invalid mnemonic. */
export function mnemonicEntropy(mnemonic) {
  return mnemonicToEntropy(normalizeMnemonic(mnemonic), wordlist);
}

/** entropy bytes -> mnemonic (the keyring stores entropy, the smallest secret). */
export function entropyMnemonic(entropy) {
  return entropyToMnemonic(entropy, wordlist);
}

/** mnemonic -> BIP39 seed (64 bytes). No BIP39 passphrase in v1: a passphrase-protected
 *  wallet whose passphrase is lost is unrecoverable in a way users do not expect from a
 *  written-down mnemonic; revisit only as an explicit advanced feature. */
export function mnemonicSeed(mnemonic) {
  const m = normalizeMnemonic(mnemonic);
  if (!validateMnemonic(m, wordlist)) {
    throw new Error('Not a valid mnemonic: a word is misspelled, missing, or the checksum fails. Re-check the written words.');
  }
  return mnemonicToSeedSync(m);
}

/**
 * Derive one key of the account: chain 0 = receive, chain 1 = change.
 * Returns everything a caller needs and nothing more; the private key is a Uint8Array
 * the caller must treat as radioactive (pass to a signer, then drop the reference).
 *
 * @param {Uint8Array} seed - 64-byte BIP39 seed
 * @param {number} chain - 0 receive, 1 change
 * @param {number} index - address index (non-hardened)
 * @returns {{ privateKey: Uint8Array, xonlyHex: string, address: string, path: string }}
 */
export function deriveKey(seed, chain, index) {
  if (chain !== 0 && chain !== 1) throw new Error('chain must be 0 (receive) or 1 (change)');
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error('index must be a non-negative integer below 2^31');
  }
  const path = `${ACCOUNT_PATH}/${chain}/${index}`;
  const node = HDKey.fromMasterSeed(seed).derive(path);
  if (!node.privateKey) throw new Error('Derivation produced no private key (hardened path expected one).');
  const privateKey = node.privateKey;
  // Kaspa addresses carry the x-only (schnorr) public key: 32 bytes, no parity byte.
  const xonly = schnorr.getPublicKey(privateKey);
  return {
    privateKey,
    xonlyHex: toHex(xonly),
    address: encodeKaspaAddress(xonly),
    path,
  };
}

/** Receive address at `index` (the shape wallet UIs ask for). */
export function deriveReceiveKey(seed, index) {
  return deriveKey(seed, 0, index);
}

/** Strip 0x, whitespace, colons, and dashes from a pasted private-key hex. */
export function normalizePrivateHex(hex) {
  return String(hex || '').trim().toLowerCase().replace(/[\s:_-]/g, '').replace(/^0x/, '');
}

/** A 32-byte Schnorr private key from hex (optional 0x). Used to import an existing single key. */
export function keyFromPrivateHex(hex) {
  const clean = normalizePrivateHex(hex);
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error('A private key is 64 hex characters.');
  }
  const privateKey = new Uint8Array(32);
  for (let i = 0; i < 32; i++) privateKey[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  let xonly;
  try {
    xonly = schnorr.getPublicKey(privateKey);
  } catch {
    zeroizeLocal(privateKey);
    throw new Error('That hex is not a usable Kaspa private key.');
  }
  return {
    privateKey,
    xonlyHex: toHex(xonly),
    address: encodeKaspaAddress(xonly),
    path: 'imported-hex',
  };
}

function zeroizeLocal(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}

/** Change address at `index` (where send-transaction change returns). */
export function deriveChangeKey(seed, index) {
  return deriveKey(seed, 1, index);
}
