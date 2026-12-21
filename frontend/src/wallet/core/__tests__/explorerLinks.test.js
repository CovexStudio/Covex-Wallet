import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setExplorerLink } from '../explorer.js';
import { encodeKaspaAddress } from '../../../lib/multiparty/kaspaAddress.js';

const txid = 'ef'.repeat(32);
const address = encodeKaspaAddress(new Uint8Array(32).fill(42));

it('replaces an old wallet destination and clears it when the account or network is invalid', () => {
  const anchor = { removeAttribute(name) { delete this[name]; } };
  setExplorerLink(anchor, 'address', address, 'mainnet');
  expect(anchor).toMatchObject({
    href: 'https://kaspa.stream/addresses/' + address,
    target: '_blank', rel: 'noopener noreferrer', hidden: false,
  });
  for (const [kind, value, net] of [
    ['address', encodeURIComponent(address), 'mainnet'],
    ['transaction', txid, 'testnet-12'],
    ['transaction', txid, undefined],
    ['transaction', 'https://example.invalid/' + txid, 'mainnet'],
    ['covenant', txid, 'mainnet'],
  ]) {
    setExplorerLink(anchor, 'transaction', txid, 'mainnet');
    expect(anchor.href).toBe('https://kaspa.stream/transactions/' + txid);
    setExplorerLink(anchor, kind, value, net);
    expect(anchor.hidden).toBe(true);
    expect(anchor.href).toBeUndefined();
  }
});

it('keeps new wallet code on the shared, validated explorer paths', () => {
  const root = fileURLToPath(new URL('../../../../../', import.meta.url));
  const obsolete = ['explorer', 'kaspa', 'org'].join('.');
  function check(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory() && !/^(?:dist.*|node_modules|__tests__)$/.test(entry.name)) check(file);
      if (!entry.isFile() || !/\.(?:[mc]?jsx?|tsx?|html)$/.test(entry.name)) continue;
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toContain(obsolete);
      expect(source, file).not.toMatch(/https?:\/\/(?:www\.)?kaspa\.stream\//i);
    }
  }
  for (const path of ['frontend/src/wallet', 'wallet/web', 'wallet/extension']) check(join(root, path));
});
