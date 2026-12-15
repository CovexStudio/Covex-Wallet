// entitlement.js - Covex Wallet PRO entitlement: verify a signed PRO license, purely.
//
// THE PRODUCT: the free wallet holds, sends, and signs. Covex Wallet PRO ($50/month) unlocks
// self-serve covenant DEPLOY (covenantDeploy.js) straight from the wallet. This file is the gate.
//
// TRUST MODEL (non-custodial, works offline). When someone pays - on-chain KAS to the treasury
// (crawler-verified, mirrors backend/src/payment_verifier.rs) OR by card - the licensing service
// on the box MINTS a license: a tiny record { addr, until, rail } signed with the licensing key.
// The wallet stores that token and VERIFIES IT LOCALLY against a pinned public key on every deploy.
// Two consequences that matter:
//   * The wallet never has to trust a live server at deploy time. A previously-issued license keeps
//     working until it expires even if the licensing service is down - the core wallet never breaks
//     because billing is unreachable.
//   * The license is BOUND TO ONE ADDRESS. A token minted for address A does not unlock a wallet
//     whose deploy key is address B, so a leaked token cannot be replayed onto another account.
//
// HONEST LIMIT, stated plainly: covenants are permissionless Kaspa transactions - anyone with the
// raw tooling can deploy one. PRO sells the CONVENIENCE of doing it from the wallet, not a
// cryptographic monopoly on deploying. This gate protects the in-wallet feature, nothing more.
//
// PURE JS, NO WASM (the noBareWasm sweep covers core/): ed25519 via @noble/curves, the same
// vetted library family the signer uses.

import { ed25519 } from '@noble/curves/ed25519';

// The licensing PUBLIC key the wallet trusts (hex, 32 bytes). The box holds the matching PRIVATE
// key (COVEX_PRO_LICENSE_KEY, from the environment) and is the only thing that can mint
// a valid license. Pinned 2026-08-17 from the owner's keypair after deriving the public half from
// the private and confirming they MATCH (a mismatched pin would refuse every real license).
export const PRO_LICENSE_PUBKEY = 'c71668998d5d9d2218e2c21262c6d6b4ca1985488c6a988cd671a2b4164ec3b7';

const LICENSE_DOMAIN = 'covex-pro/v1'; // domain-separation tag, part of the signed bytes
const enc = new TextEncoder();

function hexToBytes(hex) {
  const h = String(hex || '').trim().toLowerCase();
  if (h.length % 2 !== 0 || /[^0-9a-f]/.test(h)) throw new Error('license: value is not even-length hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const bytesToHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');

// ── base64url (cross-env, no btoa/Buffer dependency) ─────────────────────────────
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function b64urlFromBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '' : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '' : B64[c & 63];
  }
  return out;
}
function bytesFromB64url(str) {
  const s = String(str || '');
  if (/[^A-Za-z0-9\-_]/.test(s)) throw new Error('license: token is not valid base64url');
  const bytes = [];
  for (let i = 0; i < s.length; i += 4) {
    const a = B64.indexOf(s[i]), b = B64.indexOf(s[i + 1]);
    const c = s[i + 2] === undefined ? -1 : B64.indexOf(s[i + 2]);
    const d = s[i + 3] === undefined ? -1 : B64.indexOf(s[i + 3]);
    bytes.push((a << 2) | (b >> 4));
    if (c !== -1) bytes.push(((b & 15) << 4) | (c >> 2));
    if (d !== -1) bytes.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(bytes);
}

// The signed bytes are reconstructed from the PARSED fields in a fixed order, so the JSON encoding
// is only transport: tampering with any field below changes these bytes and breaks the signature.
function canonicalBytes({ addr, until, rail, iss }) {
  return enc.encode(`${LICENSE_DOMAIN}\n${addr}\n${until}\n${rail}\n${iss}`);
}

/**
 * Mint a license token. The BOX (and tests) call this; it needs the licensing PRIVATE key, which
 * the wallet never has. Exported here so there is ONE license format both sides agree on.
 * @param {{addr:string, until:number, rail?:string, iss?:number}} claims
 * @param {string} privKeyHex - 32-byte ed25519 private key, hex
 */
export function mintLicense(claims, privKeyHex) {
  if (!claims || typeof claims.addr !== 'string' || !claims.addr) throw new Error('license: addr required');
  const until = Number(claims.until);
  if (!Number.isInteger(until) || until <= 0) throw new Error('license: until must be a positive unix time');
  const payload = {
    v: 1,
    addr: claims.addr,
    until,
    rail: claims.rail === 'card' ? 'card' : 'onchain',
    iss: Number.isInteger(claims.iss) ? claims.iss : Math.floor(Date.now() / 1000),
  };
  const sig = ed25519.sign(canonicalBytes(payload), hexToBytes(privKeyHex));
  return `${b64urlFromBytes(enc.encode(JSON.stringify(payload)))}.${b64urlFromBytes(sig)}`;
}

/**
 * Verify a license token against the pinned (or supplied) licensing public key.
 * @returns {{ok:boolean, reason:string, addr?:string, until?:number, rail?:string, iss?:number}}
 */
export function verifyLicense(token, nowSec, pubKeyHex = PRO_LICENSE_PUBKEY) {
  if (!pubKeyHex) return { ok: false, reason: 'PRO is not available yet: no licensing key is configured.' };
  if (typeof token !== 'string' || !token.includes('.')) return { ok: false, reason: 'No PRO license present.' };
  const dot = token.indexOf('.');
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytesFromB64url(token.slice(0, dot))));
  } catch {
    return { ok: false, reason: 'PRO license is malformed.' };
  }
  const { addr, until, rail, iss } = payload || {};
  if (typeof addr !== 'string' || !Number.isInteger(until)) return { ok: false, reason: 'PRO license is missing fields.' };
  let good;
  try {
    good = ed25519.verify(bytesFromB64url(token.slice(dot + 1)), canonicalBytes({ addr, until, rail, iss }), hexToBytes(pubKeyHex));
  } catch {
    return { ok: false, reason: 'PRO license signature is invalid.' };
  }
  if (!good) return { ok: false, reason: 'PRO license signature is invalid.' };
  if (Number(nowSec) >= until) return { ok: false, reason: 'PRO license has expired.', addr, until, rail, iss };
  return { ok: true, reason: 'ok', addr, until, rail: rail === 'card' ? 'card' : 'onchain', iss };
}

/**
 * The DEPLOY GATE. Throws an honest, user-facing error unless a valid, unexpired license bound to
 * THIS wallet's deploy address is present. Returns the verified license on success.
 * @param {{token:string, walletAddress:string, nowSec:number, pubKeyHex?:string}} p
 */
export function assertProForDeploy({ token, walletAddress, nowSec, pubKeyHex = PRO_LICENSE_PUBKEY }) {
  const res = verifyLicense(token, nowSec, pubKeyHex);
  if (!res.ok) {
    throw new Error(`Covex Wallet PRO required to deploy a covenant. ${res.reason}`);
  }
  if (res.addr !== walletAddress) {
    throw new Error('This PRO license was issued for a different wallet address than the one deploying.');
  }
  return res;
}

export const _internals = { canonicalBytes, b64urlFromBytes, bytesFromB64url, hexToBytes, bytesToHex };
