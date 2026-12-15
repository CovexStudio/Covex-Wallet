// keyring.test.js - the vault's refusal paths are the product; the happy path is table
// stakes. Tiny argon2id costs here (tests grade correctness, not KDF hardness - the
// prod defaults are pinned separately below).

import { describe, it, expect } from 'vitest';
import {
  createVault,
  createVaultFromHex,
  unlockVault,
  validateVaultEnvelope,
  DEFAULT_KDF_PARAMS,
  KDF_BOUNDS,
  VAULT_VERSION,
} from '../keyring.js';
import { entropyMnemonic, mnemonicSeed, deriveReceiveKey, keyFromPrivateHex } from '../derivation.js';

// Fast-KDF params for tests only. m=64 KiB, t=1: milliseconds, same code path.
const FAST = { t: 1, m: 64, p: 1 };
const MNEMONIC = entropyMnemonic(new Uint8Array(16)); // "abandon ... about" (test wallet)
const PASS = 'correct horse battery';

describe('the encrypted keyring vault', () => {
  it('roundtrips: create -> unlock returns the same mnemonic, and a real seed', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    const { mnemonic, seed, entropy } = await unlockVault(vault, PASS);
    expect(mnemonic).toBe(MNEMONIC);
    expect(seed.length).toBe(64);
    expect(entropy.length).toBe(16);
  });

  it('refuses a wrong passphrase, with the no-recovery truth in the message', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    await expect(unlockVault(vault, 'not the passphrase')).rejects.toThrow(/cannot recover/i);
  });

  it('refuses a tampered ciphertext', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    const flipped = vault.ctHex.slice(0, 2) === '00' ? 'ff' : '00';
    await expect(
      unlockVault({ ...vault, ctHex: flipped + vault.ctHex.slice(2) }, PASS),
    ).rejects.toThrow(/wrong, or the vault data was modified/i);
  });

  it('refuses a tampered HEADER: lowering the kdf cost breaks authentication', async () => {
    // The attack this pins: an attacker who can edit the stored vault weakens t/m so the
    // passphrase falls to brute force. The AAD makes any header edit an auth failure.
    const vault = await createVault(MNEMONIC, PASS, FAST);
    await expect(
      unlockVault({ ...vault, kdf: { ...vault.kdf, t: vault.kdf.t + 1 } }, PASS),
    ).rejects.toThrow(/wrong, or the vault data was modified/i);
    await expect(
      unlockVault({ ...vault, saltHex: vault.saltHex.replace(/^../, vault.saltHex.startsWith('00') ? 'ff' : '00') }, PASS),
    ).rejects.toThrow(/wrong, or the vault data was modified/i);
  });

  it('serializes with no secret material inside', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    const json = JSON.stringify(vault);
    expect(json).not.toContain('abandon');
    expect(json).not.toContain(PASS);
    // The entropy is all-zero bytes = "00".repeat(16); its hex must not appear as the
    // ciphertext (a broken cipher writing plaintext would look exactly like this).
    expect(vault.ctHex).not.toBe('00'.repeat(16));
    expect(vault.ctHex.length).toBeGreaterThan(32); // entropy + GCM tag, hex
  });

  it('two vaults of the same mnemonic share nothing (fresh salt and iv every time)', async () => {
    const a = await createVault(MNEMONIC, PASS, FAST);
    const b = await createVault(MNEMONIC, PASS, FAST);
    expect(a.saltHex).not.toBe(b.saltHex);
    expect(a.ivHex).not.toBe(b.ivHex);
    expect(a.ctHex).not.toBe(b.ctHex);
  });

  it('refuses to create from an invalid mnemonic or a weak passphrase', async () => {
    await expect(createVault('not a mnemonic at all', PASS, FAST)).rejects.toThrow(/valid mnemonic/i);
    await expect(createVault(MNEMONIC, 'short', FAST)).rejects.toThrow(/at least 8/i);
  });

  it('production KDF defaults stay at or above the committed floor', () => {
    // Not a tautology: this is the line a convenience patch would lower. OWASP interactive
    // minimum for argon2id is t=2, m=19 MiB - the floor, not a target.
    expect(VAULT_VERSION).toBe(1);
    expect(DEFAULT_KDF_PARAMS.t).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_KDF_PARAMS.m).toBeGreaterThanOrEqual(19456);
    expect(DEFAULT_KDF_PARAMS.p).toBeGreaterThanOrEqual(1);
  });

  it('rejects hostile KDF work factors before invoking Argon2', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    for (const kdf of [
      { ...vault.kdf, t: KDF_BOUNDS.t.max + 1 },
      { ...vault.kdf, m: KDF_BOUNDS.m.max + 1 },
      { ...vault.kdf, p: KDF_BOUNDS.p.max + 1 },
      { ...vault.kdf, m: 0 },
    ]) {
      await expect(unlockVault({ ...vault, kdf }, PASS)).rejects.toThrow(/safety range/);
    }
  });

  it('rejects malformed or oversized envelope fields before key derivation', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    await expect(unlockVault({ ...vault, saltHex: '00'.repeat(15) }, PASS)).rejects.toThrow(/salt/i);
    await expect(unlockVault({ ...vault, ivHex: '00'.repeat(13) }, PASS)).rejects.toThrow(/IV/i);
    await expect(unlockVault({ ...vault, ctHex: '00'.repeat(1024 * 1024) }, PASS)).rejects.toThrow(/ciphertext/i);
    await expect(createVault(MNEMONIC, PASS, { ...FAST, m: KDF_BOUNDS.m.max + 1 }))
      .rejects.toThrow(/safety range/);
  });

  it('validates the complete envelope shape without running key derivation', async () => {
    const vault = await createVault(MNEMONIC, PASS, FAST);
    expect(validateVaultEnvelope(vault)).toEqual(FAST);
    for (const field of ['saltHex', 'ivHex', 'ctHex']) {
      const malformed = { ...vault, [field]: `g${vault[field].slice(1)}` };
      expect(() => validateVaultEnvelope(malformed)).toThrow(/lowercase even-length hex/i);
      await expect(unlockVault(malformed, PASS)).rejects.toThrow(/lowercase even-length hex/i);
    }
  });

  it('roundtrips every BIP39 entropy size accepted by wallet import', async () => {
    for (const bytes of [16, 20, 24, 28, 32]) {
      const entropy = Uint8Array.from({ length: bytes }, (_, index) => index);
      const mnemonic = entropyMnemonic(entropy);
      const vault = await createVault(mnemonic, PASS, FAST);
      const unlocked = await unlockVault(vault, PASS);
      expect(unlocked.mnemonic).toBe(mnemonic);
      expect(unlocked.entropy).toEqual(entropy);
    }
  });

  it('roundtrips a hex private key vault without treating it as a mnemonic', async () => {
    const derived = deriveReceiveKey(mnemonicSeed(MNEMONIC), 0);
    const hex = Array.from(derived.privateKey, (b) => b.toString(16).padStart(2, '0')).join('');
    zeroizeIf(derived.privateKey);
    const vault = await createVaultFromHex(hex, PASS, FAST);
    expect(vault.kind).toBe('hex');
    const opened = await unlockVault(vault, PASS);
    expect(opened.kind).toBe('hex');
    expect(opened.mnemonic).toBeNull();
    const again = keyFromPrivateHex(hex);
    expect(opened.privateKey).toEqual(again.privateKey);
    zeroizeIf(opened.privateKey);
    zeroizeIf(again.privateKey);
  });
});

function zeroizeIf(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}
