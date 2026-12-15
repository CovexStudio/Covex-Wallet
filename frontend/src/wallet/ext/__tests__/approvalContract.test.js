import { describe, expect, it } from 'vitest';
import {
  APPROVAL_DECISION_TIMEOUT_MS,
  APPROVAL_RELAY_GRACE_MS,
  APPROVAL_REQUEST_TIMEOUT_MS,
  APPROVAL_SITE_GRACE_MS,
  APPROVAL_SITE_TIMEOUT_MS,
  SEND_OPERATION_RETENTION_MS,
  approvalExpiresAt,
  approvalMetadata,
  approvalRemainingMs,
  approvalStoreEnvelope,
  createApprovalId,
  readApprovalStoreEnvelope,
  readSendOperations,
} from '../approvalContract.js';

describe('the shared extension approval deadline', () => {
  it('derives every outer timeout from the worker decision window', () => {
    expect(APPROVAL_REQUEST_TIMEOUT_MS).toBe(APPROVAL_DECISION_TIMEOUT_MS + APPROVAL_RELAY_GRACE_MS);
    expect(APPROVAL_SITE_TIMEOUT_MS).toBe(APPROVAL_REQUEST_TIMEOUT_MS + APPROVAL_SITE_GRACE_MS);
    const createdAt = 10_000;
    expect(approvalExpiresAt(createdAt)).toBe(createdAt + APPROVAL_DECISION_TIMEOUT_MS);
    expect(approvalRemainingMs(approvalExpiresAt(createdAt), createdAt + 500)).toBe(APPROVAL_DECISION_TIMEOUT_MS - 500);
    expect(approvalRemainingMs(approvalExpiresAt(createdAt), approvalExpiresAt(createdAt) + 1)).toBe(0);
  });

  it('persists routing metadata without a transaction, message, or resolver', () => {
    const metadata = approvalMetadata({
      id: 'approval-1', requestId: 'page-1', kind: 'signPskt', origin: 'https://covex.studio',
      createdAt: 100, expiresAt: approvalExpiresAt(100), payload: { txJsonString: 'secret-shape' },
      resolve() {}, reject() {},
    });
    const stored = approvalStoreEnvelope([metadata]);
    expect(readApprovalStoreEnvelope(stored)).toEqual([metadata]);
    expect(JSON.stringify(stored)).not.toContain('secret-shape');
    expect(JSON.stringify(stored)).not.toContain('payload');
  });

  it('persists a signed send recovery record without any private key', () => {
    const operation = {
      id: 'send-1', approvalId: 'approval-1', requestId: 'page-1',
      origin: 'https://covex.studio', intent: { toAddress: 'kaspa:qexample', sompi: '42' },
      txid: 'ab'.repeat(32), state: 'broadcasting',
      restTransaction: { transaction: { inputs: [], outputs: [] } },
      createdAt: 100, updatedAt: 101, expiresAt: 100 + SEND_OPERATION_RETENTION_MS,
    };
    const stored = approvalStoreEnvelope([], [operation]);
    expect(readSendOperations(stored)).toEqual([operation]);
    expect(JSON.stringify(stored)).not.toMatch(/privateKey|mnemonic|seed/i);
  });

  it('creates high-entropy ids instead of restart-prone counters', () => {
    let fill = 0;
    const cryptoSource = {
      getRandomValues(bytes) {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = fill++;
        return bytes;
      },
    };
    expect(createApprovalId(cryptoSource)).toBe('approval-000102030405060708090a0b0c0d0e0f');
  });
});
