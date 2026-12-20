// Treat explicit rejection or displacement differently from a temporarily
// missing row. A failed read cannot establish rejection or free a reservation.
export function invalidatedCoin(c) {
  return !!(c?.reorged || c?.evicted || c?.replaced || c?.spent || c?.isSpent || c?.is_spent ||
    c?.unspent === false || c?.isAccepted === false || c?.is_accepted === false);
}

export function pendingCoin(c) {
  return !!c?.pending || [c?.blockDaaScore, c?.block_daa_score, c?.daaScore]
    .some(score => String(score) === '18446744073709551615');
}
