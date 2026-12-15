// keyring.js - Covex Wallet core: the encrypted vault the wallet persists.
//
// WHAT IS STORED: the BIP39 ENTROPY (16 or 32 bytes) - the smallest secret, from which
// unlock rebuilds the mnemonic and the seed. Never the mnemonic string, never the seed,
// never any derived key.
//
// HOW: argon2id (@noble/hashes) stretches the user's passphrase into a 32-byte AES key;
// AES-256-GCM (WebCrypto) encrypts the entropy. The GCM additional-authenticated-data is
// the canonical serialization of the envelope header, so tampering with ANY stored
// parameter (kdf cost, salt, iv, version) breaks authentication exactly like tampering
// with the ciphertext - there is no unauthenticated field an attacker can lower.
//
// RECOVERY IS IMPOSSIBLE BY DESIGN (plan rule 1): a lost passphrase cannot be recovered
// by Covex or by this code, and the creation UI must say so. The mnemonic written on
// paper is the recovery path; this vault is only the convenience copy.
//
// SECRET DISCIPLINE: no secret is ever logged, thrown, or serialized. unlockVault
// returns raw bytes the caller must drop when done; zeroize() is provided best-effort
// (JS cannot guarantee erasure, and says so rather than pretending).

import { argon2id } from '@noble/hashes/argon2.js';
import { entropyMnemonic, mnemonicSeed, mnemonicEntropy, isValidMnemonic, normalizeMnemonic, keyFromPrivateHex } from './derivation.js';

export const VAULT_VERSION = 1;

// argon2id cost defaults: OWASP's minimum recommended interactive profile. Stored per
// vault, so future vaults can raise them without breaking old ones. m is in KiB.
export const DEFAULT_KDF_PARAMS = Object.freeze({ t: 3, m: 19456, p: 1 });

// Bounds are checked before Argon2 sees attacker-controlled vault data. The lower
// limits keep historic/test vaults readable; the upper limits cap a corrupted
// localStorage record so it cannot ask a phone to allocate unbounded memory or spend
// minutes deriving a key. New production vaults still use DEFAULT_KDF_PARAMS above.
export const KDF_BOUNDS = Object.freeze({
  t: Object.freeze({ min: 1, max: 6 }),
  m: Object.freeze({ min: 64, max: 65536 }),
  p: Object.freeze({ min: 1, max: 4 }),
});

const SALT_HEX_LENGTH = 32; // 16 bytes
const IV_HEX_LENGTH = 24; // 12 bytes
// BIP39 permits 128, 160, 192, 224, and 256 bits of entropy. AES-GCM appends a
// 16-byte authentication tag, so the JSON ciphertext has one of these exact hex lengths.
const CIPHERTEXT_HEX_LENGTHS = new Set([64, 72, 80, 88, 96]);

const toHex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) {
    throw new Error('Vault field is not lowercase even-length hex.');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** Best-effort in-place erase. JS engines may keep copies; this narrows the window, it
 *  does not close it, and callers should not believe otherwise. */
export function zeroize(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}

/** The exact bytes GCM authenticates as AAD: every header field, canonically ordered.
 *  Any change to any of them fails decryption. */
function headerAad(env) {
  const kind = env.kind === 'hex' ? '|hex' : '';
  return new TextEncoder().encode(
    `covex-wallet-vault|v${env.v}${kind}|argon2id|t${env.kdf.t}|m${env.kdf.m}|p${env.kdf.p}|${env.saltHex}|${env.ivHex}`,
  );
}

function deriveAesKey(passphrase, saltBytes, kdf) {
  const pass = new TextEncoder().encode(String(passphrase));
  // argon2id returns 32 bytes: the AES-256 key.
  const key = argon2id(pass, saltBytes, { t: kdf.t, m: kdf.m, p: kdf.p, dkLen: 32 });
  zeroize(pass);
  return key;
}

function validateKdf(kdf) {
  if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf)) {
    throw new Error('Vault KDF parameters are malformed.');
  }
  for (const name of ['t', 'm', 'p']) {
    const value = kdf[name];
    const bounds = KDF_BOUNDS[name];
    if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      throw new Error(`Vault KDF parameter ${name} is outside the supported safety range.`);
    }
  }
  return { t: kdf.t, m: kdf.m, p: kdf.p };
}

export function validateVaultEnvelope(envelope) {
  if (!envelope || envelope.v !== VAULT_VERSION || !envelope.kdf || !envelope.ctHex) {
    throw new Error('Not a Covex wallet vault (missing or unsupported fields).');
  }
  const kdf = validateKdf(envelope.kdf);
  if (typeof envelope.saltHex !== 'string' || envelope.saltHex.length !== SALT_HEX_LENGTH) {
    throw new Error('Vault salt has an unsupported length.');
  }
  if (typeof envelope.ivHex !== 'string' || envelope.ivHex.length !== IV_HEX_LENGTH) {
    throw new Error('Vault IV has an unsupported length.');
  }
  if (typeof envelope.ctHex !== 'string' || !CIPHERTEXT_HEX_LENGTHS.has(envelope.ctHex.length)) {
    throw new Error('Vault ciphertext has an unsupported length.');
  }
  for (const value of [envelope.saltHex, envelope.ivHex, envelope.ctHex]) {
    if (/[^0-9a-f]/.test(value)) {
      throw new Error('Vault field is not lowercase even-length hex.');
    }
  }
  return kdf;
}

/**
 * Create a vault envelope from a mnemonic + passphrase. The envelope is plain JSON-safe
 * data and contains no secret in any recoverable form without the passphrase.
 *
 * @param {string} mnemonic - valid BIP39 english mnemonic (12 to 24 words)
 * @param {string} passphrase - non-empty user passphrase
 * @param {{t?: number, m?: number, p?: number}} [kdfParams] - argon2id overrides (tests)
 */
export async function createVault(mnemonic, passphrase, kdfParams = {}) {
  if (!isValidMnemonic(mnemonic)) {
    throw new Error('Not a valid mnemonic: re-check the words before encrypting them into a vault.');
  }
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('Vault passphrase must be at least 8 characters.');
  }
  const kdf = validateKdf({ ...DEFAULT_KDF_PARAMS, ...kdfParams });
  const entropy = mnemonicEntropy(mnemonic);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const env = { v: VAULT_VERSION, kdf, saltHex: toHex(salt), ivHex: toHex(iv), ctHex: '' };
  const aesKeyBytes = deriveAesKey(passphrase, salt, kdf);
  const aesKey = await crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['encrypt']);
  zeroize(aesKeyBytes);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerAad(env) }, aesKey, entropy),
  );
  zeroize(entropy);
  env.ctHex = toHex(ct);
  return env;
}

/** Encrypt a 32-byte Schnorr private key the same way as mnemonic entropy. */
export async function createVaultFromHex(privateKeyHex, passphrase, kdfParams = {}) {
  const parsed = keyFromPrivateHex(privateKeyHex);
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('Vault passphrase must be at least 8 characters.');
  }
  const kdf = validateKdf({ ...DEFAULT_KDF_PARAMS, ...kdfParams });
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const env = { v: VAULT_VERSION, kind: 'hex', kdf, saltHex: toHex(salt), ivHex: toHex(iv), ctHex: '' };
  const aesKeyBytes = deriveAesKey(passphrase, salt, kdf);
  const aesKey = await crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['encrypt']);
  zeroize(aesKeyBytes);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerAad(env) }, aesKey, parsed.privateKey),
  );
  zeroize(parsed.privateKey);
  env.ctHex = toHex(ct);
  return env;
}

/**
 * Unlock a vault. Returns { mnemonic, seed, entropy }; the caller drops them when done.
 * A wrong passphrase and a tampered envelope are indistinguishable BY DESIGN (GCM auth
 * failure) and produce the same calm, actionable message.
 */
export async function unlockVault(envelope, passphrase) {
  const kdf = validateVaultEnvelope(envelope);
  const salt = fromHex(envelope.saltHex);
  const iv = fromHex(envelope.ivHex);
  const ct = fromHex(envelope.ctHex);
  const aesKeyBytes = deriveAesKey(passphrase, salt, kdf);
  const aesKey = await crypto.subtle.importKey('raw', aesKeyBytes, 'AES-GCM', false, ['decrypt']);
  zeroize(aesKeyBytes);
  let entropy;
  try {
    entropy = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: headerAad(envelope) }, aesKey, ct),
    );
  } catch {
    throw new Error('Could not unlock: the passphrase is wrong, or the vault data was modified. Covex cannot recover it - if the passphrase is lost, restore from the written mnemonic.');
  }
  if (envelope.kind === 'hex') {
    if (entropy.length !== 32) {
      zeroize(entropy);
      throw new Error('Could not unlock: the passphrase is wrong, or the vault data was modified. Covex cannot recover it.');
    }
    return { kind: 'hex', privateKey: entropy, mnemonic: null, seed: null, entropy: null };
  }
  const mnemonic = entropyMnemonic(entropy);
  const seed = mnemonicSeed(mnemonic);
  return { kind: 'mnemonic', mnemonic: normalizeMnemonic(mnemonic), seed, entropy };
}
