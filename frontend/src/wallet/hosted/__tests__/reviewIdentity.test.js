import { it, expect } from 'vitest';
import { assertReviewedSigner, needsScriptReview } from '../../../../../wallet/web/requestTrust.js';

it('requires the same unlocked signing account on the same network at approval time', () => {
  const who = { address: 'account-a', network: 'testnet', locked: false };
  expect(() => assertReviewedSigner(who, { ...who })).not.toThrow();
  for (const change of [{ address: 'account-b' }, { network: 'mainnet' }, { locked: true }, { address: null }]) {
    expect(() => assertReviewedSigner(who, { ...who, ...change })).toThrow(/changed/);
  }
  expect(() => assertReviewedSigner(null, who)).toThrow();
});

it('requires explicit acknowledgement when any destination has unknown rules', () => {
  for (const role of ['unknown', 'other-script']) {
    expect(needsScriptReview({ outputs: [{ role: 'yours' }, { role }] })).toBe(true);
  }
  expect(needsScriptReview({ outputs: [{ role: 'other-key' }] })).toBe(false);
});
