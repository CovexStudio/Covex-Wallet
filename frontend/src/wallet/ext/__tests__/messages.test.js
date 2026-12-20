import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  PAGE_MESSAGES,
  errorFromResponse,
  interruptedRequestError,
  makeError,
} from '../messages.js';

const TXID = 'ab'.repeat(32);

describe('extension error envelopes', () => {
  it('round trips only safe UNKNOWN recovery metadata', () => {
    const source = Object.assign(new Error('node response lost'), {
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
      txid: TXID.toUpperCase(),
      cause: new Error('private internal detail'),
      stack: 'secret stack',
    });
    const envelope = makeError('request-1', source);
    expect(envelope).toEqual({
      covex: 1,
      id: 'request-1',
      ok: false,
      error: 'node response lost',
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
      txid: TXID,
    });
    expect(errorFromResponse(envelope)).toMatchObject({
      message: 'node response lost',
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
      txid: TXID,
    });
  });

  it('drops an invalid transaction id and arbitrary relay fields', () => {
    const error = errorFromResponse({
      error: 'failed',
      outcomeUnknown: false,
      txid: 'not-a-txid',
      stack: 'untrusted',
    });
    expect(error).toEqual(new Error('failed'));
    expect(error).not.toHaveProperty('txid');
    expect(error).not.toHaveProperty('stack', 'untrusted');
  });

  it('round trips only a literal accepted receipt with its validated transaction id', () => {
    const source = Object.assign(new Error('saved receipt requires review'), {
      acceptedReceipt: true,
      txid: TXID.toUpperCase(),
      internalReceipt: { signedBody: 'private' },
    });
    const envelope = makeError('receipt-1', source);
    expect(envelope).toEqual({
      covex: 1,
      id: 'receipt-1',
      ok: false,
      error: 'saved receipt requires review',
      acceptedReceipt: true,
      txid: TXID,
    });
    expect(errorFromResponse(envelope)).toMatchObject({
      message: 'saved receipt requires review',
      acceptedReceipt: true,
      txid: TXID,
    });
    expect(errorFromResponse({ error: 'forged', acceptedReceipt: false, txid: 'bad' }))
      .toEqual(new Error('forged'));
  });

  it('classifies a lost payment or signature response conservatively', () => {
    expect(interruptedRequestError(PAGE_MESSAGES.SEND_KASPA, 'closed'))
      .toMatchObject({ outcomeUnknown: true });
    expect(interruptedRequestError(PAGE_MESSAGES.SIGN_MESSAGE, 'closed'))
      .toMatchObject({ outcomeUnknown: true, signatureOutcomeUnknown: true });
    expect(interruptedRequestError(PAGE_MESSAGES.GET_ACCOUNTS, 'closed'))
      .toEqual(new Error('closed'));
  });

  it('uses the conservative classifier for both timeout and pagehide in the injected provider', () => {
    const source = readFileSync(
      new URL('../../../../../wallet/extension/src/inject.js', import.meta.url),
      'utf8',
    );
    expect(source).toContain('slot.reject(errorFromResponse(res))');
    expect(source).toContain('slot.reject(interruptedRequestError(slot.type, message))');
    expect(source).toContain('setTimeout(() => interrupt(id, timeoutMessage)');
    expect(source).toContain('for (const id of inflight.keys()) interrupt(id, APPROVAL_CANCELLED_ERROR)');
  });

  it('uses the same safe UNKNOWN envelope when the extension runtime rejects', () => {
    const source = readFileSync(
      new URL('../../../../../wallet/extension/src/content.js', import.meta.url),
      'utf8',
    );
    expect(source).toContain('response = makeError(');
    expect(source).toContain('interruptedRequestError(msg?.type');
  });

  it('refreshes sibling extension tabs after a durable disconnect acknowledgement', () => {
    const source = readFileSync(
      new URL('../../../../../wallet/extension/src/background.js', import.meta.url),
      'utf8',
    );
    expect(source).toContain('msg?.type === PAGE_MESSAGES.DISCONNECT');
    expect(source).toContain('res.result?.revoked === true');
    expect(source).toContain('await broadcastAccountsRefresh()');
  });

  it('refreshes sibling tabs immediately after explicit lock and unlock without risking the acknowledgement', () => {
    const source = readFileSync(
      new URL('../../../../../wallet/extension/src/background.js', import.meta.url),
      'utf8',
    );
    const handler = source.slice(
      source.indexOf('chrome.runtime.onMessage.addListener'),
      source.indexOf('/** Ask every content script'),
    );
    expect(source).toContain('PAGE_MESSAGES, POPUP_MESSAGES');
    expect(handler).toContain('msg?.type === POPUP_MESSAGES.LOCK');
    expect(handler).toContain('msg?.type === POPUP_MESSAGES.UNLOCK');
    expect(handler).toContain("chrome.storage.session?.set?.({ 'covex.lastLocked': explicitLockState })");
    expect(handler).toMatch(/try \{ await broadcastAccountsRefresh\(\); \} catch \{ \/\* tabs API unavailable \*\/ \}/);
    expect(handler.lastIndexOf('sendResponse(res)')).toBeGreaterThan(handler.lastIndexOf('await broadcastAccountsRefresh()'));
  });
});
