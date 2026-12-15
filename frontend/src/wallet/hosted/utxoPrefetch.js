// utxoPrefetch.js - the one rule deciding whether a prefetched UTXO read may still be spent.
//
// WHY THIS IS ITS OWN MODULE. The wallet's send approval card starts reading the sender's
// spendable coins when the card RENDERS rather than when Approve is pressed, so the network
// round trip overlaps the seconds a human spends reading the request instead of being dead time
// after their click. That is a latency win, but it introduces the one thing a signing path may
// never do: sign against a coin set that is no longer true. The guard below is the entire
// safety argument for the optimisation, and wallet/web/connect.js is a DOM module that no test
// imports or executes - a guard living there could only ever be graded by matching source text,
// and the mutations that matter most (flipping the comparison, inflating the constant) survive
// that. Pure, exported, and clock-injected, it is graded by running it.
//
// SPENT MEANS SPENT. A slot handed to a signing attempt is stamped `at = 0` by the caller so
// this function reports it unusable forever after. Without that, a broadcast the node rejects -
// exactly what a moved or partially-spent coin set produces - would hand the identical stale
// set to the user's retry and fail the same way.

/** How long a prefetched read may be reused before it must be re-read live. Short on purpose:
 *  the whole window is the few seconds a person spends reading an approval card, and anything
 *  longer assumes, without checking, that the wallet has not spent elsewhere in the meantime. */
export const UTXO_PREFETCH_MAX_AGE_MS = 30_000;

/**
 * May this prefetched read be spent, or must the caller do a live one?
 *
 * FAIL CLOSED: every uncertainty (no slot, a slot for another address, an unusable or absent
 * timestamp, a clock that moved backwards) answers false, which costs one network read. The
 * opposite mistake costs a transaction signed against coins the wallet no longer holds.
 *
 * @param {{address?: string, at?: number}|null|undefined} slot - the recorded prefetch
 * @param {string} address - the address the imminent signature will spend FROM
 * @param {number} nowMs - current time in ms (injected so the rule is testable without a clock)
 * @returns {boolean}
 */
export function utxoPrefetchUsable(slot, address, nowMs) {
  if (!slot) return false;
  // A read taken for a different address is not this wallet's coins. Checked before anything
  // else because it is the only failure here that could produce a cross-account spend attempt.
  if (!address || slot.address !== address) return false;
  if (!Number.isFinite(slot.at) || !Number.isFinite(nowMs)) return false;
  const age = nowMs - slot.at;
  // A negative age means the clock moved backwards (or the slot is stamped in the future);
  // neither is a reason to trust it.
  if (age < 0) return false;
  return age < UTXO_PREFETCH_MAX_AGE_MS;
}
