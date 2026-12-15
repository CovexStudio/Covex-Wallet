import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// THE DEAD TIME BETWEEN "Approve" AND ANYTHING HAPPENING.
//
// wallet/web/connect.js renderSend is the wallet half of a site-driven payment. The coins to
// spend come from a public REST index, and that read used to start on the CLICK: the payer
// pressed Approve and then watched a disabled button while a network round trip they could
// not see went out and came back. It is the one moment in the whole flow where somebody is
// definitely staring at the screen, and it was spent on a request that could have been in
// flight the entire time the request card was being read.
//
// So the read starts when the card RENDERS. This file pins the properties that make that safe,
// because a prefetch done carelessly is worse than none:
//
//   * it must not become an unhandled rejection when the index is down (the failure is parked
//     as a VALUE, and the click re-fetches);
//   * it must not be trusted forever - a card left open while the wallet spends elsewhere would
//     sign against a UTXO set that has moved, so a stale prefetch is discarded and re-read;
//   * it must not fan out. renderPending re-runs on every wallet state change, so a naive
//     prefetch would fire a fresh request per re-render; entries are keyed by request id and
//     dropped only when the request leaves the queue.
//
// connect.js is a DOM module with no exports to drive here (it is wired by the wallet page),
// so this is a source pin - the same instrument WalletContext.connectContract.fix.test.js uses
// on the send/connect closures for the same reason.

const connectSrc = readFileSync(
  fileURLToPath(new URL('../../../../../wallet/web/connect.js', import.meta.url)),
  'utf8'
);

/** The body of renderSend, up to the next top-level function in the file. */
function renderSendSource() {
  const start = connectSrc.indexOf('function renderSend(');
  if (start < 0) throw new Error('renderSend not found in wallet/web/connect.js');
  const end = connectSrc.indexOf('\n  /** A message signature.', start);
  if (end < 0) throw new Error('renderSend end marker not found');
  return connectSrc.slice(start, end);
}

describe('the send approval card reads its UTXOs while the user is reading the request', () => {
  const body = renderSendSource();

  it('starts the read at render, not inside the approve click', () => {
    const prefetch = body.indexOf("fetchAddressUtxos(state.address, 'mainnet')");
    const click = body.indexOf('approve.onclick');
    expect(prefetch).toBeGreaterThan(-1);
    expect(click).toBeGreaterThan(-1);
    expect(prefetch).toBeLessThan(click);
  });

  it('parks a failed read as a value instead of leaving a rejected promise unhandled', () => {
    // Both arms of .then are supplied, so the promise is settled either way and never bare.
    expect(body).toMatch(/\.then\(\s*\(utxos\) => \(\{ utxos \}\),\s*\(error\) => \(\{ error \}\),\s*\)/);
  });

  it('re-fetches rather than signing against a prefetch that failed or went stale', () => {
    // The RULE itself is executed by utxoPrefetch.test.js; what is pinned here is that this
    // file defers to it in both places rather than re-deciding freshness inline.
    expect(body).toMatch(/if \(!utxoPrefetchUsable\(slot, state\.address, Date\.now\(\)\)\)/);
    expect(body).toMatch(/if \(utxoPrefetchUsable\(slot, state\.address, Date\.now\(\)\)\)/);
    expect(connectSrc).toContain("import { utxoPrefetchUsable } from '../../frontend/src/wallet/hosted/utxoPrefetch.js';");
    // The fallback path is a real second read, not a throw and not an empty set.
    expect(body).toMatch(/return fetchAddressUtxos\(state\.address, 'mainnet'\);/);
    // ...and the click consumes the freshness-checked accessor, never the raw promise.
    expect(body).toMatch(/const utxos = await freshUtxos\(\);/);
  });

  it('retires the slot the moment its coins are handed to a signing attempt', () => {
    // A rejected broadcast re-enables Approve. Without this the retry replays the identical
    // stale set and fails identically. It must stamp the slot OBJECT, because freshUtxos
    // closes over that object - deleting the Map entry alone cannot invalidate the closure.
    expect(body).toMatch(/const utxos = await freshUtxos\(\);[\s\S]{0,600}?slot\.at = 0;/);
    const consumed = body.indexOf('slot.at = 0;');
    const signed = body.indexOf('keyring.confirmSend');
    expect(consumed).toBeGreaterThan(-1);
    expect(signed).toBeGreaterThan(-1);
    expect(consumed).toBeLessThan(signed);
  });

  it('reuses the in-flight read across re-renders instead of firing one per render', () => {
    expect(body).toContain('utxoPrefetch.get(item.id)');
    expect(body).toContain('utxoPrefetch.set(item.id, slot)');
  });

  it('drops entries for requests that have left the pending queue', () => {
    expect(connectSrc).toMatch(/for \(const id of \[\.\.\.utxoPrefetch\.keys\(\)\]\) if \(!live\.has\(id\)\) utxoPrefetch\.delete\(id\);/);
    // ...and for the one it just consumed, so a settled request never holds a stale set.
    expect(body).toContain('utxoPrefetch.delete(item.id)');
  });

  it('delegates selected-input fee planning to the keyring (no all-UTXO estimate)', () => {
    expect(body).toContain('keyring.buildSend(params).preview');
    expect(body).not.toContain('sendFeeSompi(utxos.length || 1)');
    expect(body).not.toMatch(/feeSompi:\s/);
  });
});

describe('the wallet window raises itself when a click asks it to', () => {
  // openNow's BEHAVIOUR is graded in hostedProvider.test.js against the fake-window harness:
  // that it returns false when the browser refuses, that it focuses a window it already has,
  // and that it adopts rather than navigates a wallet left open by a previous page context.
  // What is pinned here is only that the adopt-before-open ORDER survives an edit, because
  // inverting it is silent - it costs a payer their unlocked session, not a test.
  const providerSrc = readFileSync(
    fileURLToPath(new URL('../hostedProvider.js', import.meta.url)),
    'utf8'
  );

  it('tries adoption before it ever opens at the wallet URL', () => {
    const start = providerSrc.indexOf('openNow: (opts) => {');
    expect(start).toBeGreaterThan(-1);
    const body = providerSrc.slice(start, providerSrc.indexOf('},', start));
    const adopt = body.indexOf('adoptWindow(true)');
    const ensure = body.indexOf('ensureWindow(purpose)');
    expect(adopt).toBeGreaterThan(-1);
    expect(ensure).toBeGreaterThan(-1);
    expect(adopt).toBeLessThan(ensure);
    expect(body).toContain('sessionAddress');
    expect(body).toContain('return opened;');
  });
});
