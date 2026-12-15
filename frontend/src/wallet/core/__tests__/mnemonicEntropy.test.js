import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateWalletMnemonic, isValidMnemonic } from '../derivation.js';

const SRC = readFileSync(new URL('../derivation.js', import.meta.url), 'utf8');

describe('wallet mnemonic entropy', () => {
  it('creates 24-word BIP39 phrases from crypto.getRandomValues', () => {
    expect(SRC).toContain('crypto.getRandomValues(entropy)');
    expect(SRC).toContain('This browser has no CSPRNG');
    expect(SRC).toContain('This browser has no Web Crypto');
    expect(SRC).toContain('low-entropy bytes');
    expect(SRC).toContain('entropyToMnemonic');
    expect(SRC).toContain('words === 24 ? 32 : 16');
    const a = generateWalletMnemonic(24);
    const b = generateWalletMnemonic(24);
    expect(a.split(' ')).toHaveLength(24);
    expect(b.split(' ')).toHaveLength(24);
    expect(a).not.toBe(b);
    expect(isValidMnemonic(a)).toBe(true);
    expect(() => generateWalletMnemonic(18)).toThrow(/12 or 24/);
  });
});
