// collidedSpend.js. A spend that lost a race for the same coin (someone else's transaction took it
// first) is refused whole by the node: nothing is taken. The node's own words for that are technical,
// so the event site and Covex Wallet show this plain sentence instead and keep the node text aside.
export const COLLIDED_COPY = 'Someone entered at the same moment. Nothing was taken. Sign again to enter.';
const PATTERNS = [
  /already spent/i,
  /double[ -]?spend/i,
  /\borphan/i,
  /missing (outpoint|input|utxo)/i,
  /outpoint[^.]*(not found|missing|unknown)/i,
  /utxo[^.]*not found/i,
  /input[^.]*(spent|not found)/i,
];
/** True when the text is the node refusing a spend because its coin was already taken. */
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
