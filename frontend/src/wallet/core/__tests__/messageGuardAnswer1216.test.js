// messageGuardAnswer1216.test.js - the transaction tag guard refuses at once, with the exact
// words, and nothing is parked for approval (real-wallet check 5, 2026-12-16).
import { describe, it, expect, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { messageDigest, signMessageWithKey, signPersonalMessage, assertMessageSignable } from '../signMessage.js';
import { createHostedRouter } from '../../hosted/hostedRouter.js';
import { PAGE_MESSAGES } from '../../ext/messages.js';

const REFUSAL = 'This message starts like a transaction signature hash, so it is not signed as a message.';
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const TAG = hex(sha256(new TextEncoder().encode('TransactionSigningHashECDSA')));
const KEY = new Uint8Array(32).fill(7);
const SITE = 'https://covex.studio';
const ADDR = 'kaspa:qtestaddress';

function keyring({ locked = false } = {}) {
  const connected = new Set([SITE]);
  return {
    locked,
    connectionApprovalSnapshot: vi.fn(async () => ({ vaultFingerprint: 'v', accountFingerprint: ADDR })),
    isConnected: vi.fn(async (o) => connected.has(o)),
    accountsFor: vi.fn(async (o) => (!locked && connected.has(o) ? [ADDR] : [])),
    connectionAuthorizationSnapshot: vi.fn(async () => ({ vaultFingerprint: 'v', accountFingerprint: ADDR })),
  };
}

describe('the guard itself', () => {
  it('refuses a text message that starts with the text TransactionSigningHashECDSA, for every hash and scheme', () => {
    for (const hash of ['sha256', 'blake2b', 'personal']) {
      for (const scheme of ['schnorr', 'ecdsa']) {
        const o = { hash, scheme, encoding: 'text' };
        expect(() => messageDigest('TransactionSigningHashECDSA test', o)).toThrow(REFUSAL);
        expect(() => signMessageWithKey('TransactionSigningHashECDSA test', KEY, o)).toThrow(REFUSAL);
        expect(() => assertMessageSignable('TransactionSigningHashECDSA test', o)).toThrow(REFUSAL);
      }
    }
  });
  it('refuses the same text given as hex bytes', () => {
    const h = hex(new TextEncoder().encode('TransactionSigningHashECDSA test'));
    expect(() => messageDigest(h, { hash: 'sha256', encoding: 'hex' })).toThrow(REFUSAL);
  });
  it('refuses it on the plain personal path too', () => {
    expect(() => signPersonalMessage('TransactionSigningHashECDSA test', KEY)).toThrow(REFUSAL);
    expect(signPersonalMessage('vote:1', KEY)).toMatch(/^[0-9a-f]{128}$/);
  });
  it('still refuses bytes that start with the 32 byte tag', () => {
    expect(() => messageDigest(TAG + 'ab'.repeat(32), { hash: 'sha256', encoding: 'hex' })).toThrow(REFUSAL);
  });
  it('still signs ordinary messages', () => {
    expect(messageDigest('vote:1', { hash: 'sha256', scheme: 'ecdsa' })).toHaveLength(32);
    // 2026-12-17: the Schnorr domain name TransactionSigningHash is refused too.
    expect(() => messageDigest('TransactionSigningHash test', { hash: 'sha256' })).toThrow(REFUSAL);
    expect(messageDigest('TransactionSigning test', { hash: 'sha256' })).toHaveLength(32);
  });
});

describe('the hosted wallet router answers the guard refusal at once', () => {
  const cases = [
    ['text, sha256', { message: 'TransactionSigningHashECDSA test', options: { hash: 'sha256' } }],
    ['text, sha256, ecdsa', { message: 'TransactionSigningHashECDSA test', options: { hash: 'sha256', scheme: 'ecdsa' } }],
    ['text, plain', { message: 'TransactionSigningHashECDSA' }],
    ['hex tag', { message: TAG + 'ab'.repeat(32), options: { hash: 'sha256', encoding: 'hex' } }],
  ];
  for (const [name, payload] of cases) {
    it(`${name}: rejects with the exact refusal and parks nothing`, async () => {
      const router = createHostedRouter({ keyring: keyring(), allowedOrigins: [SITE], approvalTimeoutMs: 5_000 });
      const changes = vi.fn();
      const r2 = createHostedRouter({ keyring: keyring(), allowedOrigins: [SITE], approvalTimeoutMs: 5_000, onPendingChange: changes });
      await expect(router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, payload, SITE)).rejects.toThrow(REFUSAL);
      await expect(r2.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, payload, SITE)).rejects.toThrow(REFUSAL);
      expect(router.pendingList()).toHaveLength(0);
      expect(r2.pendingList()).toHaveLength(0);
      expect(changes).not.toHaveBeenCalled();
    });
  }
  it('refuses the same way while the wallet is locked, instead of parking', async () => {
    const router = createHostedRouter({ keyring: keyring({ locked: true }), allowedOrigins: [SITE], approvalTimeoutMs: 5_000 });
    await expect(router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: 'TransactionSigningHashECDSA test', options: { hash: 'sha256' } }, SITE)).rejects.toThrow(REFUSAL);
    expect(router.pendingList()).toHaveLength(0);
  });
  it('an ordinary message still parks for approval', async () => {
    const router = createHostedRouter({ keyring: keyring(), allowedOrigins: [SITE], approvalTimeoutMs: 200 });
    const p = router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: 'vote:1', options: { hash: 'sha256' } }, SITE);
    p.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
    await expect(p).rejects.toThrow(/timed out/);
  });
  it('bad options are still refused with their own words', async () => {
    const router = createHostedRouter({ keyring: keyring(), allowedOrigins: [SITE], approvalTimeoutMs: 200 });
    await expect(router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: 'vote:1', options: { hash: 'md5' } }, SITE)).rejects.toThrow(/personal, sha256 or blake2b/);
    expect(router.pendingList()).toHaveLength(0);
  });
});
