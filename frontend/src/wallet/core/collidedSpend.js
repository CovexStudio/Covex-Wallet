// Missing inputs can come from contention, a displaced parent or a stale view.
// The node's words alone cannot establish the user's balance or whether a retry is safe.
export const COLLIDED_COPY = 'A coin needed for this transaction may no longer be available. Check your transaction history and refresh your balance before continuing.';
const PATTERNS = [
  /already spent/i,
  /double[ -]?spend/i,
  /\borphan/i,
  /missing (outpoint|input|utxo)/i,
  /outpoint[^.]*(not found|missing|unknown)/i,
  /utxo[^.]*not found/i,
  /input[^.]*(spent|not found)/i,
];
/** Recognize reports of unavailable inputs without inferring which transaction succeeded. */
export function isCollidedSpend(text) {
  const t = String(text || '');
  return PATTERNS.some((re) => re.test(t));
}
/** An Error with the plain copy, code coin_moved, and the node text kept on nodeText. */
export function collidedError(nodeText, base) {
  const e = base instanceof Error ? base : new Error(COLLIDED_COPY);
  e.message = COLLIDED_COPY;
  e.code = 'coin_moved';
  e.nodeText = String(nodeText || '').slice(0, 500);
  return e;
}
/** The words to show for an error: the plain copy for a collided spend, else the error's own words. */
export function plainSpendError(e) {
  const t = String(e?.message || e || '');
  return e?.code === 'coin_moved' || isCollidedSpend(t) ? COLLIDED_COPY : t;
}
