import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parsePaymentText, kasNumberFromText, priceFromAnswer, usdText, initialOf } from '../../../../../wallet/web/walletExtrasLogic.js';
import { isKaspaAddress } from '../../../../../wallet/web/walletView.js';

const WEB = path.resolve(__dirname, '../../../../../wallet/web');
// A valid mainnet address built for the test: version 0, 32 bytes of 0x11.
const CS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(v) { let c = 1n; for (const d of v) { const c0 = c >> 35n; c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d); if (c0 & 1n) c ^= 0x98f2bc8e61n; if (c0 & 2n) c ^= 0x79b76d99e2n; if (c0 & 4n) c ^= 0xf33e5fb3c4n; if (c0 & 8n) c ^= 0xae2eabe2a8n; if (c0 & 16n) c ^= 0x1e4f43e470n; } return c ^ 1n; }
function conv(data) { let acc = 0, bits = 0; const out = []; for (const v of data) { acc = (acc << 8) | v; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); } } if (bits) out.push((acc << (5 - bits)) & 31); return out; }
function addr(byte) { const d5 = conv([0, ...new Array(32).fill(byte)]); const pm = polymod([...[...'kaspa'].map((c) => c.charCodeAt(0) & 31), 0, ...d5, 0, 0, 0, 0, 0, 0, 0, 0]); const ck = []; for (let i = 0; i < 8; i++) ck.push(Number((pm >> BigInt(5 * (7 - i))) & 31n)); return 'kaspa:' + [...d5, ...ck].map((x) => CS[x]).join(''); }
const VALID = addr(0x11);

describe('walletExtrasLogic', () => {
  it('the test address is valid', () => { expect(isKaspaAddress(VALID)).toBe(true); });
  it('reads a plain address', () => {
    expect(parsePaymentText('  ' + VALID + ' ')).toEqual({ address: VALID, amount: '' });
  });
  it('reads a kaspa: payment link with an amount, as the Receive screen makes it', () => {
    expect(parsePaymentText(VALID + '?amount=12.5')).toEqual({ address: VALID, amount: '12.5' });
    expect(parsePaymentText(VALID.toUpperCase().replace('KASPA:', 'kaspa:') + '?amount=1')).toEqual({ address: VALID, amount: '1' });
  });
  it('refuses a bad amount instead of guessing', () => {
    expect(parsePaymentText(VALID + '?amount=abc').error).toMatch(/amount/);
    expect(parsePaymentText(VALID + '?amount=0').error).toMatch(/amount/);
    expect(parsePaymentText(VALID + '?amount=1.123456789').error).toMatch(/amount/);
  });
  it('rejects text that is not an address', () => {
    expect(parsePaymentText('').error).toBeTruthy();
    expect(parsePaymentText('hello').error).toMatch(/not a Kaspa address/);
    expect(parsePaymentText(VALID.slice(0, -1) + (VALID.endsWith('q') ? 'p' : 'q')).error).toMatch(/not a Kaspa address/);
  });
  it('reads numbers, prices and dollar text', () => {
    expect(kasNumberFromText('2,240.35 KAS')).toBe(2240.35);
    expect(kasNumberFromText('Unavailable')).toBe(null);
    expect(priceFromAnswer({ price: 0.0842 })).toBe(0.0842);
    expect(priceFromAnswer({ price: 'x' })).toBe(null);
    expect(priceFromAnswer(null)).toBe(null);
    expect(usdText(2240.35, 0.0842)).toBe('$188.64');
    expect(usdText(-25, 0.0842)).toBe('-$2.11');
    expect(usdText(0.01, 0.0842)).toBe('$0.0008');
    expect(usdText(10, null)).toBe('');
    expect(initialOf('alice')).toBe('A');
    expect(initialOf('  ')).toBe('K');
  });
  it('the new UI text has no em or en dashes and no bullet dots', () => {
    for (const f of ['walletExtras.js', 'walletExtrasLogic.js', 'index.html']) {
      const src = fs.readFileSync(path.join(WEB, f), 'utf8');
      expect(src).not.toMatch(/[\u2013\u2014\u2022]/);
    }
  });
});
