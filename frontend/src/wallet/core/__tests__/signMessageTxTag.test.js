// signMessageTxTag.test.js - the ECDSA transaction tag guard (restored 2026-12-16).
import { describe, it, expect } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { messageDigest, signMessageWithKey } from '../signMessage.js';

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const TAG = hex(sha256(new TextEncoder().encode('TransactionSigningHashECDSA')));
const KEY = new Uint8Array(32).fill(7);

describe('a message that starts with the ECDSA transaction tag is refused', () => {
  it('refuses the tag followed by a 32 byte digest, for every hash and scheme', () => {
    const msg = TAG + 'ab'.repeat(32);
    for (const hash of ['sha256', 'blake2b', 'personal']) {
      for (const scheme of ['schnorr', 'ecdsa']) {
        expect(() => messageDigest(msg, { hash, scheme, encoding: 'hex' })).toThrow(/starts like a transaction signature hash/);
        expect(() => signMessageWithKey(msg, KEY, { hash, scheme, encoding: 'hex' })).toThrow(/starts like a transaction signature hash/);
      }
    }
  });
  it('still signs an ordinary message', () => {
    expect(messageDigest('vote:1', { hash: 'sha256', scheme: 'ecdsa', encoding: 'text' })).toHaveLength(32);
  });
});
