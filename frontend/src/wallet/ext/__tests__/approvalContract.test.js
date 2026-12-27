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

  it('persists a public receipt without spend authority or error text', () => {
    const operation = {
      id: 'send-1', approvalId: 'approval-1', requestId: 'page-1',
      origin: 'https://covex.studio', intent: { toAddress: 'kaspa:qexample', sompi: '42' },
      txid: 'ab'.repeat(32), state: 'broadcasting', inputKey: 'cd'.repeat(32) + ':2', error: 'sensitive detail',
      restTransaction: { transaction: { inputs: [], outputs: [] } },
      createdAt: 100, updatedAt: 101, expiresAt: 100 + SEND_OPERATION_RETENTION_MS,
    };
    const stored = approvalStoreEnvelope([], [operation]);
    expect(readSendOperations(stored)).toEqual([expect.objectContaining({
      format: 3, txid: operation.txid, inputKey: operation.inputKey, state: 'broadcasting', intent: operation.intent,
    })]);
    expect(JSON.stringify(stored)).not.toMatch(/restTransaction|signatureScript|sensitive detail|privateKey|mnemonic|seed/i);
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


// Audit W-06 (2026-12-16): connect has its own window in the extension, as in the hosted wallet.
import {
  APPROVAL_CONNECT_DECISION_TIMEOUT_MS,
  APPROVAL_CONNECT_REQUEST_TIMEOUT_MS,
  APPROVAL_CONNECT_SITE_TIMEOUT_MS,
  approvalDecisionTimeoutMs,
} from '../approvalContract.js';

describe('connect decision window', () => {
  it('is 10 minutes for connect only, with the same relay and site grace as signing', () => {
    expect(APPROVAL_CONNECT_DECISION_TIMEOUT_MS).toBe(600_000);
    expect(approvalDecisionTimeoutMs('connect')).toBe(600_000);
    for (const kind of ['signPskt', 'send', 'signMessage', undefined]) {
      expect(approvalDecisionTimeoutMs(kind)).toBe(APPROVAL_DECISION_TIMEOUT_MS);
    }
    expect(APPROVAL_CONNECT_REQUEST_TIMEOUT_MS).toBe(APPROVAL_CONNECT_DECISION_TIMEOUT_MS + APPROVAL_RELAY_GRACE_MS);
    expect(APPROVAL_CONNECT_SITE_TIMEOUT_MS).toBe(APPROVAL_CONNECT_REQUEST_TIMEOUT_MS + APPROVAL_SITE_GRACE_MS);
    expect(approvalExpiresAt(100, 'connect')).toBe(100 + 600_000);
    expect(approvalExpiresAt(100, 'signPskt')).toBe(100 + APPROVAL_DECISION_TIMEOUT_MS);
    expect(approvalExpiresAt(100)).toBe(100 + APPROVAL_DECISION_TIMEOUT_MS);
  });
});
