// Covex Wallet core - the one import surface for wallet functionality.
//
// Phase 1 scope (COVEX-WALLET-PLAN.md section 5): mnemonic + derivation, encrypted
// keyring, send tx build/sign, broadcast. UTXO fetch is lib/kaspaPublicApi.js's
// fetchAddressUtxos, re-exported here so wallet callers have one import path.

export {
  KASPA_COIN_TYPE,
  ACCOUNT_PATH,
  generateWalletMnemonic,
  isValidMnemonic,
  normalizeMnemonic,
  mnemonicSeed,
  deriveKey,
  deriveReceiveKey,
  deriveChangeKey,
} from './derivation.js';

export {
  KIP22_PURPOSE,
  KIP22_ACCOUNT_PATH,
  kip22Address,
  kip22RedeemHex,
  deriveKip22Key,
  deriveKip22ReceiveKey,
} from './kip22.js';

export {
  VAULT_VERSION,
  DEFAULT_KDF_PARAMS,
  KDF_BOUNDS,
  validateVaultEnvelope,
  createVault,
  unlockVault,
  zeroize,
} from './keyring.js';

export {
  SOMPI_PER_KAS,
  CHANGE_DUST_SOMPI,
  p2pkScriptHex,
  buildSendTransaction,
  planSendTransaction,
  signSendTransaction,
} from './sendTx.js';

export {
  decodeBuiltTransaction,
  reviewBuiltTransaction,
  reviewLines,
  assertReviewAllowsSign,
  addressFromScriptHex,
} from './txReview.js';

export { broadcastTransaction } from './broadcast.js';

export { fetchAddressUtxos, fetchAddressBalanceSompi, sompiToKas } from '../../lib/kaspaPublicApi.js';
export { encodeKaspaAddress, decodeKaspaAddress } from '../../lib/multiparty/kaspaAddress.js';

import { fetchAddressUtxos } from '../../lib/kaspaPublicApi.js';
import { outputScriptForAddress } from '../../lib/redeemer/spendSighash.js';

// Wallet write policy v1. A review may be open for two minutes, but signing
// requires a separate, uncached observation begun within the last ten seconds.
// These limits measure local observation age, not chain sync or finality.
export function assertRecentSpend(started, current = Date.now(), limit = 10_000) {
  const age = current - started;
  if (!Number.isSafeInteger(started) || !Number.isSafeInteger(current) || age < 0 || age >= limit) {
    throw new Error('Coin information expired. Refresh and review the transaction again.');
  }
}

// Do not accept an index entry whose lock is missing or belongs to another
// address. A v0 wallet send cannot carry v1 covenant input metadata.
export async function readSpendUtxos(address, signal, request = globalThis.fetch) {
  const started = Date.now();
  const expected = outputScriptForAddress(address).scriptHex;
  const coins = await fetchAddressUtxos(address, 'mainnet', signal ?? globalThis.AbortSignal.timeout(10_000), {
    fetchImpl: (url, opts) => request(url, {...opts, credentials:'omit', redirect:'error', referrerPolicy:'no-referrer'}),
  });
  assertRecentSpend(started);
  if (signal?.aborted) throw new Error('Coin lookup was cancelled. Review the transaction again.');
  const seen = new Set();
  for (const coin of coins) {
    const key = String(coin.txid).toLowerCase() + ':' + coin.index;
    if (typeof coin.txid !== 'string' || !/^[a-f0-9]{64}$/i.test(coin.txid) || seen.has(key) ||
        !Number.isSafeInteger(coin.index) || coin.index < 0 || coin.index > 0xffffffff ||
        !/^[1-9]\d*$/.test(coin.amountSompi) || coin.reorged || coin.covenantId || coin.scriptHex !== expected) {
      throw new Error('The node returned an inconsistent coin. Refresh your balance before trying again.');
    }
    seen.add(key);
  }
  return coins;
}
