// providerShape.test.js - window.covex speaks the contract the site already speaks.
//
// The site's walletProviderCore.js is the consumer: requestProviderAccounts prefers
// requestAccounts then getAccounts; looksLikeKaspaProvider probes signPskt/sendKaspa/
// network; events are 'accountsChanged'/'networkChanged' with .on/.removeListener.
// This suite runs the SITE'S OWN functions against OUR provider - the phase 2 oracle's
// "existing provider-contract tests pass against OUR provider", made literal.

import { describe, it, expect, vi } from 'vitest';
import { createCovexProvider } from '../providerShape.js';
import { PAGE_MESSAGES } from '../messages.js';
import { requestProviderAccounts, attemptProviderConnect } from '../../../lib/walletProviderCore.js';

const ADDR = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';

function fixture(overrides = {}) {
  const calls = [];
  const transport = vi.fn(async (type, payload) => {
    calls.push({ type, payload });
    if (type === PAGE_MESSAGES.REQUEST_ACCOUNTS) return [ADDR];
    if (type === PAGE_MESSAGES.GET_ACCOUNTS) return overrides.accounts ?? [ADDR];
    if (type === PAGE_MESSAGES.GET_NETWORK) return 'mainnet';
    if (type === PAGE_MESSAGES.DISCONNECT) return { revoked: true };
    if (type === PAGE_MESSAGES.GET_BALANCE) return { confirmed: '123', total: '123' };
    if (type === PAGE_MESSAGES.SIGN_PSKT) return 'deadbeef';
    if (type === PAGE_MESSAGES.SEND_KASPA) return 'ab'.repeat(32);
    throw new Error(`unexpected transport type ${type}`);
  });
  return { provider: createCovexProvider(transport), transport, calls };
}

describe('the site itself can drive our provider', () => {
  it('requestProviderAccounts (the SITE function) resolves our first address', async () => {
    // The site contract returns accounts[0] as a STRING (accounts[0].address || accounts[0]).
    const { provider } = fixture();
    const address = await requestProviderAccounts(provider);
    expect(address).toBe(ADDR);
  });

  it('attemptProviderConnect (the SITE function) connects and reports the address', async () => {
    const { provider } = fixture();
    const result = await attemptProviderConnect(provider, 'Covex', { timeoutMs: 500 });
    expect(result.address).toBe(ADDR);
  });

  it('roster detection facts hold: signPskt present, sendKaspa present, network string', () => {
    const { provider } = fixture();
    expect(typeof provider.signPskt).toBe('function');
    expect(typeof provider.sendKaspa).toBe('function');
    expect(provider.network).toBe('mainnet');
    expect(provider.isCovex).toBe(true);
  });
});

describe('the wire format', () => {
  it('signPskt forwards the exact KasWare shape and refuses a malformed call IN THE PAGE', async () => {
    const { provider, calls } = fixture();
    await provider.signPskt({ txJsonString: '{"version":0}', options: { signInputs: [{ index: 0, sighashType: 1 }] } });
    expect(calls.at(-1)).toEqual({
      type: PAGE_MESSAGES.SIGN_PSKT,
      payload: { txJsonString: '{"version":0}', options: { signInputs: [{ index: 0, sighashType: 1 }] } },
    });
    // The Kastle failure shape this refusal exists for: a generic death inside the
    // signer. Ours names the defect at the call site instead.
    await expect(provider.signPskt()).rejects.toThrow(/txJsonString/);
    await expect(provider.signPskt({ options: {} })).rejects.toThrow(/txJsonString/);
  });

  it('sendKaspa coerces its arguments to strings for the relay', async () => {
    const { provider, calls } = fixture();
    await provider.sendKaspa(ADDR, 12345n);
    expect(calls.at(-1).payload).toEqual({ toAddress: ADDR, sompi: '12345' });
  });

  it('disconnect asks the trusted transport to revoke the browser-reported caller origin', async () => {
    const { provider, calls } = fixture();
    await expect(provider.disconnect('https://forged.example')).resolves.toEqual({ revoked: true });
    expect(calls.at(-1)).toEqual({ type: PAGE_MESSAGES.DISCONNECT, payload: {} });
  });
});

describe('events', () => {
  it('on/removeListener with both contract events; unknown events are inert, not fatal', () => {
    const { provider } = fixture();
    const seen = [];
    const h = (v) => seen.push(v);
    provider.on('accountsChanged', h);
    provider.on('networkChanged', h);
    provider.on('kas:account_changed', h); // KIP-style probe: accepted-and-ignored
    provider._emit('accountsChanged', [ADDR]);
    provider._emit('networkChanged', 'mainnet');
    expect(seen).toEqual([[ADDR], 'mainnet']);
    provider.removeListener('accountsChanged', h);
    provider._emit('accountsChanged', []);
    expect(seen).toHaveLength(2);
  });

  it('a throwing page handler does not break the other listeners', () => {
    const { provider } = fixture();
    const seen = [];
    provider.on('accountsChanged', () => { throw new Error('page bug'); });
    provider.on('accountsChanged', (v) => seen.push(v));
    provider._emit('accountsChanged', [ADDR]);
    expect(seen).toEqual([[ADDR]]);
  });
});
