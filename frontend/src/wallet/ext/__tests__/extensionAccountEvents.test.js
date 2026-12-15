import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_MESSAGES, PROVIDER_EVENTS } from '../messages.js';

const ADDRESS = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('extension account-change relay', () => {
  it('ignores broadcast account payloads and re-queries the worker for each tab origin', async () => {
    const posted = [];
    const windowListeners = new Map();
    let runtimeListener;
    let accounts = [];
    const sendMessage = vi.fn(async (request) => ({
      covex: 1,
      id: request.id,
      ok: true,
      result: accounts,
    }));

    vi.stubGlobal('window', {
      addEventListener: (type, listener) => windowListeners.set(type, listener),
      postMessage: (message) => posted.push(message),
    });
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage,
        onMessage: { addListener: (listener) => { runtimeListener = listener; } },
      },
    });

    await import('../../../../../wallet/extension/src/content.js');
    expect(typeof runtimeListener).toBe('function');
    expect(windowListeners.has('message')).toBe(true);

    runtimeListener({
      covexAccountsRefresh: true,
      covexEvent: { event: PROVIDER_EVENTS.ACCOUNTS_CHANGED, payload: [ADDRESS] },
    });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ type: PAGE_MESSAGES.GET_ACCOUNTS });
    expect(posted[0]).toMatchObject({
      event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
      payload: [],
    });

    accounts = [ADDRESS];
    runtimeListener({ covexAccountsRefresh: true });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toMatchObject({
      event: PROVIDER_EVENTS.ACCOUNTS_CHANGED,
      payload: [ADDRESS],
    });
  });
});
