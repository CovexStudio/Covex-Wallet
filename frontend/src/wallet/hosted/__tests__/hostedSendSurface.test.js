import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const connectSource = readFileSync(
  fileURLToPath(new URL('../../../../../wallet/web/connect.js', import.meta.url)),
  'utf8',
);
const walletHtml = readFileSync(
  fileURLToPath(new URL('../../../../../wallet/web/index.html', import.meta.url)),
  'utf8',
);
const appSource = readFileSync(
  fileURLToPath(new URL('../../../../../wallet/web/app.js', import.meta.url)),
  'utf8',
);

function sendSurface() {
  const start = connectSource.indexOf('function renderSend(');
  const end = connectSource.indexOf('\n  /** A message signature.', start);
  if (start < 0 || end < 0) throw new Error('Hosted send surface was not found.');
  return connectSource.slice(start, end);
}

describe('hosted send approval wiring', () => {
  const source = sendSurface();

  it('keeps Approve disabled until the complete non-signing preview is rendered', () => {
    const disabled = source.indexOf('approve.disabled = true');
    const preview = source.indexOf('appendSendPreview(box, preview)');
    const enabled = source.indexOf('approve.disabled = false', preview);
    expect(disabled).toBeGreaterThan(-1);
    expect(preview).toBeGreaterThan(disabled);
    expect(enabled).toBeGreaterThan(preview);
  });

  it('rebuilds and binds the preview before locked journal dedupe and signing', () => {
    const rebuilt = source.indexOf('const rebuiltPreview = keyring.buildSend(params).preview');
    const binding = source.indexOf('assertSendPreviewUnchanged(preview, rebuiltPreview)', rebuilt);
    const inputIdentity = source.indexOf('hostedInputKey(rebuiltPreview.inputs)', binding);
    const began = source.indexOf('router.beginSendApproval(item.id)', inputIdentity);
    const journal = source.indexOf('sendJournal.submit({', inputIdentity);
    const atomicCheck = source.indexOf('router.runApprovalCurrent(', journal);
    const signing = source.indexOf('() => keyring.confirmSend(params)', journal);
    expect(rebuilt).toBeGreaterThan(-1);
    expect(binding).toBeGreaterThan(rebuilt);
    expect(inputIdentity).toBeGreaterThan(binding);
    expect(began).toBeGreaterThan(inputIdentity);
    expect(journal).toBeGreaterThan(began);
    expect(atomicCheck).toBeGreaterThan(journal);
    expect(signing).toBeGreaterThan(journal);
    expect(atomicCheck).toBeLessThan(signing);
  });

  it('has no direct broadcast escape around the durable journal', () => {
    expect(source).not.toContain('broadcastTransaction(');
    expect(connectSource).not.toContain('broadcastTransaction');
  });

  it('keeps recovery visible outside unlock-gated screens and rejects UNKNOWN promptly', () => {
    const recovery = walletHtml.indexOf('id="transaction-recovery"');
    const firstScreen = walletHtml.indexOf('<section data-when="loading">');
    expect(recovery).toBeGreaterThan(-1);
    expect(recovery).toBeLessThan(firstScreen);
    expect(connectSource).toContain('router.rejectApproval(item.id, error)');
    expect(connectSource).toContain("clear.textContent = operation.state === 'unknown' ? 'I checked - clear'");
  });

  it('requires an explicit choice before returning an accepted saved receipt', () => {
    expect(connectSource).toContain("approve.textContent = 'Use saved receipt'");
    expect(connectSource).toContain("rebuild.textContent = 'Clear receipt and review new payment'");
    expect(connectSource.match(
      /await dismissHostedSendOperation\(sendJournal, operation\.id, window\)/g,
    )).toHaveLength(2);
    expect(connectSource).not.toContain('await sendJournal.dismiss(operation.id)');
  });

  it('routes standalone sends and covenant redeems through the shared journal instance', () => {
    expect(appSource).not.toContain('broadcastTransaction');
    expect(appSource.match(/dapp\.transactionJournal\.submit\(\{/g)).toHaveLength(2);
    expect(appSource).toContain('sign: () => kr.withCurrentWallet(() => {');
    expect(appSource).toContain("operationType: 'covenant'");
    expect(appSource).toContain('sign: () => kr.withCurrentWallet(() => kr.covenantRedeem(input))');
    expect(appSource).toContain('hostedInputKey(preview.inputs)');
    expect(appSource).toContain('hostedInputKey(input.utxos)');
    expect(appSource).toContain('!!e?.outcomeUnknown || !!e?.acceptedReceipt');
  });

  it('checks idle expiry before a stale standalone preview can touch wallet activity', () => {
    const start = appSource.indexOf('function renderSendPreview(params, preview)');
    const end = appSource.indexOf('function renderCovPreview(input, preview)', start);
    const standalone = appSource.slice(start, end);
    const click = standalone.indexOf('confirm.onclick = async () =>');
    const boundary = standalone.indexOf('sign: () => kr.withCurrentWallet(() => {', click);
    const rebuild = standalone.indexOf('const rebuiltPreview = kr.buildSend(params).preview', click);
    const compare = standalone.indexOf('assertSendPreviewUnchanged(preview, rebuiltPreview)', rebuild);
    const sign = standalone.indexOf('return kr.confirmSend(params)', compare);

    expect(click).toBeGreaterThan(-1);
    expect(boundary).toBeGreaterThan(click);
    expect(rebuild).toBeGreaterThan(boundary);
    expect(compare).toBeGreaterThan(rebuild);
    expect(sign).toBeGreaterThan(compare);
    expect(standalone.slice(click, boundary)).not.toContain('kr.buildSend(');
  });

  it('refuses direct iframe protocol bypasses and rechecks standalone money clicks', () => {
    const requestGate = connectSource.indexOf('if (contextError) {');
    const routerCall = connectSource.indexOf('router.handleRequest(msg.type, msg.payload, origin, { review })', requestGate);
    expect(requestGate).toBeGreaterThan(-1);
    expect(routerCall).toBeGreaterThan(requestGate);
    expect(connectSource).toContain('if (from && !contextError) rememberPeer(from, origin)');

    const assertions = appSource.match(/dapp\.assertTopLevelApproval\(\)/g) || [];
    expect(assertions).toHaveLength(3);
    const walletBoundary = appSource.indexOf('sign: () => kr.withCurrentWallet(() => {');
    const freshCheck = appSource.indexOf('dapp.assertTopLevelApproval()', walletBoundary);
    expect(freshCheck).toBeGreaterThan(walletBoundary);
    expect(freshCheck).toBeLessThan(appSource.indexOf('kr.confirmSend(params)', walletBoundary));
    for (const signingCall of [
      'sign: () => kr.withCurrentWallet(() => {',
      'sign: () => kr.withCurrentWallet(() => kr.covenantRedeem(input))',
    ]) {
      const signAt = appSource.indexOf(signingCall);
      const assertAt = appSource.lastIndexOf('dapp.assertTopLevelApproval()', signAt);
      expect(assertAt).toBeGreaterThan(-1);
      expect(signAt).toBeGreaterThan(assertAt);
    }
  });
});
