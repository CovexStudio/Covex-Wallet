// sessionKeyring.test.js - the session state machine's refusal paths are the product.
//
// Storage is a Map, the clock is a variable: every flow, including auto-lock, runs in
// milliseconds with no browser. KDF costs are the test-only fast profile; the production
// defaults are pinned in keyring.test.js.

import { describe, it, expect, beforeEach } from 'vitest';
import { createMemoryKeyStore } from '../unlockKeyStore.js';
import { createSessionKeyring, DEFAULT_SETTINGS, NETWORK } from '../sessionKeyring.js';
import { entropyMnemonic, mnemonicSeed, deriveReceiveKey } from '../../core/derivation.js';

const FAST = { t: 1, m: 64, p: 1 };
const PASS = 'a passphrase long enough';
// The published all-zero-entropy test wallet; receive0 address is a committed vector.
const MNEMONIC = entropyMnemonic(new Uint8Array(16));
const REPLACEMENT_MNEMONIC = entropyMnemonic(new Uint8Array(16).fill(1));
const VECTOR_ADDR = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';

function memStorage() {
  const m = new Map();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => void m.set(k, v),
    remove: async (k) => void m.delete(k),
    _dump: () => JSON.stringify([...m.entries()]),
  };
}

function sharedLockManager() {
  let tail = Promise.resolve();
  return {
    request: async (_name, _options, task) => {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await task(); } finally { release(); }
    },
  };
}

function fixture({ nowStart = 1_000_000 } = {}) {
  let t = nowStart;
  const storage = memStorage();
  const kr = createSessionKeyring(storage, { now: () => t, kdfParams: FAST });
  return { kr, storage, advance: (ms) => { t += ms; } };
}

describe('lifecycle', () => {
  it('fresh install: no vault, locked, no address', async () => {
    const { kr } = fixture();
    expect(await kr.getState()).toMatchObject({ hasVault: false, locked: true, address: null, network: NETWORK });
  });

  it('import unlocks and derives the committed vector address', async () => {
    const { kr } = fixture();
    const { address } = await kr.importMnemonic(MNEMONIC, PASS);
    expect(address).toBe(VECTOR_ADDR);
    const state = await kr.getState();
    expect(state.locked).toBe(false);
    expect(state.address).toBe(VECTOR_ADDR);
    expect(state.receiveAddress).toBe('kaspa:pq02dzckvs0g6hhl9s9c484fv0wsd93sltwct9symfad4yw062w5y4v4mtlxa');
    expect(state.kip22Address.startsWith('kaspa:p')).toBe(true);
    expect(kr.receiveAddress().address).toBe(state.receiveAddress);
  });

  it('imports a hex private key and restores it after lock', async () => {
    const { kr } = fixture();
    const derived = deriveReceiveKey(mnemonicSeed(MNEMONIC), 0);
    const hex = Array.from(derived.privateKey, (b) => b.toString(16).padStart(2, '0')).join('');
    derived.privateKey.fill(0);
    const { address } = await kr.importHex(hex, PASS);
    expect(address).toBe(VECTOR_ADDR);
    kr.lock();
    await expect(kr.unlock(PASS)).resolves.toEqual({ address: VECTOR_ADDR });
  });

  it('imports numbered mnemonic paste and spaced hex from another wallet', async () => {
    const { kr } = fixture();
    const numbered = MNEMONIC.split(' ').map((word, index) => `${index + 1}. ${word}`).join('\n');
    const { address } = await kr.importMnemonic(numbered, PASS);
    expect(address).toBe(VECTOR_ADDR);
    await kr.forgetWallet({ confirm: true });
    const derived = deriveReceiveKey(mnemonicSeed(MNEMONIC), 0);
    const hex = Array.from(derived.privateKey, (b) => b.toString(16).padStart(2, '0')).join('');
    derived.privateKey.fill(0);
    const spaced = `0x ${hex.slice(0, 8)}-${hex.slice(8)}`;
    await expect(kr.importHex(spaced, PASS)).resolves.toEqual({ address: VECTOR_ADDR });
  });

  it('replaces a stored wallet with a hex key', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    const derived = deriveReceiveKey(mnemonicSeed(MNEMONIC), 0);
    const hex = Array.from(derived.privateKey, (b) => b.toString(16).padStart(2, '0')).join('');
    derived.privateKey.fill(0);
    const nextPass = 'replacement passphrase long enough';
    const { address } = await kr.replaceHex(hex, nextPass, { confirm: true });
    expect(address).toBe(VECTOR_ADDR);
    kr.lock();
    await expect(kr.unlock(nextPass)).resolves.toEqual({ address: VECTOR_ADDR });
  });

  it('create returns the mnemonic exactly once and never again through any surface', async () => {
    const { kr, storage } = fixture();
    const { mnemonic, address } = await kr.create(PASS);
    expect(mnemonic.split(' ')).toHaveLength(24);
    expect(address).toMatch(/^kaspa:q/);
    // No later call returns it, and storage never holds it in the clear.
    const state = await kr.getState();
    // Two consecutive words, not one: single BIP-39 words collide with the JSON itself
    // ("true" is a wordlist entry and every boolean prints it; "network" is both a wordlist
    // entry and a state key - each collision has burned this test once). No space exists
    // anywhere in this JSON, while a real mnemonic leak carries its words in sequence.
    expect(JSON.stringify(state)).not.toContain(mnemonic.split(' ').slice(0, 2).join(' '));
    expect(storage._dump()).not.toContain(mnemonic.split(' ').slice(0, 3).join(' '));
  });

  it('a second wallet is refused until the first is removed', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await expect(kr.create(PASS)).rejects.toThrow(/already exists/);
    await expect(kr.importMnemonic(MNEMONIC, PASS)).rejects.toThrow(/already exists/);
  });

  it('serializes concurrent creates across tabs so exactly one vault can win', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const first = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const second = createSessionKeyring(storage, { kdfParams: FAST, lockManager });

    const results = await Promise.allSettled([
      first.create('first passphrase long enough'),
      second.create('second passphrase long enough'),
    ]);
    const successes = results.filter((result) => result.status === 'fulfilled');
    const failures = results.filter((result) => result.status === 'rejected');
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0].reason.message).toMatch(/already exists/);

    const winner = results[0].status === 'fulfilled'
      ? { passphrase: 'first passphrase long enough', result: results[0].value }
      : { passphrase: 'second passphrase long enough', result: results[1].value };
    const restored = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await expect(restored.unlock(winner.passphrase)).resolves.toEqual({
      address: winner.result.address,
    });
  });

  it('keeps a valid replacement vault under concurrent double-submit attempts', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const kr = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.approveConnection('https://dapp.example');

    const replacementPass = 'replacement passphrase long enough';
    const [first, second] = await Promise.all([
      kr.replaceMnemonic(REPLACEMENT_MNEMONIC, replacementPass, { confirm: true }),
      kr.replaceMnemonic(REPLACEMENT_MNEMONIC, replacementPass, { confirm: true }),
    ]);
    expect(first.address).toBe(second.address);
    kr.lock();
    await expect(kr.unlock(replacementPass)).resolves.toEqual({ address: first.address });
    expect(await kr.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('requires explicit confirmation before replacing the encrypted vault', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await expect(kr.replaceMnemonic(REPLACEMENT_MNEMONIC, PASS))
      .rejects.toThrow(/explicit \{ confirm: true \}/i);
    kr.lock();
    await expect(kr.unlock(PASS)).resolves.toEqual({ address: VECTOR_ADDR });
  });

  it('fails closed when a browser cannot coordinate vault replacement across tabs', async () => {
    const kr = createSessionKeyring(memStorage(), {
      kdfParams: FAST,
      lockManager: null,
      requireCrossContextLock: true,
    });
    await expect(kr.create(PASS)).rejects.toThrow(/cross-tab locking is unavailable/);
  });

  it('lock forgets; unlock with the right passphrase restores the same address', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    kr.lock();
    expect((await kr.getState()).locked).toBe(true);
    expect(() => kr.receiveAddress()).toThrow(/locked/);
    const { address } = await kr.unlock(PASS);
    expect(address).toBe(VECTOR_ADDR);
  });

  it('unlock with a wrong passphrase refuses with the no-recovery truth', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    kr.lock();
    await expect(kr.unlock('wrong wrong wrong')).rejects.toThrow(/cannot recover/i);
  });

  it('backs off after a failed unlock so brute force cannot hammer the KDF', async () => {
    const { kr, advance } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    kr.lock();
    await expect(kr.unlock('wrong wrong wrong')).rejects.toThrow(/cannot recover/i);
    await expect(kr.unlock(PASS)).rejects.toThrow(/Wait a moment after a failed unlock/);
    advance(1_000);
    const { address } = await kr.unlock(PASS);
    expect(address).toBe(VECTOR_ADDR);
  });
});

describe('auto-lock (the default is never; idle lock is opt-in in settings)', () => {
  it('locks after the idle window when autoLockMinutes is set', async () => {
    const { kr, advance } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.setSettings({ autoLockMinutes: 15 });
    advance(16 * 60_000);
    expect((await kr.getState()).locked).toBe(true);
    await kr.unlock(PASS);
    expect((await kr.getState()).locked).toBe(false);
  });

  it('autoLockMinutes 0 means never', async () => {
    const { kr, advance } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.setSettings({ autoLockMinutes: 0 });
    advance(48 * 3600_000);
    expect((await kr.getState()).locked).toBe(false);
  });

  it('settings validate and persist; defaults match the committed table', async () => {
    const { kr } = fixture();
    expect((await kr.settings())).toEqual(DEFAULT_SETTINGS);
    await expect(kr.setSettings({ autoLockMinutes: -1 })).rejects.toThrow(/between 0/);
    await expect(kr.setSettings({ autoLockMinutes: 99999 })).rejects.toThrow(/between 0/);
    const next = await kr.setSettings({ autoLockMinutes: 5 });
    expect(next.autoLockMinutes).toBe(5);
    expect((await kr.settings()).autoLockMinutes).toBe(5);
  });
});

describe('page connections', () => {
  it('an unconnected origin gets [] even when unlocked', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    expect(await kr.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('a connected origin gets the address; a locked wallet hides it again', async () => {
    const { kr, storage } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.approveConnection('https://dapp.example');
    expect(await storage.get('covex.connections.v1')).toMatchObject({
      'https://dapp.example': { accountFingerprint: VECTOR_ADDR },
    });
    expect(await kr.accountsFor('https://dapp.example')).toEqual([VECTOR_ADDR]);
    kr.lock();
    expect(await kr.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('does not let a connection approval queued for wallet A attach to replacement wallet B', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const kr = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await kr.importMnemonic(MNEMONIC, PASS);
    const snapshot = await kr.connectionApprovalSnapshot('https://dapp.example');

    const replacement = kr.replaceMnemonic(
      REPLACEMENT_MNEMONIC,
      'replacement passphrase long enough',
      { confirm: true },
    );
    const staleApproval = kr.approveConnection('https://dapp.example', snapshot);
    staleApproval.catch(() => {});

    await replacement;
    await expect(staleApproval).rejects.toThrow(/wallet changed/i);
    expect(await kr.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('rejects a stale account-bound connection record after wallet replacement', async () => {
    const { kr, storage } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.approveConnection('https://dapp.example');
    const walletAConnections = await storage.get('covex.connections.v1');

    await kr.replaceMnemonic(
      REPLACEMENT_MNEMONIC,
      'replacement passphrase long enough',
      { confirm: true },
    );
    await storage.set('covex.connections.v1', walletAConnections);

    expect(await kr.isConnected('https://dapp.example')).toBe(false);
    expect(await kr.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('uses a durable generation tombstone to reject a stale connect across wallet tabs', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const origin = 'https://dapp.example';
    await firstTab.importMnemonic(MNEMONIC, PASS);
    const staleSnapshot = await firstTab.connectionApprovalSnapshot(origin);

    // Revocation must advance even when the origin was already disconnected. Otherwise a
    // CONNECT prompt parked in another tab could grant from its old generation afterward.
    await secondTab.revokeConnection(origin);
    expect(await storage.get('covex.connections.v1')).toEqual({
      [origin]: expect.objectContaining({ generation: 1, revokedAt: expect.any(Number) }),
    });
    expect(await secondTab.isConnected(origin)).toBe(false);
    await expect(firstTab.approveConnection(origin, staleSnapshot))
      .rejects.toThrow(/disconnected while the connection request was waiting/i);
    expect(await firstTab.accountsFor(origin)).toEqual([]);

    const freshSnapshot = await firstTab.connectionApprovalSnapshot(origin);
    expect(freshSnapshot.connectionGeneration).toBe(1);
    await firstTab.approveConnection(origin, freshSnapshot);
    expect(await firstTab.accountsFor(origin)).toEqual([VECTOR_ADDR]);
  });

  it('rejects a stale privileged request after cross-tab revoke and same-account reconnect', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const origin = 'https://dapp.example';
    await firstTab.importMnemonic(MNEMONIC, PASS);
    await secondTab.unlock(PASS);
    await firstTab.approveConnection(origin);
    const staleAuthorization = await firstTab.connectionAuthorizationSnapshot(origin);

    await secondTab.revokeConnection(origin);
    const freshConnect = await secondTab.connectionApprovalSnapshot(origin);
    await secondTab.approveConnection(origin, freshConnect);
    expect(await secondTab.accountsFor(origin)).toEqual([VECTOR_ADDR]);

    const sign = () => 'must-not-sign';
    await expect(firstTab.withConnectedAccount(origin, staleAuthorization, sign))
      .rejects.toThrow(/changed while this request was waiting/i);
    expect(await firstTab.accountsFor(origin)).toEqual([VECTOR_ADDR]);
  });

  it('drops an old tab key when another tab replaces the persisted vault', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstTab.importMnemonic(MNEMONIC, PASS);
    await secondTab.replaceMnemonic(
      REPLACEMENT_MNEMONIC,
      'replacement passphrase long enough',
      { confirm: true },
    );

    expect(await firstTab.getState()).toMatchObject({ locked: true, address: null });
    expect(await firstTab.accountsFor('https://dapp.example')).toEqual([]);
    await expect(firstTab.approveConnection('https://dapp.example'))
      .rejects.toThrow(/locked/i);
  });

  it('reads legacy generation-free grants as generation zero', async () => {
    const { kr, storage } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await storage.set('covex.connections.v1', {
      'https://dapp.example': { connectedAt: 1, accountFingerprint: VECTOR_ADDR },
    });
    expect(await kr.isConnected('https://dapp.example')).toBe(true);
    expect(await kr.connectionApprovalSnapshot('https://dapp.example'))
      .toMatchObject({ connectionGeneration: 0 });
  });

  it('holds replacement behind the final connected-account action across two tabs', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondTab = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstTab.importMnemonic(MNEMONIC, PASS);
    await firstTab.approveConnection('https://dapp.example');

    let enterAction;
    let releaseAction;
    const actionEntered = new Promise((resolve) => { enterAction = resolve; });
    const actionRelease = new Promise((resolve) => { releaseAction = resolve; });
    const signing = firstTab.withConnectedAccount(
      'https://dapp.example',
      VECTOR_ADDR,
      async () => {
        enterAction();
        await actionRelease;
        return 'wallet-a-signature';
      },
    );
    await actionEntered;

    let replacementFinished = false;
    const replacement = secondTab.replaceMnemonic(
      REPLACEMENT_MNEMONIC,
      'replacement passphrase long enough',
      { confirm: true },
    ).then((result) => {
      replacementFinished = true;
      return result;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(replacementFinished).toBe(false);

    releaseAction();
    await expect(signing).resolves.toBe('wallet-a-signature');
    const replaced = await replacement;
    expect(replaced.address).not.toBe(VECTOR_ADDR);
    expect(await firstTab.accountsFor('https://dapp.example')).toEqual([]);
    expect(await secondTab.accountsFor('https://dapp.example')).toEqual([]);
  });

  it('revokes a durable connection idempotently for approval rollback', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.approveConnection('https://dapp.example');
    await kr.revokeConnection('https://dapp.example');
    await kr.revokeConnection('https://dapp.example');
    expect(await kr.isConnected('https://dapp.example')).toBe(false);
  });

  it('refuses non-http origins (extension pages, file://, garbage)', async () => {
    const { kr } = fixture();
    await expect(kr.approveConnection('chrome-extension://abc')).rejects.toThrow(/http/);
    await expect(kr.approveConnection('')).rejects.toThrow(/http/);
  });
});

describe('send flows', () => {
  const UTXOS = [{ txid: '11'.repeat(32), index: 0, amountSompi: '500000000' }];

  const PARAMS = {
    utxos: UTXOS,
    toAddress: 'kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf',
    amountSompi: '100000000',
    feeSompi: '300000',
  };

  it('buildSend previews EVERYTHING the user must see, and returns NO built object (JSON-safe)', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    const result = kr.buildSend(PARAMS);
    expect(result.preview).toMatchObject({ amountSompi: '100000000', feeSompi: '300000', network: 'mainnet' });
    expect(BigInt(result.preview.changeSompi)).toBe(500000000n - 100000000n - 300000n);
    // No built object crosses the wire, and the whole result survives JSON (no BigInt).
    expect(result.built).toBeUndefined();
    expect(() => JSON.stringify(result)).not.toThrow();
    expect(JSON.stringify(result)).not.toContain('n,'); // no BigInt-literal leakage
  });

  it('change returns to the P2PK signing address, the one balance, sites and coin merges read', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    const state = await kr.getState();
    expect(state.kip22Address).toBe('kaspa:pq02dzckvs0g6hhl9s9c484fv0wsd93sltwct9symfad4yw062w5y4v4mtlxa');
    const { restTransaction } = kr.confirmSend(PARAMS);
    const outs = restTransaction.transaction.outputs;
    expect(outs).toHaveLength(2); // recipient + change
    const kip22Spk = 'aa201ea68b16641e8d5eff2c0b8a9ea963dd069630fadd859604da7ada91cfd29d4287';
    expect(outs.some((o) => o.scriptPublicKey.scriptPublicKey === kip22Spk)).toBe(false);
    // P2PK script of the signing key: 0x20 <32 byte x only key> OP_CHECKSIG
    expect(outs.some((o) => /^20[0-9a-f]{64}ac$/.test(o.scriptPublicKey.scriptPublicKey))).toBe(true);
  });

  it('confirmSend rebuilds+signs atomically from params, and only while unlocked', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    const { restTransaction, signatureScripts } = kr.confirmSend(PARAMS);
    expect(signatureScripts).toHaveLength(1);
    expect(restTransaction.transaction.inputs[0].signatureScript).toMatch(/^41[0-9a-f]{128}01$/);
    kr.lock();
    expect(() => kr.confirmSend(PARAMS)).toThrow(/locked/);
  });

  it('build then confirm are consistent: the same params produce the same tx', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    const { preview } = kr.buildSend(PARAMS);
    const { restTransaction } = kr.confirmSend(PARAMS);
    const recipient = restTransaction.transaction.outputs[0].amount;
    expect(recipient).toBe(preview.amountSompi);
  });

  it('a locked wallet cannot even build', async () => {
    const { kr } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    kr.lock();
    expect(() => kr.buildSend(PARAMS)).toThrow(/locked/);
  });
});

describe('hosted persistUnlock session', () => {
  let KEYS;
  beforeEach(() => { KEYS = createMemoryKeyStore(); });

  it('stays unlocked across a new keyring until lock', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const first = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS, lockManager });
    await first.importMnemonic(MNEMONIC, PASS);
    const second = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS, lockManager });
    expect(await second.getState()).toMatchObject({ locked: false, address: VECTOR_ADDR });
    await first.lock();
    const third = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS, lockManager });
    expect(await third.getState()).toMatchObject({ locked: true, hasVault: true, address: null });
  });

  it('create does not remember the session until rememberUntilLogout', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const first = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS, lockManager });
    await first.create(PASS);
    const second = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS, lockManager });
    expect(await second.getState()).toMatchObject({ locked: true, hasVault: true });
    await first.rememberUntilLogout();
    const third = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS, lockManager });
    expect((await third.getState()).locked).toBe(false);
  });

  it('does not restore an unlock session unless persistUnlock is set', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const first = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await first.importMnemonic(MNEMONIC, PASS);
    const second = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    expect((await second.getState()).locked).toBe(true);
  });

  it('keeps the wrapped session free of mnemonic words and the receive private key', async () => {
    const storage = memStorage();
    const first = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: KEYS });
    await first.importMnemonic(MNEMONIC, PASS);
    const dump = storage._dump();
    expect(dump).not.toContain('abandon');
    expect(dump).not.toContain('24cd8d2875e8e17e4f88fbc554834a89b7b3e0c6f9d84fae36883604359ba440');
  });
});

describe('secret discipline', () => {
  it('storage never contains the mnemonic, seed hex, or any derived private key', async () => {
    const { kr, storage } = fixture();
    await kr.importMnemonic(MNEMONIC, PASS);
    const dump = storage._dump();
    expect(dump).not.toContain('abandon'); // the mnemonic's words
    expect(dump).not.toContain(PASS);
    // The receive-0 private key for this published wallet (from the phase 1 vectors).
    expect(dump).not.toContain('24cd8d2875e8e17e4f88fbc554834a89b7b3e0c6f9d84fae36883604359ba440');
  });
});

describe('audit W-02: the stay-signed-in key is not in the stored record', () => {
  const UNLOCK = 'covex.unlock.v1';
  const lockManager = () => sharedLockManager();
  const make = (storage, keys, lm) => createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: keys, lockManager: lm });

  it('writes a version 2 record with a key id and no key bytes, and holds a non-extractable key', async () => {
    const storage = memStorage(); const keys = createMemoryKeyStore();
    const kr = make(storage, keys, lockManager());
    await kr.importMnemonic(MNEMONIC, PASS);
    const rec = await storage.get(UNLOCK);
    expect(rec.v).toBe(2);
    expect(rec).not.toHaveProperty('wrappingKeyHex');
    expect(Object.keys(rec).sort()).toEqual(['ctHex', 'ivHex', 'keyId', 'kind', 'v', 'vaultFingerprint']);
    expect(storage._dump()).not.toContain('wrappingKeyHex');
    expect(keys._size()).toBe(1);
    const key = await keys.get(rec.keyId);
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });

  it('a reload with the same storage and key store stays signed in', async () => {
    const storage = memStorage(); const keys = createMemoryKeyStore(); const lm = lockManager();
    await make(storage, keys, lm).importMnemonic(MNEMONIC, PASS);
    expect(await make(storage, keys, lm).getState()).toMatchObject({ locked: false, address: VECTOR_ADDR });
  });

  it('the stored record alone does not open the session', async () => {
    const storage = memStorage(); const lm = lockManager();
    await make(storage, createMemoryKeyStore(), lm).importMnemonic(MNEMONIC, PASS);
    const stolen = make(storage, createMemoryKeyStore(), lm);
    expect(await stolen.getState()).toMatchObject({ locked: true, hasVault: true, address: null });
    expect(await storage.get(UNLOCK)).toBeUndefined();
  });

  it('log out removes the record and every key', async () => {
    const storage = memStorage(); const keys = createMemoryKeyStore();
    const kr = make(storage, keys, lockManager());
    await kr.importMnemonic(MNEMONIC, PASS);
    await kr.lock();
    expect(await storage.get(UNLOCK)).toBeUndefined();
    expect(keys._size()).toBe(0);
  });

  it('remembering again replaces the key instead of piling them up', async () => {
    const storage = memStorage(); const keys = createMemoryKeyStore();
    const kr = make(storage, keys, lockManager());
    await kr.importMnemonic(MNEMONIC, PASS);
    const first = (await storage.get(UNLOCK)).keyId;
    await kr.rememberUntilLogout(); await kr.rememberUntilLogout();
    expect(keys._size()).toBe(1);
    expect((await storage.get(UNLOCK)).keyId).not.toBe(first);
  });

  it('without a key store nothing is stored and a reload locks', async () => {
    const storage = memStorage(); const lm = lockManager();
    const kr = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: null, lockManager: lm });
    await kr.importMnemonic(MNEMONIC, PASS);
    expect(await storage.get(UNLOCK)).toBeUndefined();
    const again = createSessionKeyring(storage, { kdfParams: FAST, persistUnlock: true, unlockKeyStore: null, lockManager: lm });
    expect((await again.getState()).locked).toBe(true);
  });

  it('a tampered record is refused and removed', async () => {
    const storage = memStorage(); const keys = createMemoryKeyStore(); const lm = lockManager();
    await make(storage, keys, lm).importMnemonic(MNEMONIC, PASS);
    const rec = await storage.get(UNLOCK);
    await storage.set(UNLOCK, { ...rec, kind: 'hex' });
    expect((await make(storage, keys, lm).getState()).locked).toBe(true);
    expect(await storage.get(UNLOCK)).toBeUndefined();
    expect(keys._size()).toBe(0);
  });

  it('a version 1 record from before the fix is read once, then rewritten without the key bytes', async () => {
    const storage = memStorage(); const keys = createMemoryKeyStore(); const lm = lockManager();
    await make(storage, keys, lm).importMnemonic(MNEMONIC, PASS);
    const rec = await storage.get(UNLOCK);
    const hexOf = (u8) => [...u8].map((x) => x.toString(16).padStart(2, '0')).join('');
    const raw = crypto.getRandomValues(new Uint8Array(32)); const iv = crypto.getRandomValues(new Uint8Array(12));
    const k = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, mnemonicSeed(MNEMONIC)));
    await storage.set(UNLOCK, { v: 1, kind: 'seed', vaultFingerprint: rec.vaultFingerprint, wrappingKeyHex: hexOf(raw), ivHex: hexOf(iv), ctHex: hexOf(ct) });
    const fresh = createMemoryKeyStore();
    const kr = make(storage, fresh, lm);
    expect(await kr.getState()).toMatchObject({ locked: false, address: VECTOR_ADDR });
    const migrated = await storage.get(UNLOCK);
    expect(migrated.v).toBe(2);
    expect(storage._dump()).not.toContain('wrappingKeyHex');
    expect(fresh._size()).toBe(1);
  });
});
