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
