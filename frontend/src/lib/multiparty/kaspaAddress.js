// kaspaAddress.js - pure Kaspa address -> x-only pubkey decoding for multi-party
// covenant member keys (multi-party plan I1).
//
// WHY THIS EXISTS: contributing a multisig member key needs the member's 32-byte
// x-only public key, and no integrated wallet API exposes one. But Kaspa
// PubKey-version (schnorr) addresses literally ENCODE the x-only pubkey as their
// payload, so the counterparty's plain address is enough - decoded locally, in
// this module, with nothing sent anywhere. The app's canonical codec
// (@onekeyfe/kaspa-wasm) is a wasm-bindgen web build that cannot run in
// node/vitest and is a 1MB+ lazy chunk in the browser, so this is a small pure
// re-implementation of the Kaspa cashaddr-variant codec, pinned byte-for-byte to
// ground-truth vectors GENERATED FROM kaspa-wasm itself
// (see __tests__/kaspaAddress.test.js).
//
// HONESTY RULES (load-bearing - a mis-decoded member key locks funds to a key
// nobody holds):
//   - The checksum is verified for real. No best-effort decode, ever.
//   - Version coverage matches what the codebase can actually use: only
//     PubKey/schnorr (version 0) payloads ARE member keys. ECDSA (version 1)
//     and ScriptHash (version 8) addresses are structurally decoded but
//     REJECTED with an actionable message - their payloads are not schnorr
//     member keys and treating them as one would burn funds. Unknown versions
//     are rejected outright rather than guessed at.
//   - An x that is not on secp256k1 is rejected even if perfectly encoded:
//     no signature can ever exist for it.

import { schnorr } from '@noble/curves/secp256k1';

// Kaspa's cashaddr-variant base32 charset (same as BCH cashaddr).
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const REV = (() => {
  const m = Object.create(null);
  for (let i = 0; i < CHARSET.length; i++) m[CHARSET[i]] = i;
  return m;
})();

// Address versions (rusty-kaspa kaspa-addresses): payload length per version.
export const ADDRESS_VERSION = Object.freeze({
  PUBKEY: 0,        // 32-byte x-only schnorr pubkey - the ONLY version that yields a member key
  PUBKEY_ECDSA: 1,  // 33-byte compressed ECDSA pubkey - NOT usable as a schnorr member key
  SCRIPT_HASH: 8,   // 32-byte blake2b script hash - contains no public key at all
});
const VERSION_PAYLOAD_LEN = { 0: 32, 1: 33, 8: 32 };

// MAINNET ONLY (owner directive 2026-08-10): the one prefix the app operates on. The
// kaspatest entry this list used to carry let a testnet address pass validation on
// money-input surfaces; the decoder now rejects it with a plain message.
const KNOWN_PREFIXES = ['kaspa'];

/** BCH-cashaddr polymod over 5-bit values (BigInt: the accumulator is 40 bits). */
function polymod(values) {
  let c = 1n;
  for (const d of values) {
    const c0 = c >> 35n;
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
    if (c0 & 0x01n) c ^= 0x98f2bc8e61n;
    if (c0 & 0x02n) c ^= 0x79b76d99e2n;
    if (c0 & 0x04n) c ^= 0xf33e5fb3c4n;
    if (c0 & 0x08n) c ^= 0xae2eabe2a8n;
    if (c0 & 0x10n) c ^= 0x1e4f43e470n;
  }
  return c ^ 1n;
}

/** checksum(payload5, prefix): polymod(prefix&0x1f ++ [0] ++ payload5 ++ [0;8]). */
function checksum(payload5, prefix) {
  const vals = [];
  for (const ch of prefix) vals.push(ch.charCodeAt(0) & 0x1f);
  vals.push(0);
  for (const v of payload5) vals.push(v);
  for (let i = 0; i < 8; i++) vals.push(0);
  return polymod(vals);
}

/** Regroup 5-bit values into bytes, discarding the sub-byte remainder
 *  (the checksum already covers the raw 5-bit string, so tampered padding fails there). */
function conv5to8(five) {
  const out = [];
  let buff = 0;
  let bits = 0;
  for (const v of five) {
    buff = (buff << 5) | v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((buff >> bits) & 0xff);
      buff &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

const toHex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Decode a Kaspa address string to { prefix, version, payload }. Format layer only:
 * verifies case rule, prefix, charset, REAL checksum, version and payload length.
 * Throws an Error with a user-actionable message on any defect - never mis-decodes.
 *
 * @param {string} address - e.g. "kaspa:qpumuen7..." (all-lower or all-upper)
 * @returns {{ prefix: string, version: number, payload: Uint8Array }}
 */
export function decodeKaspaAddress(address) {
  if (typeof address !== 'string' || !address.trim()) {
    throw new Error('Enter a Kaspa address.');
  }
  let s = address.trim();
  // bech32/cashaddr case rule: all-lower or all-upper is the same address; a MIX
  // means a corrupted copy-paste, so reject it instead of guessing.
  const lower = s.toLowerCase();
  if (s !== lower && s !== s.toUpperCase()) {
    throw new Error('Mixed-case address: Kaspa addresses are all-lowercase (or all-uppercase). Re-copy it.');
  }
  s = lower;
  const sep = s.indexOf(':');
  if (sep < 1) {
    throw new Error('Missing network prefix: a Kaspa address looks like kaspa:...');
  }
  const prefix = s.slice(0, sep);
  const data = s.slice(sep + 1);
  if (!KNOWN_PREFIXES.includes(prefix)) {
    throw new Error(`Unsupported address prefix "${prefix}:". This app supports mainnet kaspa: addresses only.`);
  }
  if (data.length <= 8) {
    throw new Error('Address is too short: the part after ":" is truncated.');
  }
  const values = new Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = REV[data[i]];
    if (v === undefined) {
      throw new Error(`Invalid character "${data[i]}" in the address (not in the Kaspa base32 charset). Re-copy it.`);
    }
    values[i] = v;
  }
  const payload5 = values.slice(0, -8);
  // The trailing 8 chars are a 40-bit checksum.
  let want = 0n;
  for (const v of values.slice(-8)) want = (want << 5n) | BigInt(v);
  if (checksum(payload5, prefix) !== want) {
    throw new Error('Address checksum failed: the address has a typo or was truncated. Re-copy it exactly.');
  }
  const bytes = conv5to8(payload5);
  if (bytes.length < 1) throw new Error('Address payload is empty.');
  const version = bytes[0];
  const payload = bytes.slice(1);
  const expectedLen = VERSION_PAYLOAD_LEN[version];
  if (expectedLen === undefined) {
    throw new Error(`Unknown address version ${version}: this app understands PubKey (schnorr), ECDSA and P2SH Kaspa addresses only.`);
  }
  if (payload.length !== expectedLen) {
    throw new Error(`Malformed address: version ${version} requires a ${expectedLen}-byte payload, got ${payload.length}. (A schnorr PubKey address carries exactly 32 bytes.)`);
  }
  return { prefix, version, payload };
}

/**
 * The address prefix a network id requires. MAINNET ONLY (owner directive 2026-08-10):
 * any mainnet* id -> kaspa; everything else fails loudly. The testnet arm this used to
 * carry handed back kaspatest, which let a whole deploy flow proceed toward a network
 * the backend refuses to serve.
 */
export function expectedPrefixForNetwork(networkId) {
  const n = String(networkId || '').toLowerCase();
  if (n.startsWith('mainnet')) return 'kaspa';
  throw new Error(`Unsupported network "${networkId}": this app is mainnet-only.`);
}

/** Throws unless xonlyHex is the x coordinate of a real secp256k1 point.
 *  An off-curve x can never be signed for - locking funds to it burns them. */
function assertOnCurve(xonlyHex) {
  try {
    schnorr.utils.lift_x(BigInt('0x' + xonlyHex));
  } catch {
    throw new Error('Not a valid public key: this 32-byte value is not the X coordinate of a secp256k1 point, so no one could ever sign for it (funds locked to it would be unspendable).');
  }
}

/** 32-byte schnorr x-only hex from a mainnet kaspa: address, or '' if this address is not that key. */
export function schnorrXonlyHexFromAddress(address) {
  try {
    const { version, payload } = decodeKaspaAddress(address);
    if (version !== ADDRESS_VERSION.PUBKEY || !payload || payload.length !== 32) return '';
    const hex = Array.from(payload, (b) => b.toString(16).padStart(2, '0')).join('');
    assertOnCurve(hex);
    return hex;
  } catch {
    return '';
  }
}

/** Regroup bytes into 5-bit values, zero-padding the final sub-5-bit remainder
 *  (the exact inverse of conv5to8's discard; the checksum covers the padded string). */
function conv8to5(bytes) {
  const out = [];
  let buff = 0;
  let bits = 0;
  for (const b of bytes) {
    buff = (buff << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((buff >> bits) & 0x1f);
      buff &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out.push((buff << (5 - bits)) & 0x1f);
  return out;
}

/**
 * ENCODE a Kaspa address: the exact inverse of decodeKaspaAddress, added 2026-08-17 for
 * the wallet core (deriving an address from a derived key). Same codec, same file, same
 * polymod and checksum functions, so encode and decode cannot drift apart - and the
 * decoder doubles as the encoder's checksum oracle: every encoded address must survive
 * decodeKaspaAddress unchanged (pinned in wallet/core/__tests__/address.roundtrip.test.js,
 * with wasm ground-truth parity in address.wasm.test.js).
 *
 * Honesty rules inherited from the decoder:
 *   - PUBKEY payloads must be a real on-curve x (an off-curve x can never be signed for;
 *     encoding it would mint an address whose funds are unspendable).
 *   - MAINNET ONLY: the kaspa: prefix, same as everything else in this codebase.
 *
 * @param {Uint8Array} payload - version-specific payload (32-byte x-only for PUBKEY)
 * @param {{version?: number, prefix?: string}} [opts]
 * @returns {string} the kaspa:... address, all-lowercase
 */
export function encodeKaspaAddress(payload, { version = ADDRESS_VERSION.PUBKEY, prefix = 'kaspa' } = {}) {
  if (!KNOWN_PREFIXES.includes(prefix)) {
    throw new Error(`Unsupported address prefix "${prefix}:". This app supports mainnet kaspa: addresses only.`);
  }
  const expectedLen = VERSION_PAYLOAD_LEN[version];
  if (expectedLen === undefined) {
    throw new Error(`Unknown address version ${version}: this app encodes PubKey (schnorr), ECDSA and P2SH Kaspa addresses only.`);
  }
  if (!(payload instanceof Uint8Array) || payload.length !== expectedLen) {
    throw new Error(`Malformed payload: version ${version} requires exactly ${expectedLen} bytes, got ${payload instanceof Uint8Array ? payload.length : typeof payload}.`);
  }
  if (version === ADDRESS_VERSION.PUBKEY) assertOnCurve(toHex(payload));
  const five = conv8to5(Uint8Array.from([version, ...payload]));
  const check = checksum(five, prefix);
  let s = prefix + ':';
  for (const v of five) s += CHARSET[v];
  for (let i = 7; i >= 0; i--) s += CHARSET[Number((check >> BigInt(5 * i)) & 0x1fn)];
  return s;
}

/**
 * Semantic layer: decode an address AND require that it actually yields a usable
 * schnorr member key on the given network. Rejections say what to do instead.
 *
 * @param {string} address
 * @param {string} networkId - the app network id ('mainnet', 'mainnet-1')
 * @returns {string} lowercase 64-hex x-only pubkey
 */
export function addressToXonlyPubkey(address, networkId) {
  const { prefix, version, payload } = decodeKaspaAddress(address);
  const expected = expectedPrefixForNetwork(networkId);
  if (prefix !== expected) {
    throw new Error(`Wrong network: this address does not use the ${expected}: prefix that ${networkId} requires.`);
  }
  if (version === ADDRESS_VERSION.PUBKEY_ECDSA) {
    throw new Error('This is an ECDSA-version address: its 33-byte key cannot serve as a schnorr multisig member key. Ask the member for their schnorr (PubKey-version) address or their 64-hex x-only public key.');
  }
  if (version === ADDRESS_VERSION.SCRIPT_HASH) {
    throw new Error('This is a script-hash (P2SH) address: it contains no public key at all. Ask the member for their schnorr (PubKey-version) address or their 64-hex x-only public key.');
  }
  if (version !== ADDRESS_VERSION.PUBKEY) {
    // decodeKaspaAddress already rejects unknown versions; kept as a fail-closed backstop.
    throw new Error(`Unsupported address version ${version} for a member key.`);
  }
  return toHex(payload);
}

/**
 * What the multisig member field accepts: a Kaspa address (decoded locally) OR a
 * raw 64-hex x-only pubkey (with optional 0x prefix, any hex case). Both forms
 * are validated to be a real on-curve key. Returns lowercase 64-hex.
 *
 * @param {string} input
 * @param {string} networkId
 * @returns {string}
 */
export function memberInputToXonly(input, networkId) {
  const s = String(input ?? '').trim();
  if (!s) {
    throw new Error("Enter the member's Kaspa address or their 64-hex x-only public key.");
  }
  const hexish = s.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]+$/.test(hexish) && !hexish.includes(':')) {
    if (hexish.length !== 64) {
      throw new Error(`An x-only public key is exactly 64 hex characters (32 bytes); got ${hexish.length}. If this is an address, paste it with its kaspa: prefix.`);
    }
    const xonly = hexish.toLowerCase();
    assertOnCurve(xonly);
    return xonly;
  }
  const xonly = addressToXonlyPubkey(s, networkId);
  assertOnCurve(xonly);
  return xonly;
}
