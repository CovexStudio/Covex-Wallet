// Named encrypted wallets on this device. One is active. Switching always locks first.
// Each entry stores the same argon2id vault blob the keyring already uses. Seeds never
// sit in this roster in plaintext.

import { VAULT_STORE_KEY, UNLOCK_SESSION_KEY } from './sessionKeyring.js';

export const ROSTER_STORE_KEY = 'covex.vault.roster.v1';
export const MAX_WALLETS = 8;
const CONNECTIONS_KEY = 'covex.connections.v1';
const SETTINGS_KEY = 'covex.settings.v1';

function randomId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function emptyRoster() {
  return { v: 1, activeId: '', wallets: [] };
}

function normalize(raw) {
  if (!raw || raw.v !== 1 || !Array.isArray(raw.wallets)) return emptyRoster();
  const wallets = raw.wallets.filter((row) => row && typeof row.id === 'string' && row.vault);
  // An empty activeId is the parked-add state: saved wallets stay, none is current.
  if (raw.activeId === '') return { v: 1, activeId: '', wallets };
  const activeId = wallets.some((row) => row.id === raw.activeId) ? raw.activeId : (wallets[0]?.id || '');
  return { v: 1, activeId, wallets };
}

export function previewAddress(address) {
  const raw = String(address || '').trim();
  if (raw.length <= 26) return raw;
  return `${raw.slice(0, 14)}\u2026${raw.slice(-10)}`;
}

export function defaultLabel(index) {
  return `Wallet ${index + 1}`;
}

export function createVaultRoster(storage) {
  async function read() {
    return normalize(await storage.get(ROSTER_STORE_KEY));
  }

  async function write(roster) {
    const next = normalize(roster);
    await storage.set(ROSTER_STORE_KEY, next);
    return next;
  }

  async function list() {
    const roster = await read();
    return roster.wallets.map((row) => ({
      id: row.id,
      label: row.label || defaultLabel(0),
      address: row.address || '',
      preview: previewAddress(row.address),
      active: row.id === roster.activeId,
      savedAt: row.savedAt || 0,
    }));
  }

  async function snapshotActive({ label, address } = {}) {
    const vault = await storage.get(VAULT_STORE_KEY);
    if (!vault) return read();
    const roster = await read();
    const connections = await storage.get(CONNECTIONS_KEY);
    const settings = await storage.get(SETTINGS_KEY);
    let id = roster.activeId;
    let entry = roster.wallets.find((row) => row.id === id);
    if (!entry) {
      if (roster.wallets.length >= MAX_WALLETS) {
        throw new Error(`This device already holds ${MAX_WALLETS} wallets. Remove one before adding another.`);
      }
      id = randomId();
      entry = { id, label: '', address: '', savedAt: 0, vault: null };
      roster.wallets.push(entry);
    }
    const index = roster.wallets.findIndex((row) => row.id === id);
    entry.label = String(label || entry.label || defaultLabel(index)).trim() || defaultLabel(index);
    entry.address = String(address || entry.address || '').trim();
    entry.savedAt = Date.now();
    entry.vault = vault;
    entry.connections = connections || {};
    entry.settings = settings || null;
    roster.activeId = id;
    return write(roster);
  }

  async function activate(id) {
    const roster = await read();
    const entry = roster.wallets.find((row) => row.id === id);
    if (!entry) throw new Error('That wallet is not saved on this device.');
    await storage.set(VAULT_STORE_KEY, entry.vault);
    if (entry.connections) await storage.set(CONNECTIONS_KEY, entry.connections);
    else await storage.remove(CONNECTIONS_KEY);
    if (entry.settings) await storage.set(SETTINGS_KEY, entry.settings);
    await storage.remove(UNLOCK_SESSION_KEY);
    roster.activeId = id;
    return write(roster);
  }

  async function parkActiveForAdd() {
    const roster = await snapshotActive();
    if (roster.wallets.length >= MAX_WALLETS) {
      throw new Error(`This device already holds ${MAX_WALLETS} wallets. Remove one before adding another.`);
    }
    await storage.remove(VAULT_STORE_KEY);
    await storage.remove(CONNECTIONS_KEY);
    await storage.remove(UNLOCK_SESSION_KEY);
    roster.activeId = '';
    return write(roster);
  }

  async function remove(id) {
    const roster = await read();
    const nextWallets = roster.wallets.filter((row) => row.id !== id);
    if (nextWallets.length === roster.wallets.length) return roster;
    roster.wallets = nextWallets;
    if (roster.activeId === id) {
      roster.activeId = nextWallets[0]?.id || '';
      if (roster.activeId) {
        await write(roster);
        return activate(roster.activeId);
      }
      await storage.remove(VAULT_STORE_KEY);
      await storage.remove(CONNECTIONS_KEY);
      await storage.remove(UNLOCK_SESSION_KEY);
    }
    return write(roster);
  }

  async function rename(id, label) {
    const roster = await read();
    const entry = roster.wallets.find((row) => row.id === id);
    if (!entry) throw new Error('That wallet is not saved on this device.');
    const next = String(label || '').trim();
    if (!next) throw new Error('Give this wallet a name.');
    entry.label = next.slice(0, 40);
    return write(roster);
  }

  async function migrateFromSingleVault() {
    const existing = await read();
    if (existing.wallets.length) return existing;
    const vault = await storage.get(VAULT_STORE_KEY);
    if (!vault) return existing;
    return snapshotActive({ label: defaultLabel(0) });
  }

  async function restoreIfEmpty() {
    const vault = await storage.get(VAULT_STORE_KEY);
    if (vault) return read();
    const roster = await read();
    if (!roster.wallets.length) return roster;
    const newest = [...roster.wallets].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0];
    const id = roster.wallets.some((row) => row.id === roster.activeId)
      ? roster.activeId
      : newest.id;
    return activate(id);
  }

  return {
    list,
    snapshotActive,
    activate,
    parkActiveForAdd,
    remove,
    rename,
    migrateFromSingleVault,
    restoreIfEmpty,
    read,
  };
}
