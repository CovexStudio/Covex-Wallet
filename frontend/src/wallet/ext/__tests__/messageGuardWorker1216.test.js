// messageGuardWorker1216.test.js - the extension router refuses a guarded message at once.
import { describe, it, expect, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { createWorkerRouter, APPROVAL_KINDS } from '../workerRouter.js';
import { createSessionKeyring } from '../sessionKeyring.js';
import { PAGE_MESSAGES, POPUP_MESSAGES, makeRequest } from '../messages.js';
import { entropyMnemonic } from '../../core/derivation.js';

const REFUSAL = 'This message starts like a transaction signature hash, so it is not signed as a message.';
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const TAG = hex(sha256(new TextEncoder().encode('TransactionSigningHashECDSA')));
const PAGE = { id: 'ext-runtime-id', tab: { id: 7 }, origin: 'https://dapp.example' };
const POPUP = { id: 'ext-runtime-id', origin: 'chrome-extension://ext-runtime-id' };

async function fixture() {
  const values = new Map();
  const storage = { get: async (k) => values.get(k), set: async (k, v) => void values.set(k, v), remove: async (k) => void values.delete(k) };
  const keyring = createSessionKeyring(storage, { kdfParams: { t: 1, m: 64, p: 1 } });
  await keyring.importMnemonic(entropyMnemonic(new Uint8Array(16)), 'a passphrase long enough');
  const openApprovalUi = vi.fn();
  const router = createWorkerRouter({ keyring, runtimeId: 'ext-runtime-id', openApprovalUi, fetchBalanceSompi: async () => 0n, broadcastSignedTransaction: async () => '00'.repeat(32) });
  await keyring.approveConnection('https://dapp.example');
  return { router, openApprovalUi };
}

describe('extension router: transaction tag guard', () => {
  for (const [name, payload] of [
    ['text', { message: 'TransactionSigningHashECDSA test', options: { hash: 'sha256' } }],
    ['hex tag', { message: TAG + 'ab'.repeat(32), options: { hash: 'sha256', encoding: 'hex' } }],
  ]) {
    it(`${name}: answers the refusal and parks nothing`, async () => {
      const { router } = await fixture();
      const res = await router.route(makeRequest(PAGE_MESSAGES.SIGN_MESSAGE, payload, 7), PAGE);
      expect(res.ok).toBe(false);
      expect(res.error).toBe(REFUSAL);
      const state = await router.route(makeRequest(POPUP_MESSAGES.GET_STATE, {}, 8), POPUP);
      expect((state.result.pending || []).filter((x) => x.kind === APPROVAL_KINDS.SIGN_MESSAGE)).toHaveLength(0);
    });
  }
});
