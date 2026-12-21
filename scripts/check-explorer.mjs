import assert from 'node:assert/strict';
import { explorerAddressUrl, explorerBlockUrl, explorerTxUrl, setExplorerLink } from '../frontend/src/wallet/core/explorer.js';
import { encodeKaspaAddress } from '../frontend/src/lib/multiparty/kaspaAddress.js';

const tx = 'a4'.repeat(32);
const address = encodeKaspaAddress(new Uint8Array(32).fill(42));
const origin = 'https://kaspa.stream';
assert.equal(explorerAddressUrl(address, 'mainnet'), origin + '/addresses/' + address);
assert.equal(explorerTxUrl(tx + ':1', 'mainnet'), origin + '/transactions/' + tx);
assert.equal(explorerBlockUrl(tx, 'mainnet'), origin + '/blocks/' + tx);
for (const value of [tx + 'X', tx + ':-1', tx + ':4294967296', tx + '?', tx + '/..', encodeURIComponent(address)]) {
  assert.equal(explorerTxUrl(value, 'mainnet'), undefined);
  assert.equal(explorerAddressUrl(value, 'mainnet'), undefined);
}
for (const network of [undefined, '', 'testnet-12', 'mainnet.example', 'devnet']) {
  assert.equal(explorerAddressUrl(address, network), undefined);
  assert.equal(explorerTxUrl(tx, network), undefined);
  assert.equal(explorerBlockUrl(tx, network), undefined);
  const a = {removeAttribute(key) { delete this[key]; }};
  setExplorerLink(a, 'address', address, 'mainnet');
  assert.equal(a.rel, 'noopener noreferrer');
  assert.equal(a.target, '_blank');
  setExplorerLink(a, 'address', address, network);
  assert.equal(a.hidden, true);
  assert.equal(a.href, undefined);
}
console.log('Verified local address, transaction and block navigation and network changes.');
