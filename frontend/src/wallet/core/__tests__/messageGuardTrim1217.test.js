// messageGuardTrim1217.test.js - the transaction tag guard also refuses a domain name hidden
// behind leading whitespace, control or zero-width characters, written in any letter case, or
// spelled as hex text (check 5 side finding, 2026-12-17). Normal messages still sign.
import { describe, it, expect, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { messageDigest, signMessageWithKey, signPersonalMessage, assertMessageSignable } from '../signMessage.js';
import { createHostedRouter } from '../../hosted/hostedRouter.js';
import { PAGE_MESSAGES } from '../../ext/messages.js';
import { existsSync } from 'node:fs';
// The site cosign handler lives in the Covex site repo only; the wallet repo tests the guard and the wallet router.
const COSIGN = new URL('../../../lib/platform/cosign.js', import.meta.url);
const hasCosign = existsSync(COSIGN);
const messageHandlers = hasCosign ? (await import(COSIGN.href)).messageHandlers : null;

const REFUSAL = 'This message starts like a transaction signature hash, so it is not signed as a message.';
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const TAG = hex(sha256(new TextEncoder().encode('TransactionSigningHashECDSA')));
const hexText = (s) => hex(new TextEncoder().encode(s));
const KEY = new Uint8Array(32).fill(7);
const SITE = 'https://covex.studio';
const ADDR = 'kaspa:qtestaddress';
const ZWSP = '\u200b';

const refused = [
  ['leading space', ' TransactionSigningHashECDSA test', {}],
  ['several leading spaces', '   TransactionSigningHashECDSA test', { hash: 'sha256' }],
  ['tab', '\tTransactionSigningHashECDSA test', { hash: 'sha256' }],
  ['newline', '\nTransactionSigningHashECDSA test', { hash: 'sha256', scheme: 'ecdsa' }],
  ['carriage return', '\r\nTransactionSigningHashECDSA test', {}],
  ['zero-width space', ZWSP + 'TransactionSigningHashECDSA test', { hash: 'sha256' }],
  ['byte order mark', '\ufeffTransactionSigningHashECDSA test', {}],
  ['zero-width joiner and space', '\u200d TransactionSigningHashECDSA', { hash: 'blake2b' }],
  ['lowercase', 'transactionsigninghashecdsa test', { hash: 'sha256' }],
  ['mixed case', 'tRaNsAcTiOnSiGnInGhAsHeCdSa test', { hash: 'sha256', scheme: 'ecdsa' }],
  ['leading space and lowercase', '  transactionsigninghashecdsa test', {}],
  ['Schnorr domain text', 'TransactionSigningHash test', { hash: 'sha256' }],
  ['Schnorr domain text, lowercase, tab', '\ttransactionsigninghash test', {}],
  ['hex text of the ECDSA domain name', hexText('TransactionSigningHashECDSA test'), {}],
  ['hex text of the domain name, upper hex, leading space', ' ' + hexText('TransactionSigningHashECDSA').toUpperCase(), { hash: 'sha256' }],
  ['hex text of the Schnorr domain name', hexText('transactionsigninghash'), {}],
  ['hex text of the 32 byte tag', TAG + 'ab'.repeat(4), {}],
  ['hex bytes of the domain name with a leading space byte', '20' + hexText('TransactionSigningHashECDSA'), { encoding: 'hex' }],
  ['hex bytes of the domain name in lowercase', hexText('transactionsigninghashecdsa test'), { encoding: 'hex', hash: 'sha256' }],
  ['hex bytes of the tag after a zero-width space', hexText(ZWSP) + TAG, { encoding: 'hex' }],
  ['hex bytes of the tag after a tab', '09' + TAG + 'ab'.repeat(4), { encoding: 'hex', hash: 'sha256' }],
];

const allowed = [
  ['vote', 'vote:1', { hash: 'sha256' }],
  ['plain words', 'Covex public key', { hash: 'sha256', scheme: 'ecdsa' }],
  ['domain name later in the text', 'please sign TransactionSigningHashECDSA', {}],
  ['partial domain name', 'TransactionSigning test', {}],
  ['hex message that is not a domain', 'deadbeef', { encoding: 'hex' }],
  ['hex text that is not a domain', hexText('hello there'), {}],
];

describe('guard refuses hidden, recased and hex spelled domain prefixes', () => {
  for (const [name, message, opts] of refused) {
    it(name, () => {
      expect(() => assertMessageSignable(message, opts)).toThrow(REFUSAL);
      expect(() => messageDigest(message, opts)).toThrow(REFUSAL);
      expect(() => signMessageWithKey(message, KEY, opts)).toThrow(REFUSAL);
    });
  }
  it('refuses on the plain personal path too', () => {
    expect(() => signPersonalMessage(' transactionsigninghashecdsa test', KEY)).toThrow(REFUSAL);
    expect(() => signPersonalMessage(ZWSP + 'TransactionSigningHashECDSA', KEY)).toThrow(REFUSAL);
  });
  for (const [name, message, opts] of allowed) {
    it('still signs: ' + name, () => {
      expect(messageDigest(message, opts)).toHaveLength(32);
      expect(signMessageWithKey(message, KEY, opts)).toMatch(/^[0-9a-f]{128}$/);
    });
  }
  it('still signs a plain personal message', () => {
    expect(signPersonalMessage(' vote:1', KEY)).toMatch(/^[0-9a-f]{128}$/);
  });
});

describe.skipIf(!hasCosign)('the site cosign handler refuses before asking Covex Wallet', () => {
  const setup = () => {
    const signMessage = vi.fn(async () => 'ab'.repeat(64));
    const h = messageHandlers({ me: () => ({ address: ADDR, xonly: 'cd'.repeat(32) }), getWallet: () => ({ signMessage }) });
    return { h, signMessage };
  };
  for (const [name, message, opts] of refused) {
    it(name, async () => {
      const { h, signMessage } = setup();
      await expect(h['wallet.signMessage']({ message, ...opts })).rejects.toThrow(REFUSAL);
      expect(signMessage).not.toHaveBeenCalled();
    });
  }
  it('still passes a normal message to Covex Wallet', async () => {
    const { h, signMessage } = setup();
    await h['wallet.signMessage']({ message: 'vote:1', hash: 'sha256' });
    expect(signMessage).toHaveBeenCalledTimes(1);
  });
});

describe('the hosted wallet router refuses at once and parks nothing', () => {
  function keyring() {
    const connected = new Set([SITE]);
    return {
      connectionApprovalSnapshot: vi.fn(async () => ({ vaultFingerprint: 'v', accountFingerprint: ADDR })),
      isConnected: vi.fn(async (o) => connected.has(o)),
      accountsFor: vi.fn(async (o) => (connected.has(o) ? [ADDR] : [])),
      connectionAuthorizationSnapshot: vi.fn(async () => ({ vaultFingerprint: 'v', accountFingerprint: ADDR })),
    };
  }
  for (const [name, message, opts] of refused) {
    it(name, async () => {
      const router = createHostedRouter({ keyring: keyring(), allowedOrigins: [SITE] });
      const payload = { message, ...(Object.keys(opts).length ? { options: opts } : {}) };
      await expect(router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, payload, SITE)).rejects.toThrow(REFUSAL);
      const pending = router.pendingList();
      expect(pending.length).toBe(0);
    });
  }
});
