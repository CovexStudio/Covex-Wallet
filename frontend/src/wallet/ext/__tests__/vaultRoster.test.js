import { describe, expect, it } from 'vitest';
import {
  createVaultRoster,
  defaultLabel,
  MAX_WALLETS,
  previewAddress,
  ROSTER_STORE_KEY,
} from '../vaultRoster.js';
import { VAULT_STORE_KEY, UNLOCK_SESSION_KEY } from '../sessionKeyring.js';

function memStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    get: async (k) => map.get(k),
    set: async (k, v) => { map.set(k, v); },
    remove: async (k) => { map.delete(k); },
    map,
  };
}

describe('vault roster', () => {
  it('wraps an existing single vault as Wallet 1', async () => {
    const storage = memStorage({ [VAULT_STORE_KEY]: { blob: 'a' } });
    const roster = createVaultRoster(storage);
    await roster.migrateFromSingleVault();
    const list = await roster.list();
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe('Wallet 1');
    expect(list[0].active).toBe(true);
  });

  it('parks the active vault so a second wallet can be created without erasing the first', async () => {
    const storage = memStorage({ [VAULT_STORE_KEY]: { blob: 'a' } });
    const roster = createVaultRoster(storage);
    await roster.snapshotActive({ label: 'Savings', address: 'kaspa:qzndvzfdmma2q9zce0fszuencaqpjlds5h09xngrhkj0qav92rzswaygcmk4' });
    await roster.parkActiveForAdd();
    expect(await storage.get(VAULT_STORE_KEY)).toBeUndefined();
    const list = await roster.list();
    expect(list).toHaveLength(1);
    expect(list[0].active).toBe(false);
    expect(list[0].preview).toContain('kaspa:qzndv');
    await storage.set(VAULT_STORE_KEY, { blob: 'b' });
    await roster.snapshotActive({ label: 'Spend', address: 'kaspa:qsecond' });
    expect(await roster.list()).toHaveLength(2);
  });

  it('activates a saved wallet and drops the previous unlock session', async () => {
    const storage = memStorage({
      [VAULT_STORE_KEY]: { blob: 'a' },
      [UNLOCK_SESSION_KEY]: { v: 1 },
    });
    const roster = createVaultRoster(storage);
    await roster.snapshotActive({ label: 'A', address: 'kaspa:qa' });
    await roster.parkActiveForAdd();
    await storage.set(VAULT_STORE_KEY, { blob: 'b' });
    await roster.snapshotActive({ label: 'B', address: 'kaspa:qb' });
    const first = (await roster.list()).find((row) => row.label === 'A');
    await roster.activate(first.id);
    expect(await storage.get(VAULT_STORE_KEY)).toEqual({ blob: 'a' });
    expect(await storage.get(UNLOCK_SESSION_KEY)).toBeUndefined();
  });

  it('restores a parked vault so a refresh cannot strand a saved wallet', async () => {
    const storage = memStorage({ [VAULT_STORE_KEY]: { blob: 'a' } });
    const roster = createVaultRoster(storage);
    await roster.snapshotActive({ label: 'Savings', address: 'kaspa:qa' });
    await roster.parkActiveForAdd();
    expect(await storage.get(VAULT_STORE_KEY)).toBeUndefined();
    await roster.restoreIfEmpty();
    expect(await storage.get(VAULT_STORE_KEY)).toEqual({ blob: 'a' });
    const list = await roster.list();
    expect(list).toHaveLength(1);
    expect(list[0].active).toBe(true);
    expect(list[0].label).toBe('Savings');
  });

  it('caps the roster', () => {
    expect(MAX_WALLETS).toBe(8);
    expect(defaultLabel(0)).toBe('Wallet 1');
    expect(previewAddress('kaspa:qzndvzfdmma2q9zce0fszuencaqpjlds5h09xngrhkj0qav92rzswaygcmk4'))
      .toBe('kaspa:qzndvzfd\u2026zswaygcmk4');
    expect(ROSTER_STORE_KEY).toBe('covex.vault.roster.v1');
  });
});
