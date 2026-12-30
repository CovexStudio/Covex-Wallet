import { HDKey } from '@scure/bip32'
import { generateWalletMnemonic } from '../core/derivation.js'
import { createVault, DEFAULT_KDF_PARAMS, unlockVault, validateVaultEnvelope, zeroize } from '../core/keyring.js'
import { ensure, exact, network, PREFIX, WalletNotice } from './protocol.mjs'

const BACKUP = 'covex.test-wallet.backup.v1'
export const recordKey = id => PREFIX + network(id) + '.vault'
export const holdKey = id => PREFIX + network(id) + '.pending'

export function checkedBackup(raw, id) {
  const invalid = 'Choose an encrypted Test Wallet backup made for this network.'
  ensure(typeof raw === 'string' && raw.length <= 2048, invalid)
  try {
    const value = JSON.parse(raw)
    ensure(JSON.stringify(value) === raw, invalid)
    const v = value?.encrypted
    ensure(exact(value, ['schema', 'networkId', 'encrypted']) && value.schema === BACKUP && value.networkId === network(id) &&
      exact(v, ['v', 'kdf', 'saltHex', 'ivHex', 'ctHex']) && exact(v.kdf, ['m', 'p', 't']) && v.ctHex.length === 96 &&
      Object.keys(DEFAULT_KDF_PARAMS).every(k => v.kdf[k] === DEFAULT_KDF_PARAMS[k]), invalid)
    validateVaultEnvelope(v)
    return value
  } catch { throw new WalletNotice(invalid) }
}

function password(id, phrase) {
  ensure(typeof phrase === 'string' && phrase.trim().length >= 12 && phrase.length <= 256, 'Use 12 to 256 characters for this test wallet.')
  return BACKUP + '|' + network(id) + '|' + phrase
}

export async function freshBackup(id, phrase) {
  const secret = password(id, phrase)
  const encrypted = await createVault(generateWalletMnemonic(24), secret)
  return JSON.stringify({ schema: BACKUP, networkId: id, encrypted })
}

export async function withKey(sdk, raw, id, phrase, expectedAddress, inspect) {
  const { encrypted } = checkedBackup(raw, id)
  const secret = password(id, phrase)
  let root, child, handle, bytes, opened, address
  try {
    try { opened = await unlockVault(encrypted, secret) }
    catch { throw new WalletNotice('Check the password, selected network and encrypted backup.') }
    ensure(opened.kind === 'mnemonic', 'Unsupported backup format.')
    root = HDKey.fromMasterSeed(opened.seed)
    child = root.derive("m/44'/111111'/" + network(id).slice(8) + "'/0/0")
    bytes = child.privateKey
    handle = new sdk.PrivateKey(Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(''))
    address = handle.toAddress(id)
    const current = address.toString()
    ensure(address.prefix === 'kaspatest' && (!expectedAddress || expectedAddress === current),
      'This test wallet differs from the reviewed account.')
    return inspect(handle, current)
  } finally {
    address?.free()
    handle?.free()
    zeroize(bytes)
    child?.wipePrivateData()
    root?.wipePrivateData()
    zeroize(opened?.seed)
    zeroize(opened?.entropy)
  }
}

export function persist(storage, key, raw) {
  ensure(storage.getItem(key) === null, 'Existing data was preserved. Reopen this wallet to continue.')
  storage.setItem(key, raw)
  ensure(storage.getItem(key) === raw, 'Storage did not confirm the save. Reopen this wallet.')
}
export function readPending(storage, id) {
  const raw = storage.getItem(holdKey(id))
  if (raw === null) return null
  const reason = 'A previous submission is unresolved. Preserve this browser’s data and inspect the network first.'
  try {
    const record = JSON.parse(raw)
    ensure(exact(record, ['id', 'networkId', 'points']) && record.networkId === id &&
      typeof record.id === 'string' && /^[a-f0-9]{64}$/.test(record.id) &&
      Array.isArray(record.points) && record.points.length > 0 && record.points.length <= 24 &&
      record.points.every(p => typeof p === 'string' && /^[a-f0-9]{64}:\d{1,10}$/.test(p)), reason)
    return record
  } catch { throw new WalletNotice(reason) }
}
