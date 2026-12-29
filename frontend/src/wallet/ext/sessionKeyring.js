// sessionKeyring.js - the service worker's wallet session, as a pure state machine.
//
// The worker is the ONLY place the seed ever exists unlocked, and only in memory. This
// module holds that state behind an injected storage interface (chrome.storage.local in
// the real worker, a Map in tests), so every flow - create, import, unlock, lock,
// auto-lock, sign - is graded by vitest without a browser.
//
// TRUST MODEL, stated plainly:
//   - The vault (phase 1 keyring envelope) persists in extension storage. Its security
//     is the passphrase's argon2id stretch; extension storage is treated as readable by
//     a determined attacker.
//   - The unlocked seed lives in worker memory. MV3 workers die on idle; death IS a lock
//     for the extension, and that is a feature.
//   - The hosted wallet (persistUnlock: true) also stores an AES-GCM wrapped copy of the
//     live secret so a reload stays signed in until the user confirms Log out. Since audit
//     W-02 (2026-12-16) the wrapping key is a non-extractable WebCrypto key in IndexedDB
//     (unlockKeyStore.js); the stored record carries only its id, never its bytes. That is a
//     convenience session, not a second vault. Logout, idle lock, and forgetWallet delete the
//     record and every key. The extension worker does not set this.
//   - Pages NEVER get key material, balances of unconnected accounts, or refusal
// messages that leak state. A page gets: its connection's addresses, and
//     signatures the USER approved through the popup.
//
// DEFAULTS (owner directive 2026-10-11: stay on this device until Log out):
//   autoLockMinutes 0, network 'mainnet' (NOT changeable - the product is Kaspa-only).

import { assertOpcodeOperation } from '../../lib/opcodePolicy.js';
import { createIndexedDbKeyStore } from './unlockKeyStore.js';
import { createVault, createVaultFromHex, unlockVault, zeroize } from '../core/keyring.js';
import { generateWalletMnemonic, isValidMnemonic, mnemonicSeed, deriveReceiveKey, keyFromPrivateHex } from '../core/derivation.js';
import { deriveKip22ReceiveKey, kip22RecordFromXonly } from '../core/kip22.js';
import { buildSendTransaction, planSendTransaction, signSendTransaction, p2pkScriptHex, sendFeeQuote } from '../core/sendTx.js';
import { reviewBuiltTransaction } from '../core/txReview.js';
import { buildAndSignCovenantSpend, p2shScriptHex, COVENANT_SPEND_PAYLOAD } from '../core/covenantSpend.js';
import { outputScriptForAddress } from '../../lib/redeemer/spendSighash.js';
import { reviewWalletPskt, signPsktWithKey } from './signPskt.js';
import { signPersonalMessage, signMessageWithKey, messageOptions, isPlainMessage } from '../core/signMessage.js';
import { sigOpCount } from '../../lib/redeemer/covenantRedeemer.js';
import { covenantClaimFeeSompi, claimWitnessBytes, quoteWalletFee, enforceWalletFee } from '../core/feeMass.js';
import { encodeKaspaAddress, ADDRESS_VERSION } from '../../lib/multiparty/kaspaAddress.js';
import { blake2b } from '@noble/hashes/blake2b';

const blake2b256 = (b) => blake2b(b, { dkLen: 32 });
const bytesToHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function sendPreviewBinding(preview) {
  const canonical = JSON.stringify(preview);
  return bytesToHex(blake2b256(new TextEncoder().encode(canonical)));
}

function hexFromString(hex) {
  const h = String(hex || '').trim().toLowerCase();
  if (h.length % 2 !== 0 || /[^0-9a-f]/.test(h)) throw new Error('Value is not even-length hex.');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Encode a 32-byte (hex) script hash as a mainnet P2SH address (version 8). */
function encodeP2sh(scriptHashHex) {
  return encodeKaspaAddress(hexFromString(scriptHashHex), { version: ADDRESS_VERSION.SCRIPT_HASH });
}

export const NETWORK = 'mainnet';

export const DEFAULT_SETTINGS = Object.freeze({
  autoLockMinutes: 0, // 0 = stay unlocked until the user locks or logs out
  dustFoldDisclose: true, // show the folded-dust line in send previews
});

export const VAULT_STORE_KEY = 'covex.vault.v1';
export const UNLOCK_SESSION_KEY = 'covex.unlock.v1';
export const VAULT_MUTATION_LOCK = 'covex.vault.mutation.v1';

const STORE_KEYS = Object.freeze({
  VAULT: VAULT_STORE_KEY,
  UNLOCK: UNLOCK_SESSION_KEY,
  SETTINGS: 'covex.settings.v1',
  // A revoked origin remains as a generation tombstone with no accountFingerprint. This lets
  // another wallet tab reject a CONNECT prompt captured before the revoke was committed.
  CONNECTIONS: 'covex.connections.v1',
});

const textBytes = (t) => new TextEncoder().encode(t);

// Audit W-02: the wrapping key is a non-extractable AES-GCM CryptoKey kept in the key store
// (IndexedDB in the browser). The stored record names it by keyId and never carries its bytes.
// The vault fingerprint and kind are bound as additional data, so a record cannot be moved onto
// another wallet's session.
async function wrapUnlockSecret(bytes, keyStore, kind, vaultFingerprint) {
  const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: textBytes(kind + ':' + vaultFingerprint) }, aesKey, bytes,
  ));
  await keyStore.put(keyId, aesKey);
  return { keyId, ivHex: bytesToHex(iv), ctHex: bytesToHex(ct) };
}

async function unwrapUnlockSecret(record, keyStore) {
  const iv = hexFromString(record.ivHex);
  const ct = hexFromString(record.ctHex);
  if (record.v === 2) {
    const aesKey = await keyStore.get(String(record.keyId || ''));
    if (!aesKey) throw new Error('The unlock key is gone.');
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: textBytes(record.kind + ':' + record.vaultFingerprint) }, aesKey, ct,
    ));
  }
  // Version 1 (before 2026-12-16) carried the key bytes in the record. Read once, then the
  // session is rewritten as version 2 and the bytes are gone.
  const keyBytes = hexFromString(record.wrappingKeyHex);
  const aesKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  zeroize(keyBytes);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct));
}

/**
 * @param {{get(key:string):Promise<any>, set(key:string,value:any):Promise<void>,
 * remove(key:string):Promise<void>}} storage
 * @param {{now?():number, kdfParams?:object, lockManager?:object|null,
 * requireCrossContextLock?:boolean, persistUnlock?:boolean}} [opts] - kdfParams and
 *        lockManager are TEST hooks; persistUnlock is the hosted-wallet stay-signed-in flag.
 *        production callers get the vault defaults and the browser's origin-scoped Web Locks.
 */
export function createSessionKeyring(storage, opts = {}) {
  const now = opts.now ?? (() => Date.now());
  const kdfParams = opts.kdfParams; // undefined in production = keyring defaults
  // Stay signed in needs somewhere to keep a non-extractable key. With no key store (no
  // IndexedDB) nothing is persisted and a reload locks, which fails closed.
  const unlockKeyStore = opts.persistUnlock === true
    ? (opts.unlockKeyStore === undefined ? createIndexedDbKeyStore() : opts.unlockKeyStore)
    : null;
  const persistUnlock = opts.persistUnlock === true && !!unlockKeyStore;
  const vaultLockManager = opts.lockManager === undefined
    ? globalThis.navigator?.locks
    : opts.lockManager;
  const requireCrossContextLock = opts.requireCrossContextLock ?? (
    typeof globalThis.window !== 'undefined' || typeof globalThis.location?.protocol === 'string'
  );
  let localVaultMutation = Promise.resolve();
  let unlockSessionWrite = Promise.resolve();
  let unlockFails = 0;
  let unlockBlockedUntil = 0;

  function enqueueUnlockSession(task) {
    const result = unlockSessionWrite.catch(() => {}).then(task);
    unlockSessionWrite = result.catch(() => {});
    return result;
  }

  // In-memory session (never serialized as plaintext). persistUnlock may wrap a copy.
  let seed = null;
  let hexKey = null; // imported 32-byte Schnorr key; mutually exclusive with seed
  let receive0 = null; // cached {address, xonlyHex, path} - PUBLIC P2PK identity
  let kip22Receive = null; // cached KIP-22 P2PKH-via-P2SH receive (purpose 22' or hex wrap)
  let unlockedVaultFingerprint = null;
  let lastActivity = 0;
  let sessionDropped = false;

  async function settings() {
    const s = await storage.get(STORE_KEYS.SETTINGS);
    return { ...DEFAULT_SETTINGS, ...(s || {}) };
  }

  function locked() {
    return seed === null && hexKey === null;
  }

  async function autoLockIfIdle() {
    if (locked()) return;
    const { autoLockMinutes } = await settings();
    if (autoLockMinutes > 0 && now() - lastActivity > autoLockMinutes * 60_000) {
      lock();
    }
  }

  function touch() {
    lastActivity = now();
  }

  function requireUnlocked() {
    if (locked()) throw new Error('The wallet is locked. Unlock it from the Covex Wallet popup.');
    touch();
  }

  function lock() {
    if (seed) zeroize(seed);
    if (hexKey) zeroize(hexKey);
    seed = null;
    hexKey = null;
    receive0 = null;
    kip22Receive = null;
    unlockedVaultFingerprint = null;
    sessionDropped = true;
    return enqueueUnlockSession(() => dropStoredSession());
  }

  // Remove the record first, then every wrapping key. Logout, idle lock and forget all end here.
  async function dropStoredSession() {
    await storage.remove(STORE_KEYS.UNLOCK);
    if (unlockKeyStore) { try { await unlockKeyStore.clear(); } catch { /* the record is already gone */ } }
  }

  async function persistUnlockSession() {
    if (!persistUnlock || locked()) return;
    const vaultFingerprint = await currentVaultFingerprint();
    if (!vaultFingerprint) return;
    const kind = hexKey ? 'hex' : 'seed';
    const secret = hexKey || seed;
    const wrapped = await wrapUnlockSecret(secret, unlockKeyStore, kind, vaultFingerprint);
    sessionDropped = false;
    await enqueueUnlockSession(async () => {
      if (!persistUnlock || locked() || sessionDropped) {
        // Dropped while we were wrapping: the new key must not outlive the session.
        try { await unlockKeyStore.remove(wrapped.keyId); } catch { /* best effort */ }
        return;
      }
      const previous = await storage.get(STORE_KEYS.UNLOCK);
      await storage.set(STORE_KEYS.UNLOCK, {
        v: 2,
        kind,
        vaultFingerprint,
        keyId: wrapped.keyId,
        ivHex: wrapped.ivHex,
        ctHex: wrapped.ctHex,
      });
      // The record now names the new key; the one it replaced is no longer needed.
      if (previous && previous.keyId && previous.keyId !== wrapped.keyId) {
        try { await unlockKeyStore.remove(previous.keyId); } catch { /* best effort */ }
      }
    });
  }

  async function rememberUntilLogout() {
    requireUnlocked();
    await persistUnlockSession();
    return { remembered: true };
  }

  async function restoreUnlockSession() {
    if (!persistUnlock || sessionDropped || !locked()) return;
    await unlockSessionWrite;
    if (!persistUnlock || sessionDropped || !locked()) return;
    const record = await storage.get(STORE_KEYS.UNLOCK);
    if (!record || (record.v !== 1 && record.v !== 2)) return;
    const vaultFingerprint = await currentVaultFingerprint();
    if (!vaultFingerprint || record.vaultFingerprint !== vaultFingerprint) {
      await dropStoredSession();
      return;
    }
    try {
      const secret = await unwrapUnlockSecret(record, unlockKeyStore);
      if (record.kind === 'hex') {
        if (secret.length !== 32) throw new Error('Unlock session is the wrong length.');
        const parsed = keyFromPrivateHex(bytesToHex(secret));
        zeroize(secret);
        hexKey = parsed.privateKey;
        seed = null;
        receive0 = { address: parsed.address, xonlyHex: parsed.xonlyHex, path: parsed.path };
        kip22Receive = kip22RecordFromXonly(parsed.xonlyHex, 'imported-hex-p2pkh');
      } else if (record.kind === 'seed') {
        if (secret.length !== 64) throw new Error('Unlock session is the wrong length.');
        seed = secret;
        hexKey = null;
        const k = deriveReceiveKey(seed, 0);
        const k22 = deriveKip22ReceiveKey(seed, 0);
        zeroize(k.privateKey);
        zeroize(k22.privateKey);
        receive0 = { address: k.address, xonlyHex: k.xonlyHex, path: k.path };
        kip22Receive = {
          address: k22.address,
          xonlyHex: k22.xonlyHex,
          path: k22.path,
          redeemHex: k22.redeemHex,
          prevSpkHex: k22.prevSpkHex,
        };
      } else {
        zeroize(secret);
        throw new Error('Unlock session kind is unknown.');
      }
      unlockedVaultFingerprint = vaultFingerprint;
      touch();
      // A version 1 record still held the key bytes. Rewrite it now as version 2.
      if (record.v === 1) { try { await persistUnlockSession(); } catch { await dropStoredSession(); } }
    } catch {
      await dropStoredSession();
    }
  }

  async function hasVault() {
    return !!(await storage.get(STORE_KEYS.VAULT));
  }

  function withLocalVaultMutation(task) {
    const result = localVaultMutation.catch(() => {}).then(task);
    localVaultMutation = result.catch(() => {});
    return result;
  }

  /** Serialise wallet access/replacement across every tab/worker on this wallet origin. Web Locks
   *  are available in current Chrome Android, Firefox Android, Safari/iOS 15.4+, and Edge.
   * A real browser without them must fail closed: a process-local mutex cannot prevent two
   *  tabs from both creating a different vault and leaving one user with an orphaned wallet. */
  function withVaultMutation(task) {
    if (vaultLockManager?.request) {
      return vaultLockManager.request(
        VAULT_MUTATION_LOCK,
        { mode: 'exclusive' },
        () => withLocalVaultMutation(task),
      );
    }
    if (requireCrossContextLock) {
      throw new Error('This browser cannot safely access or replace a wallet because cross-tab locking is unavailable. Update the browser and try again.');
    }
    // Non-browser callers are unit tests and server-side tooling. Keep them deterministic while
    // production browser contexts above refuse any unsafe cross-context mutation.
    return withLocalVaultMutation(task);
  }

  /** Erase the stored wallet so a different one can be created or imported in its place.
   *
   * This exists because create() and importMnemonic() refuse while a vault is present and told
   * the user to "remove it in settings" - and nothing in settings could. That left the only
   * screen a returning user sees, the unlock screen, as a dead end for anyone who wanted a
   * second wallet or had forgotten the passphrase to the first.
   *
   * IRREVERSIBLE, and deliberately blunt about it. The vault is the ONLY copy of the key on this
   * device; erasing it without the written recovery phrase erases access to whatever it holds.
   * The caller must pass { confirm: true }, which is not security theatre - it is the difference
   * between a UI that can do this by accident and one that cannot.
   *
   * Connections go with it: a site approved for the OLD account must not silently carry over to
   * a new one, which would let a dapp keep a permission the user granted to different funds.
   */
  async function forgetWallet(opts = {}) {
    if (!opts || opts.confirm !== true) {
      throw new Error('forgetWallet needs an explicit { confirm: true }: it erases the stored wallet.');
    }
    return withVaultMutation(async () => {
      lock();
      await storage.remove(STORE_KEYS.VAULT);
      await storage.remove(STORE_KEYS.CONNECTIONS);
      return { removed: true };
    });
  }

  /** Create a brand-new wallet. Returns the mnemonic EXACTLY ONCE, for the write-down
   *  screen; it is never returned again by any call. */
  async function create(passphrase, words = 24) {
    return withVaultMutation(async () => {
      if (await hasVault()) {
        throw new Error('A wallet already exists on this device. Use "Use a different wallet" to erase it first - and write down its recovery phrase before you do, because erasing it is permanent.');
      }
      const mnemonic = generateWalletMnemonic(words);
      const vault = await createVault(mnemonic, passphrase, kdfParams);
      // The empty check is inside the cross-context lock and the lock remains held through this
      // commit, so two tabs can never both report that their different wallet was persisted.
      await storage.set(STORE_KEYS.VAULT, vault);
      await unlockWith(mnemonic);
      return { mnemonic, address: receive0.address };
    });
  }

  /** Import an existing mnemonic. The mnemonic is validated, encrypted, and dropped. */
  async function importMnemonic(mnemonic, passphrase) {
    if (!isValidMnemonic(mnemonic)) {
      throw new Error('Not a valid mnemonic: a word is misspelled, missing, or the checksum fails.');
    }
    return withVaultMutation(async () => {
      if (await hasVault()) {
        throw new Error('A wallet already exists on this device. Use "Use a different wallet" to erase it first - and write down its recovery phrase before you do, because erasing it is permanent.');
      }
      const vault = await createVault(mnemonic, passphrase, kdfParams);
      await storage.set(STORE_KEYS.VAULT, vault);
      await unlockWith(mnemonic);
      await persistUnlockSession();
      return { address: receive0.address };
    });
  }

  /** Replace the current vault in one origin-wide critical section.
   *
   * Creating the encrypted envelope happens before any persisted mutation. Connections are
   * cleared before the single vault commit, so a storage failure leaves either the old vault
   * (with no stale permissions) or the complete new vault. There is never an erased-vault gap
   * for a second tab or a double-tap to observe. */
  async function replaceMnemonic(mnemonic, passphrase, opts = {}) {
    if (!opts || opts.confirm !== true) {
      throw new Error('replaceMnemonic needs an explicit { confirm: true }: it replaces the stored wallet.');
    }
    if (!isValidMnemonic(mnemonic)) {
      throw new Error('Not a valid mnemonic: a word is misspelled, missing, or the checksum fails.');
    }
    return withVaultMutation(async () => {
      if (!(await hasVault())) {
        throw new Error('There is no stored wallet to replace. Create or import one instead.');
      }
      const vault = await createVault(mnemonic, passphrase, kdfParams);
      await storage.remove(STORE_KEYS.CONNECTIONS);
      await storage.set(STORE_KEYS.VAULT, vault);
      lock();
      await unlockWith(mnemonic);
      await persistUnlockSession();
      return { address: receive0.address };
    });
  }

  /** Replace the current vault with a 32-byte hex private key from another Kaspa wallet. */
  async function replaceHex(privateKeyHex, passphrase, opts = {}) {
    if (!opts || opts.confirm !== true) {
      throw new Error('replaceHex needs an explicit { confirm: true }: it replaces the stored wallet.');
    }
    const parsed = keyFromPrivateHex(privateKeyHex);
    zeroize(parsed.privateKey);
    return withVaultMutation(async () => {
      if (!(await hasVault())) {
        throw new Error('There is no stored wallet to replace. Create or import one instead.');
      }
      const vault = await createVaultFromHex(privateKeyHex, passphrase, kdfParams);
      await storage.remove(STORE_KEYS.CONNECTIONS);
      await storage.set(STORE_KEYS.VAULT, vault);
      lock();
      await unlockWithHex(privateKeyHex, JSON.stringify(vault));
      await persistUnlockSession();
      return { address: receive0.address };
    });
  }

  /** Import a 32-byte hex private key from another Kaspa wallet. */
  async function importHex(privateKeyHex, passphrase) {
    const parsed = keyFromPrivateHex(privateKeyHex);
    zeroize(parsed.privateKey);
    return withVaultMutation(async () => {
      if (await hasVault()) {
        throw new Error('A wallet already exists on this device. Use "Use a different wallet" to erase it first - and write down its recovery phrase before you do, because erasing it is permanent.');
      }
      const vault = await createVaultFromHex(privateKeyHex, passphrase, kdfParams);
      await storage.set(STORE_KEYS.VAULT, vault);
      await unlockWithHex(privateKeyHex, JSON.stringify(vault));
      await persistUnlockSession();
      return { address: receive0.address };
    });
  }

  async function unlockWith(mnemonic, vaultFingerprint = null) {
    seed = mnemonicSeed(mnemonic);
    const k = deriveReceiveKey(seed, 0);
    const k22 = deriveKip22ReceiveKey(seed, 0);
    zeroize(k.privateKey);
    zeroize(k22.privateKey);
    receive0 = { address: k.address, xonlyHex: k.xonlyHex, path: k.path };
    kip22Receive = {
      address: k22.address,
      xonlyHex: k22.xonlyHex,
      path: k22.path,
      redeemHex: k22.redeemHex,
      prevSpkHex: k22.prevSpkHex,
    };
    unlockedVaultFingerprint = vaultFingerprint || await currentVaultFingerprint();
    touch();
  }

  async function unlockWithHex(privateKeyHex, vaultFingerprint = null) {
    const parsed = keyFromPrivateHex(privateKeyHex);
    hexKey = parsed.privateKey;
    seed = null;
    receive0 = { address: parsed.address, xonlyHex: parsed.xonlyHex, path: parsed.path };
    kip22Receive = kip22RecordFromXonly(parsed.xonlyHex, 'imported-hex-p2pkh');
    unlockedVaultFingerprint = vaultFingerprint || await currentVaultFingerprint();
    touch();
  }

  function activeKey() {
    requireUnlocked();
    if (hexKey) {
      return { privateKey: hexKey.slice(), address: receive0.address, xonlyHex: receive0.xonlyHex, path: receive0.path };
    }
    return deriveReceiveKey(seed, 0);
  }

  async function unlock(passphrase) {
    return withVaultMutation(async () => {
      const wait = unlockBlockedUntil - now();
      if (wait > 0) {
        throw new Error('Wait a moment after a failed unlock, then try again.');
      }
      const vault = await storage.get(STORE_KEYS.VAULT);
      if (!vault) throw new Error('No wallet exists yet. Create or import one first.');
      // Hold the same origin-wide lock used by replace/remove through the KDF and in-memory
      // unlock. Otherwise a second tab can remove this vault after the read but before the KDF
      // finishes, leaving this tab unlocked with a key the device no longer persists.
      let opened;
      try {
        opened = await unlockVault(vault, passphrase); // throws its own honest refusal
      } catch (err) {
        unlockFails += 1;
        const delay = Math.min(30_000, 1_000 * (2 ** (unlockFails - 1)));
        unlockBlockedUntil = now() + delay;
        throw err;
      }
      unlockFails = 0;
      unlockBlockedUntil = 0;
      if (opened.kind === 'hex') {
        await unlockWithHex(bytesToHex(opened.privateKey), JSON.stringify(vault));
        zeroize(opened.privateKey);
      } else {
        await unlockWith(opened.mnemonic, JSON.stringify(vault));
        zeroize(opened.seed);
        zeroize(opened.entropy);
      }
      await persistUnlockSession();
      return { address: receive0.address };
    });
  }

  /** The popup's one status call. Carries no secrets. */
  async function getState() {
    return withVaultMutation(async () => {
      if (locked()) await restoreUnlockSession();
      await retainCurrentUnlockedVault();
      await autoLockIfIdle();
      return {
        hasVault: await hasVault(),
        locked: locked(),
        network: NETWORK,
        address: locked() ? null : receive0.address,
        receiveAddress: locked() ? null : (kip22Receive?.address || receive0.address),
        kip22Address: locked() ? null : (kip22Receive?.address || null),
        p2pkAddress: locked() ? null : receive0.address,
        settings: await settings(),
      };
    });
  }

  async function setSettings(patch) {
    if (!patch || typeof patch !== 'object') throw new Error('settings patch must be an object');
    const current = await settings();
    const next = { ...current };
    if (patch.autoLockMinutes !== undefined) {
      const v = Number(patch.autoLockMinutes);
      if (!Number.isInteger(v) || v < 0 || v > 24 * 60) {
        throw new Error('autoLockMinutes must be an integer between 0 (never) and 1440.');
      }
      next.autoLockMinutes = v;
    }
    if (patch.dustFoldDisclose !== undefined) next.dustFoldDisclose = !!patch.dustFoldDisclose;
    await storage.set(STORE_KEYS.SETTINGS, next);
    return next;
  }

  function receiveAddress() {
    requireUnlocked();
    return {
      address: kip22Receive?.address || receive0.address,
      path: kip22Receive?.path || receive0.path,
      signingAddress: receive0.address,
      kip22Address: kip22Receive?.address || null,
      p2pkAddress: receive0.address,
    };
  }

  function spendAddresses() {
    requireUnlocked();
    const out = [receive0.address];
    if (kip22Receive?.address && kip22Receive.address !== receive0.address) {
      out.push(kip22Receive.address);
    }
    return out;
  }

  // ── Page connections (origin -> approved) ────────────────────────────────────
  async function connections() {
    return (await storage.get(STORE_KEYS.CONNECTIONS)) || {};
  }

  function normalizeAccountFingerprint(value) {
    return String(value || '').trim().toLowerCase();
  }

  function currentAccountFingerprint() {
    return locked() ? null : normalizeAccountFingerprint(receive0?.address);
  }

  async function currentVaultFingerprint() {
    const vault = await storage.get(STORE_KEYS.VAULT);
    return vault ? JSON.stringify(vault) : null;
  }

  /** Drop an in-memory key when another wallet tab replaced the persisted vault. Callers hold
   *  VAULT_MUTATION_LOCK, so the comparison cannot race the replacement commit. */
  async function retainCurrentUnlockedVault() {
    if (locked()) return false;
    const current = await currentVaultFingerprint();
    if (!unlockedVaultFingerprint || unlockedVaultFingerprint !== current) {
      lock();
      return false;
    }
    return true;
  }

  function connectionGeneration(connection) {
    if (connection?.generation === undefined) return 0; // legacy connected records
    const generation = Number(connection.generation);
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new Error('The stored connection generation is invalid. Disconnect this site and try again.');
    }
    return generation;
  }

  function assertConnectionOrigin(origin) {
    if (typeof origin !== 'string' || !/^https?:\/\//.test(origin)) {
      throw new Error('connection origin must be an http(s) origin');
    }
  }

  /** Capture the wallet identity attached to a connection prompt. The encrypted-vault
   *  fingerprint is kept inside the wallet and lets a prompt opened for wallet A fail closed
   *  if another tab replaces it with wallet B before the user approves. */
  async function connectionApprovalSnapshot(origin) {
    assertConnectionOrigin(origin);
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      const all = await connections();
      return {
        vaultFingerprint: await currentVaultFingerprint(),
        accountFingerprint: currentAccountFingerprint(),
        connectionGeneration: connectionGeneration(all[origin]),
      };
    });
  }

  async function isConnected(origin) {
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      const connection = (await connections())[origin];
      const approvedAccount = normalizeAccountFingerprint(connection?.accountFingerprint);
      if (!approvedAccount) return false;
      const currentAccount = currentAccountFingerprint();
      return !currentAccount || currentAccount === approvedAccount;
    });
  }

  /** Bind a privileged request to the durable grant that admitted it. A revoke followed by a
   *  reconnect to the same account advances the generation, so old approval cards cannot be
   *  replayed even though their account fingerprint still matches. */
  async function connectionAuthorizationSnapshot(origin) {
    assertConnectionOrigin(origin);
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      const connection = (await connections())[origin];
      const accountFingerprint = normalizeAccountFingerprint(connection?.accountFingerprint);
      const currentAccount = currentAccountFingerprint();
      if (!accountFingerprint || (currentAccount && currentAccount !== accountFingerprint)) {
        throw new Error('Not connected. Call requestAccounts first.');
      }
      return {
        vaultFingerprint: await currentVaultFingerprint(),
        accountFingerprint,
        connectionGeneration: connectionGeneration(connection),
      };
    });
  }

  /** Called by the WORKER after the user approved the popup prompt - never directly by
   *  a page message. The worker enforces that ordering. */
  async function approveConnection(origin, expected = null) {
    assertConnectionOrigin(origin);
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      await autoLockIfIdle();
      requireUnlocked();
      const accountFingerprint = currentAccountFingerprint();
      const vaultFingerprint = await currentVaultFingerprint();
      if (expected?.vaultFingerprint && expected.vaultFingerprint !== vaultFingerprint) {
        throw new Error('The wallet changed while this connection request was waiting. Reconnect the site and request access again.');
      }
      const expectedAccount = normalizeAccountFingerprint(expected?.accountFingerprint);
      if (expectedAccount && expectedAccount !== accountFingerprint) {
        throw new Error('The active wallet account changed while this connection request was waiting. Reconnect the site and request access again.');
      }
      const all = { ...(await connections()) };
      const generation = connectionGeneration(all[origin]);
      const expectedGeneration = expected
        ? Number(expected.connectionGeneration ?? 0)
        : generation;
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
        throw new Error('The connection request has an invalid authorization generation. Request access again.');
      }
      if (expectedGeneration !== generation) {
        throw new Error('This site was disconnected while the connection request was waiting. Request access again.');
      }
      const grant = { connectedAt: now(), accountFingerprint, generation };
      all[origin] = grant;
      try {
        await storage.set(STORE_KEYS.CONNECTIONS, all);
      } catch (error) {
        // Stay under the same cross-tab lock while resolving an adapter that may have committed
        // and then thrown. If this exact grant is visible, replace it with the next-generation
        // tombstone before any other tab can approve. Semantic refusals above never reach here.
        try {
          const observed = { ...(await connections()) };
          const current = observed[origin];
          if (
            current?.connectedAt === grant.connectedAt
            && current?.accountFingerprint === grant.accountFingerprint
            && connectionGeneration(current) === grant.generation
          ) {
            observed[origin] = { generation: generation + 1, revokedAt: now() };
            await storage.set(STORE_KEYS.CONNECTIONS, observed);
          }
        } catch { /* the original storage error remains the honest result */ }
        throw error;
      }
    });
  }

  /** Remove a connection if a later approval step fails. This is intentionally idempotent:
   *  the worker uses it as rollback after an ambiguous storage error. */
  async function revokeConnection(origin) {
    assertConnectionOrigin(origin);
    return withVaultMutation(async () => {
      const all = { ...(await connections()) };
      const generation = connectionGeneration(all[origin]);
      if (generation === Number.MAX_SAFE_INTEGER) {
        throw new Error('The stored connection generation cannot advance safely.');
      }
      all[origin] = { generation: generation + 1, revokedAt: now() };
      await storage.set(STORE_KEYS.CONNECTIONS, all);
    });
  }

  async function accountsFor(origin) {
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      await autoLockIfIdle();
      if (locked()) return [];
      const connection = (await connections())[origin];
      const approvedAccount = normalizeAccountFingerprint(connection?.accountFingerprint);
      const currentAccount = currentAccountFingerprint();
      if (!approvedAccount || !currentAccount || approvedAccount !== currentAccount) return [];
      return [receive0.address];
    });
  }

  async function spendAddressesFor(origin) {
    const accounts = await accountsFor(origin);
    if (accounts.length === 0) return [];
    return spendAddresses();
  }

  async function stealthReceiveFor(origin) {
    const accounts = await accountsFor(origin);
    if (accounts.length === 0) return null;
    return kip22Receive?.address || receive0.address;
  }

  /** Revalidate a site's account binding and run its final signing step under the same
   *  origin-wide lock used by vault replacement. A replacement can happen before or after
   *  this critical section, never between its final account check and signature creation. */
  async function withConnectedAccount(origin, expectedBinding, task) {
    if (typeof task !== 'function') throw new Error('withConnectedAccount needs an action');
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      await autoLockIfIdle();
      if (locked()) throw new Error('The wallet is locked. Unlock it before approving this request.');
      const connection = (await connections())[origin];
      const approvedAccount = normalizeAccountFingerprint(connection?.accountFingerprint);
      const currentAccount = currentAccountFingerprint();
      const expectedAccount = expectedBinding && typeof expectedBinding === 'object'
        ? expectedBinding.accountFingerprint
        : expectedBinding;
      const expected = normalizeAccountFingerprint(expectedAccount);
      const expectedGeneration = expectedBinding && typeof expectedBinding === 'object'
        ? Number(expectedBinding.connectionGeneration)
        : null;
      const expectedVault = expectedBinding && typeof expectedBinding === 'object'
        ? expectedBinding.vaultFingerprint
        : null;
      const vaultMismatch = typeof expectedVault === 'string'
        && expectedVault !== await currentVaultFingerprint();
      const generationMismatch = expectedGeneration !== null && (
        !Number.isSafeInteger(expectedGeneration)
        || expectedGeneration < 0
        || expectedGeneration !== connectionGeneration(connection)
      );
      if (
        !approvedAccount
        || !currentAccount
        || approvedAccount !== currentAccount
        || (expected && expected !== currentAccount)
        || generationMismatch
        || vaultMismatch
      ) {
        throw new Error('The wallet or connected account changed while this request was waiting. Reconnect the site and request the action again.');
      }
      touch();
      return task(receive0.address);
    });
  }

  /** Run a wallet-owned final signing action only while this tab's unlocked key still matches
   *  the persisted vault. Hosted wallet tabs share storage, so replacement in one tab must
   *  invalidate Send and Recover confirmations already open in another. */
  async function withCurrentWallet(task) {
    if (typeof task !== 'function') throw new Error('withCurrentWallet needs an action');
    return withVaultMutation(async () => {
      await retainCurrentUnlockedVault();
      await autoLockIfIdle();
      requireUnlocked();
      return task();
    });
  }

  /** The x-only public key behind the connected account, for KasWare-parity getPublicKey.
   * Same gate as accountsFor: locked or unconnected answers nothing. */
  async function publicKeyFor(origin) {
    return withConnectedAccount(origin, null, () => receive0.xonlyHex);
  }

  // ── Send (popup-driven) ──────────────────────────────────────────────────────
  /** Build a send for the CONFIRMATION SCREEN. Fetches nothing: the popup supplies the
   *  UTXOs it fetched (core's fetchAddressUtxos), keeping this module network-free.
   *
   *  CHANGE RETURNS TO THE KIP-22 RECEIVE ADDRESS. The wallet scans that address and
   *  the older P2PK signing address together, so change stays visible and spendable.
   *  Returning change to the hidden-key address keeps the public key off the new
   *  output until the next spend. */
  function decorateSpendUtxos(utxos) {
    requireUnlocked();
    return (utxos || []).map((u, i) => {
      const kind = u.scriptKind === 'kip22' ? 'kip22' : 'p2pk';
      if (kind === 'kip22') {
        if (!kip22Receive) throw new Error(`Coin ${i + 1} is a KIP-22 output but this wallet has no hidden-key receive address.`);
        return {
          ...u,
          scriptKind: 'kip22',
          xonlyHex: kip22Receive.xonlyHex,
          redeemHex: kip22Receive.redeemHex,
          prevSpkHex: kip22Receive.prevSpkHex,
        };
      }
      return {
        ...u,
        scriptKind: 'p2pk',
        xonlyHex: receive0.xonlyHex,
        prevSpkHex: p2pkScriptHex(receive0.xonlyHex),
      };
    });
  }

  function makeBuilt({ utxos, toAddress, amountSompi, feeSompi, note }) {
    const input = {
      utxos: decorateSpendUtxos(utxos),
      toAddress,
      amountSompi,
      ...(note ? { note } : {}),
      changeAddress: receive0.address, //  change stays on the address every reader scans (was KIP-22, unseen by balance, sites and coin merges)
      senderXonlyHex: receive0.xonlyHex,
    };
    if (feeSompi == null) return planSendTransaction(input);
    const built = buildSendTransaction({ ...input, feeSompi });
    return { ...built, feeQuote:sendFeeQuote(built) };
  }

  /** Build a send for the CONFIRMATION SCREEN. Returns a JSON-SAFE PREVIEW ONLY: every
   *  number the user must see before any signature exists, no BigInt, no built object.
   *
   *  NO built transaction crosses the wire, by design (hostile-critic hardening). The
   *  old shape returned a `built` object with BigInt fields for the popup to hand back to
   *  confirmSend; that both broke chrome.runtime serialization (BigInt is unclonable) and
   *  opened a trust gap (the worker would sign whatever sighashes came back). confirmSend
   *  now rebuilds from the SAME parameters and signs atomically, so what is signed is what
   *  the worker itself just built, and the preview is only ever a display copy. */
  function buildSend(params) {
    requireUnlocked();
    const built = makeBuilt(params);
    const baseFeeSompi = built.feeSompi;
    const preview = {
      from: kip22Receive?.address || receive0.address,
      to: params.toAddress,
      amountSompi: built.outputs[0].valueSompi.toString(),
      feeSompi: baseFeeSompi.toString(),
      feePolicy: built.feePolicy || 'explicit',
      feeQuote: built.feeQuote,
      totalFeeSompi: (baseFeeSompi + built.foldedDustSompi).toString(),
      totalDebitSompi: (built.totalInSompi - built.changeSompi).toString(),
      changeSompi: built.changeSompi.toString(),
      foldedDustSompi: built.foldedDustSompi.toString(),
      totalInSompi: built.totalInSompi.toString(),
      inputs: built.inputs.map((input, index) => ({
        transactionId: input.transactionId,
        outputIndex: input.index,
        amountSompi: input.amountSompi.toString(),
        sequence: input.sequence.toString(),
        sigOpCount: input.sigOpCount,
        signingDigest: built.sighashes[index],
      })),
      outputs: built.outputs.map((output) => ({
        address: output.address,
        amountSompi: output.valueSompi.toString(),
        scriptVersion: output.version,
        scriptHex: output.scriptHex,
      })),
      network: NETWORK,
      // The note is part of what is signed, so it is part of the reviewed preview.
      ...(built.note ? { note: built.note } : {}),
    };
    const review = reviewBuiltTransaction(built, {
      network: NETWORK,
      amountSompi: params.amountSompi,
      feeSompi: built.feeSompi,
      toAddress: params.toAddress,
      changeAddress: receive0.address, //  change stays on the address every reader scans (was KIP-22, unseen by balance, sites and coin merges)
    }, 'Sign this Covex Wallet send');
    if (!review.ok) throw new Error(review.error);
    return {
      preview: { ...preview, binding: sendPreviewBinding(preview), reviewLines: review.lines },
    };
  }

  // Journal writes and handoff checks can suspend before dispatch. Preserve
  // the exact JSON verified after signing throughout that interval.
  function immutablePayment(value) {
    if (value && typeof value === 'object') {
      for (const part of Object.values(value)) immutablePayment(part);
      Object.freeze(value);
    }
    return value;
  }

  /** Rebuild from the same parameters and sign, atomically. The WORKER calls this only
   * from the popup's explicit confirm - a page can never reach it. Deterministic:
   *  buildSendTransaction's selection is a stable largest-first sort, so the same utxos +
   *  params produce byte-identical inputs/outputs, and the signature is over the tx the
   *  worker just built from scratch, never a client-supplied one. */
  function confirmSend(params) {
    requireUnlocked();
    const built = makeBuilt(params);
    const k = activeKey();
    const k22 = kip22SigningKey();
    try {
      const signed = signSendTransaction(built, { p2pk: k.privateKey, kip22: k22.privateKey }, {
        network: NETWORK,
        amountSompi: params.amountSompi,
        feeSompi: built.feeSompi,
        toAddress: params.toAddress,
        changeAddress: receive0.address, //  change stays on the address every reader scans (was KIP-22, unseen by balance, sites and coin merges)
      });
      return immutablePayment(signed);
    } finally {
      zeroize(k.privateKey);
      if (k22.privateKey !== k.privateKey) zeroize(k22.privateKey);
    }
  }

  function kip22SigningKey() {
    requireUnlocked();
    if (hexKey) {
      return {
        privateKey: hexKey.slice(),
        address: kip22Receive.address,
        xonlyHex: kip22Receive.xonlyHex,
        path: kip22Receive.path,
      };
    }
    return deriveKip22ReceiveKey(seed, 0);
  }

  // ── Dapp signing request (signPskt) ─────────────────────────────────────────
  // The call Covex makes to redeem or deploy a covenant. Split in two on purpose:
  //
  //   signPsktSummary  reads the request and returns what the APPROVAL SCREEN shows - the
  //                    amounts, the fee, and the exact digests that would be signed. It needs
  //                    no key and signs nothing, so a locked wallet can still describe what is
  //                    being asked of it.
  //   signPskt         does the signing, and only ever from the approval surface's explicit
  //                    confirm - never from a page message (workerRouter parks a SIGN_PSKT for
  //                    approval and the popup settles it; the hosted router does the same).
  //
  // The signature is over a digest recomputed HERE from the transaction, never over a digest
  // the caller supplies. A dapp therefore cannot get a signature over anything except a
  // transaction it has shown the wallet in full.
  function signPsktSummary({ txJsonString, options }) {
    const { summary, digests } = reviewWalletPskt({ txJsonString, options });
    // The consensus signature omits fields such as the compute budget and
    // existing witnesses. Bind those to this approval without changing the
    // digest or the transaction returned to the calling application.
    const reviewBinding = sendPreviewBinding({ network: NETWORK, txJsonString, options, feeQuote: summary.feeQuote });
    return { summary, digests: digests.map(digest => ({ ...digest, reviewBinding })) };
  }

  /** Sign a personal message (the Kaspa domain-separated scheme, see core/signMessage.js).
   * Approval-gated like every signature: the router parks it and the surface confirms. */
  function signMessage({ message, options }) {
    requireUnlocked();
    // Wallet stream G10: options pick the hash (personal, sha256, blake2b), the scheme and the
    // encoding. The wallet hashes the message itself; it never signs a digest it is handed.
    const opts = messageOptions(options);
    const k = activeKey();
    try {
      if (!isPlainMessage(opts)) return signMessageWithKey(String(message ?? ''), k.privateKey, opts);
      return signPersonalMessage(String(message ?? ''), k.privateKey);
    } finally {
      zeroize(k.privateKey);
    }
  }

  function signPskt({ txJsonString, options }, expectedDigests) {
    requireUnlocked();
    const { digests } = signPsktSummary({ txJsonString, options });
    if (JSON.stringify(digests) !== JSON.stringify(expectedDigests)) {
      throw new Error('Transaction changed since the preview. Review it again before signing.');
    }
    const k = activeKey();
    try {
      return signPsktWithKey({ txJsonString, options, privateKey: k.privateKey });
    } finally {
      zeroize(k.privateKey);
    }
  }

  // ── Native covenant redeem (the wallet's own /recover) ───────────────────────
  // The differentiator: this wallet SIGNS a custom P2SH covenant input itself. The
  // caller supplies the redeem hex, the kind + branch, the preimage (for hashlock/htlc),
  // the destination, and the P2SH UTXOs it fetched for the covenant's address. The worker
  // derives the address the redeem locks to (so the user can confirm the covenant is the
  // one they mean) and builds+signs the claim purely.
  function covenantAddressFor(redeemHex) {
    const redeem = hexFromString(redeemHex);
    const spkHex = p2shScriptHex(redeem, blake2b256); // aa20<hash>87
    const scriptHash = spkHex.slice(4, 4 + 64); // the 32-byte blake2b of the redeem
    // Re-encode as a P2SH (version 8) mainnet address so the user sees the covenant's
    // own address, the one their UTXOs are locked to.
    return encodeP2sh(scriptHash);
  }

  function covenantParams({ redeemHex, kind, branch, preimageHex, utxos, toAddress, feeSompi, satisfierExtra }) {
    if (typeof redeemHex !== 'string' || !/^[0-9a-f]+$/i.test(redeemHex) || redeemHex.length < 2) {
      throw new Error('Enter the covenant redeem script as hex.');
    }
    assertOpcodeOperation(redeemHex, {network:NETWORK, operation:'recover'});
    const preimage = preimageHex ? hexFromString(preimageHex) : undefined;
    if (!Array.isArray(utxos) || !utxos.length) throw new Error('No covenant coins available. Refresh the claim.');
    const expected = p2shScriptHex(hexFromString(redeemHex), blake2b256);
    const seen = new Set();
    let totalIn = 0n;
    for (const coin of utxos) {
      const outpoint = String(coin.txid).toLowerCase() + ':' + coin.index;
      if (!/^[0-9a-f]{64}$/i.test(coin.txid) || !Number.isSafeInteger(coin.index) ||
          coin.index < 0 || coin.index > 0xffffffff || seen.has(outpoint) ||
          !/^[1-9]\d{0,19}$/.test(String(coin.amountSompi)) ||
          (typeof coin.amountSompi === 'number' && !Number.isSafeInteger(coin.amountSompi)) ||
          coin.reorged || coin.covenantId || (coin.scriptHex !== undefined && coin.scriptHex !== expected)) {
        throw new Error('An input is invalid, repeated or no longer at this covenant. Refresh the claim.');
      }
      seen.add(outpoint);
      totalIn += BigInt(coin.amountSompi);
    }
    if (totalIn > 0xffffffffffffffffn) throw new Error('Claim inputs exceed the supported amount.');
    const automatic = feeSompi === undefined || feeSompi === null;
    if (!automatic && (!/^[1-9]\d{0,19}$/.test(String(feeSompi)) ||
        (typeof feeSompi === 'number' && !Number.isSafeInteger(feeSompi)))) {
      throw new Error('The claim fee must be an exact positive integer.');
    }
    // A MISSING FEE IS PRICED, NOT GUESSED. This defaulted to a flat 10000 sompi, which the
    // node rejects for anything but the smallest shape ("under the required amount... for
    // compute mass"), and it did so silently: the caller looked correct and the transaction
    // died at broadcast blaming the fee. Absent an explicit fee, price the actual claim shape.
    const fee = automatic
      ? covenantClaimFeeSompi(redeemHex.length / 2, sigOpCount(kind, satisfierExtra || {}),
        COVENANT_SPEND_PAYLOAD.length, utxos.length, outputScriptForAddress(toAddress).scriptHex.length / 2, preimage?.length || 0)
      : BigInt(String(feeSompi));
    if (totalIn <= fee) throw new Error('The covenant UTXOs do not cover the fee.');
    const ops = sigOpCount(kind, satisfierExtra || {});
    const quoteInput = {
      version:0, payloadLen:COVENANT_SPEND_PAYLOAD.length,
      inputs:utxos.map(u => ({ value:u.amountSompi,scriptLen:expected.length/2,sigOps:ops,
        sigScriptLen:claimWitnessBytes(redeemHex.length/2,ops,preimage?.length || 0) })),
      outputs:[{value:totalIn-fee,scriptLen:outputScriptForAddress(toAddress).scriptHex.length / 2}],
    };
    const feeQuote = enforceWalletFee(quoteWalletFee(quoteInput));
    return {
      feeQuote, quoteInput,
      redeemHex: redeemHex.toLowerCase(),
      kind,
      branch,
      preimage,
      utxos,
      toAddress,
      automatic,
      amountSompi: (totalIn - fee).toString(),
      feeSompi: fee.toString(),
      satisfierExtra,
    };
  }

  /** Preview a covenant redeem: the covenant address, the destination, the amount the
   *  claim returns (all UTXOs minus fee), the fee, and the kind - all before any
   *  signature exists. JSON-safe. */
  function covenantPreview(input) {
    requireUnlocked();
    const p = covenantParams(input);
    const prevSpkHex = p2shScriptHex(hexFromString(p.redeemHex), blake2b256);
    const out = outputScriptForAddress(p.toAddress);
    const amount = BigInt(p.amountSompi);
    const fee = BigInt(p.feeSompi);
    const review = reviewBuiltTransaction({
      inputs: (p.utxos || []).map((u) => ({
        transactionId: String(u.txid || '').trim().toLowerCase(),
        index: Number(u.index),
        amountSompi: u.amountSompi,
        prevSpkHex,
      })),
      outputs: [{ valueSompi: amount, version: out.version, scriptHex: out.scriptHex, address: p.toAddress }],
      feeSompi: fee,
      foldedDustSompi: 0n,
      lockTime: 0n,
    }, {
      network: NETWORK,
      amountSompi: amount,
      toAddress: p.toAddress,
      feeSompi: fee,
    }, 'Sign this covenant spend');
    if (!review.ok) throw new Error(review.error);
    return {
      preview: {
        binding: sendPreviewBinding({
          network: NETWORK, signer: receive0.address, kind: p.kind, branch: p.branch, redeem: p.redeemHex,
          destination: p.toAddress, fee: p.feeSompi, automatic: p.automatic, feeQuote: p.feeQuote,
          inputs: p.utxos.map(u => [u.txid, u.index, String(u.amountSompi)]),
          preimage: p.preimage, extra: p.satisfierExtra,
        }),
        covenantAddress: covenantAddressFor(p.redeemHex),
        kind: p.kind,
        branch: p.branch || null,
        to: p.toAddress,
        amountSompi: p.amountSompi,
        feeSompi: p.feeSompi,
        feeQuote: p.feeQuote,
        utxoCount: (p.utxos || []).length,
        network: NETWORK,
        reviewLines: review.lines,
      },
    };
  }

  /** Build + sign + return the covenant claim, atomically, from the same input the
   *  preview used. Popup-confirm only. */
  function covenantRedeem(input) {
    requireUnlocked();
    const p = covenantParams(input);
    const k = activeKey();
    try {
      const { restTransaction } = buildAndSignCovenantSpend({
        redeemHex: p.redeemHex,
        utxos: p.utxos,
        toAddress: p.toAddress,
        amountSompi: p.amountSompi,
        kind: p.kind,
        branch: p.branch,
        preimage: p.preimage,
        blake2b256,
        privateKey: k.privateKey,
        satisfierExtra: p.satisfierExtra,
      });
      const tx = restTransaction.transaction;
      const out = tx.outputs[0];
      if (tx.version !== 0 || tx.lockTime !== 0 || tx.subnetworkId !== '00'.repeat(20) ||
          restTransaction.allowOrphan !== false || tx.payload !== bytesToHex(COVENANT_SPEND_PAYLOAD) ||
          tx.inputs.length !== p.utxos.length || tx.outputs.length !== 1 ||
          out.amount !== p.amountSompi || out.scriptPublicKey.version !== 0 ||
          out.scriptPublicKey.scriptPublicKey !== outputScriptForAddress(p.toAddress).scriptHex) {
        throw new Error('The claim changed. Review the outputs and fee again.');
      }
      const inputs = tx.inputs.map((u,i) => {
        const planned = p.quoteInput.inputs[i];
        const sigScriptLen = u.signatureScript.length / 2;
        if (u.sequence !== 0 || !u.signatureScript.endsWith(p.redeemHex) ||
            u.previousOutpoint.transactionId !== p.utxos[i].txid.toLowerCase() ||
            u.previousOutpoint.index !== p.utxos[i].index || u.sigOpCount !== planned.sigOps ||
            BigInt(sigScriptLen) > planned.sigScriptLen) {
          throw new Error('The final claim witness exceeds the reviewed quote. Review it again.');
        }
        return {...planned, sigScriptLen};
      });
      enforceWalletFee(quoteWalletFee({...p.quoteInput,inputs}));
      return immutablePayment({ restTransaction });
    } finally {
      zeroize(k.privateKey);
    }
  }

  return {
    // state
    getState, hasVault, locked, lock, unlock, create, importMnemonic, importHex, replaceMnemonic, replaceHex, forgetWallet, rememberUntilLogout,
    settings, setSettings,
    // addresses + connections
    receiveAddress, spendAddresses, spendAddressesFor, stealthReceiveFor,
    connectionApprovalSnapshot, approveConnection, revokeConnection,
    isConnected, accountsFor, connectionAuthorizationSnapshot,
    withConnectedAccount, withCurrentWallet, publicKeyFor,
    // money
    buildSend, confirmSend,
    signPsktSummary, signPskt, signMessage,
    covenantPreview, covenantRedeem, covenantAddressFor,
    // test hooks (harmless in production: read-only clock poke)
    _autoLockIfIdle: autoLockIfIdle,
  };
}
