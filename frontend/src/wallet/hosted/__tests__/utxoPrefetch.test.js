import { describe, it, expect } from 'vitest';
import { utxoPrefetchUsable, UTXO_PREFETCH_MAX_AGE_MS } from '../utxoPrefetch.js';

// The freshness rule that makes the send-card UTXO prefetch safe, graded by RUNNING it.
//
// This file exists because the first version of the prefetch had its rule inline in
// wallet/web/connect.js, a DOM module no test imports, and the only coverage was a source-text
// pin. Two single-character mutations survived that pin while breaking the guarantee outright:
// flipping the comparison, and inflating the constant. Both are caught here.
//
// The rule is FAIL CLOSED by design: every doubt costs one network read, and the opposite
// mistake signs a transaction against coins the wallet no longer holds.

const ADDR = 'kaspa:qpclk9jdt007p7u502tf665p4whqswj9vaglu7t7g9t28n9qyqt65m9kmzlvx';
const OTHER = 'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
const slot = (over = {}) => ({ address: ADDR, at: 1_000_000, ...over });

describe('a prefetched UTXO read is spendable only while it is still true', () => {
  it('reuses a read taken moments ago', () => {
    expect(utxoPrefetchUsable(slot(), ADDR, 1_000_000)).toBe(true);
    expect(utxoPrefetchUsable(slot(), ADDR, 1_000_000 + 1)).toBe(true);
  });

  it('reuses at one millisecond under the age limit and refuses at the limit', () => {
    const justInside = 1_000_000 + UTXO_PREFETCH_MAX_AGE_MS - 1;
    const exactly = 1_000_000 + UTXO_PREFETCH_MAX_AGE_MS;
    expect(utxoPrefetchUsable(slot(), ADDR, justInside)).toBe(true);
    // At the boundary it is already refused: the limit is the point at which the wallet stops
    // assuming it has not spent elsewhere, so the boundary belongs to the safe side.
    expect(utxoPrefetchUsable(slot(), ADDR, exactly)).toBe(false);
    expect(utxoPrefetchUsable(slot(), ADDR, exactly + 60_000)).toBe(false);
  });

  it('keeps that limit short enough to be about one approval, not one session', () => {
    // A guard is only a guard while the window is small. This pins the ORDER OF MAGNITUDE, so
    // inflating the constant (the mutation the old source pin could not see) fails here.
    expect(UTXO_PREFETCH_MAX_AGE_MS).toBeGreaterThanOrEqual(5_000);
    expect(UTXO_PREFETCH_MAX_AGE_MS).toBeLessThanOrEqual(60_000);
  });

  it('refuses a read taken for a different address', () => {
    // The one failure here that could produce a cross-account spend attempt.
    expect(utxoPrefetchUsable(slot(), OTHER, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(slot({ address: OTHER }), ADDR, 1_000_000)).toBe(false);
  });

  it('refuses when there is nothing recorded, or nothing usable recorded', () => {
    expect(utxoPrefetchUsable(null, ADDR, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(undefined, ADDR, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(slot({ at: undefined }), ADDR, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(slot({ at: NaN }), ADDR, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(slot({ address: undefined }), undefined, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(slot(), ADDR, NaN)).toBe(false);
  });

  it('refuses a slot stamped in the future, or a clock that moved backwards', () => {
    expect(utxoPrefetchUsable(slot({ at: 2_000_000 }), ADDR, 1_000_000)).toBe(false);
  });

  it('refuses a slot the caller has spent (at = 0 is how a used read is retired)', () => {
    // wallet/web/connect.js stamps `slot.at = 0` the moment the coins are handed to a signing
    // attempt, so a retry after a rejected broadcast re-reads instead of replaying the same
    // set. That retirement only works if a zero timestamp reads as unusable at any real clock.
    expect(utxoPrefetchUsable(slot({ at: 0 }), ADDR, 1_000_000)).toBe(false);
    expect(utxoPrefetchUsable(slot({ at: 0 }), ADDR, Date.now())).toBe(false);
    expect(utxoPrefetchUsable(slot({ at: 0 }), ADDR, UTXO_PREFETCH_MAX_AGE_MS)).toBe(false);
  });
});
