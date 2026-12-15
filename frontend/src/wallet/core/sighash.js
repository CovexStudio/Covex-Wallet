// sighash.js (wallet stream, G10). The six signature hash types Kaspa consensus allows, their
// names in a plan, and what each one means for the person signing, in plain words. Shared by
// Covex Wallet's review and the Covex page review so both say the same thing.
//
// A signature always covers the coin it signs. The type says what else it covers:
//   all            every coin and every output. Nothing can change after you sign.
//   none           every coin, no outputs. Anyone may later decide where the coins go.
//   single         every coin and only the output at the same position as your coin.
//   *_anyone       only your own coin, so other people may add their coins later.

export const SIGHASH = Object.freeze({
  all: 0x01,
  none: 0x02,
  single: 0x04,
  all_anyone: 0x81,
  none_anyone: 0x82,
  single_anyone: 0x84,
});

const BY_NUMBER = new Map(Object.entries(SIGHASH).map(([k, v]) => [v, k]));

/** A plan's sighash field (a name above, or the consensus number) to the consensus number. */
export function sighashOf(value) {
  if (value === undefined || value === null || value === '') return SIGHASH.all;
  const text = String(value).trim().toLowerCase();
  let n = null;
  if (typeof value === 'number') n = value;
  else if (/^[0-9]{1,3}$/.test(text)) n = Number(text);
  else if (/^0x[0-9a-f]{1,2}$/.test(text)) n = parseInt(text.slice(2), 16);
  if (n !== null) {
    if (BY_NUMBER.has(n)) return n;
  } else {
    const name = text.replace(/[\s-]+/g, '_').replace(/_?(anyonecanpay|anyone_can_pay)$/, '_anyone');
    if (Object.prototype.hasOwnProperty.call(SIGHASH, name)) return SIGHASH[name];
  }
  throw new Error(`Signature type "${value}" is not one Kaspa allows. Use all, none, single, all_anyone, none_anyone or single_anyone.`);
}

export function sighashName(n) {
  const k = BY_NUMBER.get(Number(n));
  if (!k) throw new Error(`Signature type ${n} is not one Kaspa allows.`);
  return k;
}

/**
 * What a signature of this type lets other people do afterwards, for the review screen.
 * `outputIndex` is the input's position (SINGLE signs the output with the same position).
 */
export function sighashWords(n, { inputIndex = 0, outputCount = 0 } = {}) {
  const t = Number(n);
  const anyone = (t & 0x80) === 0x80;
  const base = t & 0x07;
  const coins = anyone
    ? 'It covers only this coin, so other people can still add their own coins to this transaction.'
    : 'It covers every coin in this transaction, so nobody can add or remove a coin.';
  let outs;
  if (base === 0x01) outs = 'It covers every output, so nobody can change where the KAS goes.';
  else if (base === 0x02) outs = 'It covers no outputs, so whoever completes the transaction decides where this coin\'s KAS goes.';
  else if (inputIndex < outputCount) outs = `It covers only output ${inputIndex + 1}, so the other outputs can still be changed or added.`;
  else outs = 'It covers no output, because this transaction has no output at the same position. Whoever completes it decides where the KAS goes.';
  const title = t === SIGHASH.all
    ? 'Signs the whole transaction'
    : anyone && base === 0x01 ? 'Signs your coin and every output'
      : base === 0x02 ? (anyone ? 'Signs only your coin' : 'Signs the coins, not the outputs')
        : (anyone ? 'Signs your coin and one output' : 'Signs the coins and one output');
  const risky = base === 0x02 || (base === 0x04 && inputIndex >= outputCount);
  return { type: t, name: sighashName(t), title, coins, outputs: outs, text: `${coins} ${outs}`, risky };
}
