import { describe, expect, it } from 'vitest';
import {
  assertPassphraseConfirmation,
  maximumSpendableSompi,
  recoveryChallengeIndexes,
  recoveryChallengeMatches,
  sompiInputValue,
} from '../../../../../wallet/web/uiLogic.js';
import { receiveQrModules } from '../../../../../wallet/web/qr.js';

describe('hosted wallet setup safety', () => {
  it('requires a real passphrase confirmation before vault mutation', () => {
    expect(assertPassphraseConfirmation('strong passphrase', 'strong passphrase')).toBe('strong passphrase');
    expect(() => assertPassphraseConfirmation('short', 'short')).toThrow(/at least 8/i);
    expect(() => assertPassphraseConfirmation('aaaaaaaa', 'aaaaaaaa')).toThrow(/repeated character/i);
    expect(() => assertPassphraseConfirmation('password', 'password')).toThrow(/common password/i);
    expect(() => assertPassphraseConfirmation('strong passphrase', 'different passphrase')).toThrow(/do not match/i);
  });

  it('selects three distinct recovery positions and checks the written words', () => {
    const words = Array.from({ length: 12 }, (_, index) => `word${index + 1}`);
    const entropy = Uint8Array.from({ length: 12 }, (_, index) => index * 17);
    const indexes = recoveryChallengeIndexes(words.length, entropy);
    expect(indexes).toHaveLength(3);
    expect(new Set(indexes).size).toBe(3);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(recoveryChallengeMatches(words, indexes, indexes.map((index) => `  ${words[index].toUpperCase()} `))).toBe(true);
    expect(recoveryChallengeMatches(words, indexes, ['wrong', ...indexes.slice(1).map((index) => words[index])])).toBe(false);
  });
});

describe('hosted wallet MAX amount', () => {
  it('subtracts the exact one-output fee without converting coin values through Number', () => {
    const amount = maximumSpendableSompi([
      { amountSompi: '9007199254740993' },
      { amountSompi: '100000007' },
    ], 203600n);
    expect(amount).toBe(9007199354537400n);
    expect(sompiInputValue(amount)).toBe('90071993.545374');
  });

  it('fails closed for missing, malformed, or fee-only coins', () => {
    expect(() => maximumSpendableSompi([], 203600n)).toThrow(/no spendable/i);
    expect(() => maximumSpendableSompi([{ amountSompi: null }], 203600n)).toThrow(/invalid amount/i);
    expect(() => maximumSpendableSompi([{ amountSompi: '203600' }], 203600n)).toThrow(/cannot cover/i);
  });
});

describe('hosted wallet receive QR', () => {
  it('encodes the complete address into a square QR matrix with intact finder patterns', () => {
    const address = 'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
    const modules = receiveQrModules(address);
    expect(modules.length).toBeGreaterThanOrEqual(21);
    expect(modules.every((row) => row.length === modules.length)).toBe(true);
    expect(modules.slice(0, 7).map((row) => row.slice(0, 7).map(Number).join(''))).toEqual([
      '1111111',
      '1000001',
      '1011101',
      '1011101',
      '1011101',
      '1000001',
      '1111111',
    ]);
    expect(receiveQrModules(`${address}x`)).not.toEqual(modules);
    expect(() => receiveQrModules('')).toThrow(/receive address/i);
  });
});
