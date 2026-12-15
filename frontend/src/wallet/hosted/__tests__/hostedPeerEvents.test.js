import { describe, expect, it, vi } from 'vitest';
import {
  assertTopLevelWalletApproval,
  dismissHostedSendOperation,
  emitAccountChangesForPeers,
  hostedRequestContextError,
} from '../../../../../wallet/web/connect.js';
import { HOSTED_KINDS } from '../protocol.js';
import { PROVIDER_EVENTS } from '../../ext/messages.js';

describe('hosted account events are isolated per peer origin', () => {
  it('never sends an approved origin account to an unapproved allowed origin', async () => {
    const approvedOrigin = 'https://covex.studio';
    const unapprovedOrigin = 'https://www.covex.studio';
    const address = 'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
    const approvedWindow = { postMessage: vi.fn() };
    const unapprovedWindow = { postMessage: vi.fn() };
    const peers = new Set([
      { win: approvedWindow, origin: approvedOrigin, lastAccounts: null },
      { win: unapprovedWindow, origin: unapprovedOrigin, lastAccounts: null },
    ]);
    const keyring = {
      accountsFor: vi.fn(async (origin) => (origin === approvedOrigin ? [address] : [])),
    };

    await emitAccountChangesForPeers({ peers, keyring, isGone: () => false });

    expect(approvedWindow.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      kind: HOSTED_KINDS.EVENT,
      event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
      payload: [address],
    }), approvedOrigin);
    expect(unapprovedWindow.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      kind: HOSTED_KINDS.EVENT,
      event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
      payload: [],
    }), unapprovedOrigin);
    expect(unapprovedWindow.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ payload: [address] }),
      expect.anything(),
    );

    approvedWindow.postMessage.mockClear();
    unapprovedWindow.postMessage.mockClear();
    await emitAccountChangesForPeers({ peers, keyring, isGone: () => false });
    expect(approvedWindow.postMessage).not.toHaveBeenCalled();
    expect(unapprovedWindow.postMessage).not.toHaveBeenCalled();
  });
});

describe('hosted wallet top-level approval boundary', () => {
  it('refuses a direct embedded context even when hostedProvider is bypassed', () => {
    const topLevel = {};
    topLevel.top = topLevel;
    const embedded = { top: topLevel };
    const unreadable = {};
    Object.defineProperty(unreadable, 'top', { get: () => { throw new Error('cross-origin'); } });

    expect(hostedRequestContextError(topLevel)).toBeNull();
    expect(hostedRequestContextError(embedded)?.message).toMatch(/top-level window or tab/i);
    expect(hostedRequestContextError(unreadable)?.message).toMatch(/embedded frame/i);
    expect(() => assertTopLevelWalletApproval(embedded)).toThrow(/cannot approve requests/i);
    expect(assertTopLevelWalletApproval(topLevel)).toBe(true);
  });

  it('keeps UNKNOWN and accepted transaction blockers when the wallet is framed', async () => {
    const dismiss = vi.fn();
    const embedded = { self: {}, top: {} };

    await expect(dismissHostedSendOperation({ dismiss }, 'operation-1', embedded))
      .rejects.toThrow(/cannot approve requests/i);
    expect(dismiss).not.toHaveBeenCalled();
  });
});
