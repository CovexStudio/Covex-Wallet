// issuer.js - the ONE place a PRO license is minted. Both payment rails converge here.
//
// A rail (Stripe webhook OR the on-chain Rust backend) decides "address A has paid"; it then calls
// issueLicense(A, rail). This module mints a 30-day license using the SAME mintLicense the wallet
// verifies with (imported from the wallet core - zero crypto drift, the whole reason the licensing
// code lives in this repo), stores it, and returns it. Serving is separate (http.js).
//
// FAIL-CLOSED: with no signing key configured, issuing throws. A licensing service that cannot
// prove who it is must not hand out entitlements.

import { mintLicense } from '../src/core/entitlement.js';
import { createStore } from './store.js';

export const DEFAULT_UNLOCK_DAYS = 30;

/**
 * @param {object} cfg
 * @param {string} cfg.signingKeyHex - ed25519 private key (hex). The box's COVEX_PRO_LICENSE_KEY.
 * @param {string} cfg.storePath     - path to the JSON license store.
 * @param {number} [cfg.unlockDays]  - license length; default 30.
 * @param {() => number} [cfg.now]   - clock (ms), injectable for tests.
 */
export function createIssuer(cfg) {
  const signingKeyHex = cfg.signingKeyHex || '';
  const store = createStore(cfg.storePath);
  const unlockDays = cfg.unlockDays ?? DEFAULT_UNLOCK_DAYS;
  const now = cfg.now ?? (() => Date.now());

  function configured() {
    return !!signingKeyHex;
  }

  /**
   * Mint + persist a license for `address`. `rail` is 'onchain' | 'card'. `reference` is the
   * on-chain txid or the Stripe event id, stored for audit (never signed into the token).
   * Extends from the LATER of "now" and any existing unexpired license, so paying again stacks
   * time instead of resetting it.
   */
  function issueLicense(address, rail, reference = '') {
    if (!configured()) throw new Error('licensing service has no signing key (COVEX_PRO_LICENSE_KEY unset)');
    if (typeof address !== 'string' || !/^kaspa:[0-9a-z]+$/.test(address)) {
      throw new Error('issueLicense: address must be a kaspa: address');
    }
    const nowSec = Math.floor(now() / 1000);
    const existing = store.get(address);
    const base = existing && Number(existing.until) > nowSec ? Number(existing.until) : nowSec;
    const until = base + unlockDays * 86400;
    const token = mintLicense({ addr: address, until, rail, iss: nowSec }, signingKeyHex);
    return store.put(address, { token, until, rail, reference, issuedAt: nowSec });
  }

  /** What the wallet polls: the current license token for an address, or null. */
  function licenseFor(address) {
    const rec = store.get(address);
    return rec ? { token: rec.token, until: rec.until, rail: rec.rail } : null;
  }

  return { issueLicense, licenseFor, configured, _store: store };
}
