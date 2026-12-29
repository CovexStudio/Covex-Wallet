import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describeLockingScript, OPCODE_EXECUTABLE, OPCODE_NAMES } from '../../../../../wallet/web/scriptReadout.js';

const root = new URL('../../../../../wallet/web/', import.meta.url);
const html = readFileSync(fileURLToPath(new URL('index.html', root)), 'utf8');
const connect = readFileSync(fileURLToPath(new URL('connect.js', root)), 'utf8');
const requestTrust = readFileSync(fileURLToPath(new URL('requestTrust.js', root)), 'utf8');
const css = readFileSync(fileURLToPath(new URL('style.css', root)), 'utf8');
const app = readFileSync(fileURLToPath(new URL('app.js', root)), 'utf8');

describe('hosted approval surface', () => {
  it('is a modal, names the exact origin, and keeps technical data collapsible', () => {
    expect(html).toMatch(/id="dapp-request"[^>]+aria-modal="true"/);
    expect(connect).not.toContain('Request 1 of ${items.length}');
    expect(connect).not.toContain("brandName.textContent = 'Covex'");
    expect(connect).toContain("originValue.textContent = item.origin");
    expect(connect).toContain("originLabel.textContent = 'From'");
    expect(connect).not.toContain("network.textContent = 'Kaspa'");
    expect(connect).toContain('approval-amount');
    expect(connect).toContain('approval-address');
    expect(connect).toContain('approval-totals');
    expect(connect).toContain('waiting');
    expect(connect).toContain("summary.textContent = 'Technical transaction details'");
    expect(connect).toContain("technicalSummary.textContent = 'Scripts and signing digests'");
    expect(connect).toContain('Change returned to this wallet');
    expect(connect).toContain('Address this page will see');
  });

  it('uses a safe focus default, traps the keyboard, and keeps mobile actions in the sheet', () => {
    expect(connect).toContain("decline.focus({ preventScroll: true })");
    expect(connect).toContain('setApprovalBackgroundInert(true)');
    expect(connect).toContain('setApprovalBackgroundInert(false)');
    expect(connect).toContain("if (event.key === 'Escape' && activeDecline)");
    expect(connect).toContain("if (event.key !== 'Tab') return");
    expect(connect).toContain('actions.append(decline, approve)');
    expect(connect).toContain("approve.textContent = 'Set up wallet'");
    expect(connect).toContain('It will stay queued while you secure and verify your recovery phrase.');
    expect(connect).toContain('holdApprovalForSetup');
    expect(connect).toContain('function setupInProgress');
    expect(connect).toContain("screen === 'reveal'");
    expect(connect).toContain('setup-request-hold');
    expect(connect).toContain('paintPendingItem');
    const renderStart = connect.indexOf('function renderPending()');
    const paintStart = connect.indexOf('function paintPendingItem');
    expect(paintStart).toBeGreaterThan(renderStart);
    expect(connect.indexOf('keyring.getState()', renderStart)).toBeGreaterThan(renderStart);
    expect(connect.indexOf('keyring.getState()', renderStart)).toBeLessThan(paintStart);
    expect(css).toContain('.approval-sheet.is-locked:not(.needs-setup) .req-actions .primary');
    expect(css).toContain('.approval-sheet.needs-setup .req-actions');
    expect(html).toContain('id="setup-request-hold"');
    expect(html).toContain('id="site-request-hold"');
    expect(connect).toContain('showIncomingHold');
    expect(connect).toContain('Waiting for ${host}');
    expect(css).toContain('.site-request-hold');
    expect(css).toMatch(/\.dapp-request\s*\{[\s\S]*?position:\s*fixed;/);
    expect(css).toMatch(/\.approval-sheet\s*\{[\s\S]*?max-height:\s*calc\(100dvh/);
    expect(css).toContain('.approval-amount');
    expect(css).toContain('.approval-address');
    expect(css).toContain('flex: 1 1 auto');
    expect(css).toContain('background: #0c0e14');
    expect(css).toMatch(/\.dapp-request \.req-actions\s*\{[\s\S]*?env\(safe-area-inset-bottom\)/);
    expect(connect).toContain("title.textContent = 'Payment approved'");
    expect(connect).toContain("approve.textContent = 'Approved'");
  });

  it('binds retained payment receipts to the currently unlocked wallet before reuse', () => {
    const boundLookup = connect.indexOf('sendJournal.findRequestForSender');
    const stateGate = connect.lastIndexOf('keyring.getState().then', boundLookup);
    expect(stateGate).toBeGreaterThan(-1);
    expect(boundLookup).toBeGreaterThan(stateGate);
    expect(connect.slice(boundLookup, boundLookup + 280)).toContain('state.address');
    const unlockedReceiptBranch = connect.indexOf('// Receipts survive wallet replacement', stateGate);
    const lockedBranch = connect.slice(stateGate, unlockedReceiptBranch);
    expect(lockedBranch).toContain('sendJournal.findRequest');
    expect(lockedBranch).not.toContain('offerAcceptedReceipt');
    expect(lockedBranch).not.toContain('settleRecoveredSend');
    const receiptClick = connect.slice(connect.indexOf('function offerAcceptedReceipt'), connect.indexOf('function rejectUnknownSend'));
    expect(receiptClick.indexOf('await assertCurrentWalletOwns(operation)'))
      .toBeLessThan(receiptClick.indexOf('router.beginSendApproval(item.id)'));
    const rebuild = receiptClick.slice(receiptClick.indexOf('rebuild.onclick'));
    expect(rebuild).toMatch(/await assertCurrentWalletOwns\(operation\)[\s\S]*await router\.assertApprovalCurrent\(item\.id\)[\s\S]*await dismissHostedSendOperation/);
    expect(connect).not.toContain('settleRecoveredSend');
    const lookup = connect.slice(connect.indexOf('check.onclick = async'), connect.indexOf('item.append(check)'));
    expect(lookup.match(/await assertCurrentWalletOwns\(operation\)/g)).toHaveLength(2);
    const indexRead = lookup.indexOf('readIndexedTransaction(operation.txid, signal)');
    expect(indexRead).toBeGreaterThan(-1);
    expect(lookup.indexOf('await assertCurrentWalletOwns(operation)')).toBeLessThan(indexRead);
    expect(lookup.lastIndexOf('await assertCurrentWalletOwns(operation)')).toBeGreaterThan(indexRead);
    expect(lookup.lastIndexOf('await assertCurrentWalletOwns(operation)'))
      .toBeLessThan(lookup.indexOf('await sendJournal.reconcile(operation.id, observed)'));
    for (const handler of ['function rejectUnknownSend']) {
      const start = connect.indexOf(handler);
      const next = connect.indexOf('\n  function ', start + handler.length);
      const body = connect.slice(start, next);
      expect(body.indexOf('await assertCurrentWalletOwns(operation)'))
        .toBeLessThan(body.indexOf('router.beginSendApproval(item.id)'));
    }
  });
});

describe('hosted wallet human checks', () => {
  it('requires confirmed setup secrets, recovery verification, QR receive, and send helpers', () => {
    for (const id of [
      'create-pass-confirm', 'import-pass-confirm', 'replace-create-pass-confirm',
      'replace-import-pass-confirm', 'replace-import-hex-pass-confirm', 'reveal-challenges', 'reveal-check', 'receive-qr',
      'share-receive', 'paste-send-address', 'send-max',
    ]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('data-toggle-password');
  });

  it('persists a generated vault immediately so a refresh returns Unlock, not Welcome', () => {
    const create = app.slice(app.indexOf("$('create-form').onsubmit"), app.indexOf("$('reveal-ack').onchange"));
    const finish = app.slice(app.indexOf("$('reveal-done').onclick"), app.indexOf("$('import-form').onsubmit"));
    expect(create).toContain('await kr.create(passphrase)');
    expect(create).toContain('alreadyPersisted: true');
    expect(finish).toContain('const alreadyPersisted = pendingRecoveryAlreadyPersisted');
    expect(finish).toContain('if (!alreadyPersisted)');
    expect(finish).toContain('await kr.replaceMnemonic(mnemonic, passphrase, { confirm: true })');
    expect(finish).toContain('await kr.rememberUntilLogout()');
    expect(app).toContain("await kr.importHex($('import-hex').value, passphrase)");
    expect(app).toContain('persistUnlock: true');
    expect(html).toContain('id="import-hex"');
    expect(html).toContain('id="setup-tab-restore"');
    expect(html).toContain('id="replace-import-hex"');
    expect(html).toContain('id="lock-confirm"');
    expect(html).toContain('id="lock-confirm-yes"');
  });

  it('replaces an imported wallet atomically and suppresses duplicate submits', () => {
    const replaceImport = app.slice(app.indexOf("let replaceImportInFlight"), app.indexOf('async function copyReceiveAddress'));
    expect(replaceImport).toContain('if (replaceImportInFlight) return');
    expect(replaceImport).toContain('submit.disabled = true');
    expect(replaceImport).toContain('await kr.replaceMnemonic(mnemonic, passphrase, { confirm: true })');
    expect(replaceImport).toContain('await kr.replaceHex($(\'replace-import-hex\').value, passphrase, { confirm: true })');
    expect(replaceImport.indexOf('dapp.cancelPendingForWalletChange()')).toBeLessThan(replaceImport.indexOf('await kr.replaceMnemonic'));
    expect(replaceImport).not.toContain('forgetWallet');
    expect(replaceImport.indexOf('await kr.replaceMnemonic')).toBeLessThan(replaceImport.indexOf("$('replace-import-mnemonic').value = ''"));
  });

  it('cancels every pending approval when this tab or another tab replaces the vault', () => {
    const replacementCalls = app.match(/dapp\.cancelPendingForWalletChange\(\)/g) || [];
    expect(replacementCalls.length).toBeGreaterThanOrEqual(3);
    const storageHandler = app.slice(app.indexOf("window.addEventListener('storage'"), app.indexOf('// PWA:'));
    expect(storageHandler).toContain('event.key !== VAULT_STORE_KEY');
    expect(storageHandler).toContain('UNLOCK_SESSION_KEY');
    const vaultGate = storageHandler.indexOf('event.key !== VAULT_STORE_KEY');
    expect(storageHandler.indexOf('dapp.cancelPendingForWalletChange()', vaultGate))
      .toBeLessThan(storageHandler.indexOf('kr.lock()', vaultGate));
    expect(connect).toContain('cancelPendingForWalletChange: () => router.cancelAll');
  });

  it('keeps global errors in the active surface and moves focus to them', () => {
    expect(html).toMatch(/id="error"[^>]+tabindex="-1"/);
    expect(html.indexOf('id="error"')).toBeLessThan(html.indexOf('<section data-when="loading">'));
    expect(app).toContain("errorEl.scrollIntoView({ block: 'center', behavior: 'auto' })");
    expect(app).toContain("errorEl.focus({ preventScroll: true })");
    expect(app).toContain("document.addEventListener('submit', clearError, true)");
  });

  it('keeps the hosted wallet on the dark Covex appearance', () => {
    expect(html).not.toContain('id="theme-select"');
    expect(app).toContain("document.documentElement.dataset.theme = 'dark'");
    expect(app).toContain("localStorage.setItem('covex.wallet.theme.v1', 'dark')");
    expect(app).not.toContain("matchMedia('(prefers-color-scheme: dark)')");
  });

  it('shows the Covex mark in the header and on the create screen', () => {
    expect(html).toContain('class="brand-logo"');
    expect(html).toContain('src="icons/wordmark.png?v=xgreen1"');
    expect(html).toContain('class="hero-logo"');
    expect(html).toContain('id="fresh-heading"');
    expect(html).toContain('New wallet');
    expect(html).toContain('Keys stay on this device.');
    expect(html).toContain('id="setup-request-hold"');
    expect(html).toContain('An app is waiting to connect');
    expect(html).not.toContain('setup-facts');
    expect(html).not.toContain('network-pill');
    expect(html).not.toContain('product-kicker');
    expect(html).not.toContain('>Kaspa</div>');
    expect(css).not.toContain('.approval-network');
    expect(css).not.toContain('.network-pill');
    expect(html).toContain('id="import-hex-form"');
    expect(css).toMatch(/\.brand-logo\s*\{/);
    expect(css).toMatch(/\.brand-logo\s*\{[\s\S]*?height:\s*28px/);
    expect(css).toMatch(/@media \(min-width: 900px\)/);
    expect(css).not.toMatch(/grid-template-columns: minmax\(280px, 1fr\) minmax\(380px, 420px\)/);
    expect(css).toContain('max-width: 420px');
  });

  it('keeps a live Kaspa balance on the wallet home without opening a popup', () => {
    expect(app).toContain('const BALANCE_POLL_MS = 8_000');
    expect(app).toContain('startBalancePoll(state.address)');
    expect(html).toContain('id="balance-live"');
    expect(html).not.toContain('Live on Kaspa');
    expect(html).not.toContain('live-dot');
  });

  it('enforces idle locking without a connected peer and rechecks foreground lifecycle events', () => {
    expect(app).toContain('const AUTO_LOCK_WATCHDOG_MIN_MS = 2_000');
    expect(app).toContain('const AUTO_LOCK_WATCHDOG_MAX_MS = 15_000');
    expect(app).toContain('const state = await kr.getState()');
    expect(app).toContain("window.addEventListener('focus'");
    expect(app).toContain("document.addEventListener('visibilitychange'");
    expect(app).toContain("window.addEventListener('pageshow'");
    expect(app).toContain('dapp?.refreshRequests()');
    expect(app).not.toMatch(/enforceAutoLock[\s\S]*?console\./);
  });

  it('restores focus after full-screen wallet transitions', () => {
    for (const id of ['fresh-heading', 'reveal-heading', 'locked-heading', 'wallet-heading']) {
      expect(html).toMatch(new RegExp(`id="${id}"[^>]+tabindex="-1"`));
    }
    expect(app).toContain("focusScreenHeading('reveal')");
    expect(app).toContain("refresh({ focusScreen: 'wallet' })");
    expect(app).toContain("refresh({ focusScreen: 'locked' })");
  });

  it('confirms security setting saves accessibly and keeps mobile controls zoom-safe', () => {
    expect(html).toMatch(/id="settings-status"[^>]+role="status"[^>]+aria-live="polite"/);
    expect(app).toContain('Security settings saved.');
    expect(css).toMatch(/@media \(max-width: 520px\)[\s\S]*?\.theme-control select \{ font-size: 16px; \}/);
  });

  it('describes the pre-permission channel without claiming the site is connected', () => {
    expect(connect).toContain('label.textContent = host || origin');
    expect(connect).not.toContain('Connected to ${origin}');
    expect(connect).not.toContain('Request channel open for ${origin}');
  });

  it('checks idle expiry before a stale standalone send preview can touch or sign', () => {
    const sendPreview = app.slice(app.indexOf('function renderSendPreview'), app.indexOf('// ── redeem'));
    const finalClick = sendPreview.slice(sendPreview.indexOf('confirm.onclick'));
    expect(finalClick.indexOf('kr.withCurrentWallet'))
      .toBeLessThan(finalClick.indexOf('kr.buildSend(checked)'));
    expect(finalClick.indexOf('kr.withCurrentWallet'))
      .toBeLessThan(finalClick.indexOf('kr.confirmSend(checked)'));
  });

  it('renders malformed send requests safely instead of leaving a ghost approval', () => {
    const risk = connect.slice(connect.indexOf('function approvalRisk'), connect.indexOf('function focusableApprovalControls'));
    expect(risk).toContain("if (!/^[1-9]\\d*$/.test(raw))");
    expect(risk).toContain("label: 'Invalid payment request'");
  });

  it('is a standalone login wallet with named encrypted vaults', () => {
    expect(html).toMatch(/id="locked-heading"[^>]*>Log in</);
    expect(html).toContain('>Log in</button>');
    expect(html).toContain('id="add-wallet-locked"');
    expect(html).toContain('id="saved-wallets"');
    expect(html).toContain('id="add-wallet"');
    expect(html).toContain('id="resume-saved"');
    expect(html).toContain('id="remove-wallet-confirm"');
    expect(html).toContain('id="standalone-hint"');
    expect(html).toContain('id="quick-send"');
    expect(html).toContain('id="quick-receive"');
    expect(html).not.toContain('Open Covex to approve');
    expect(html).not.toContain('connect=CovexWeb');
    expect(html).toContain('id="open-covex" class="open-covex" href="https://covex.studio"');
    expect(html).toContain('id="cov-script-read"');
    expect(html).toContain('This form spends a hashlock or a single signature.');
    expect(html).toContain('<option value="hashlock">hashlock</option><option value="singlesig">singlesig</option>');
    expect(html).not.toContain('value="htlc"');
    expect(css).toContain('.open-covex');
    expect(css).toContain('max-width: 960px');
    expect(connect).toContain('describeLockingScript');
    // Audit W-04 moved the seal sentences into requestTrust.js, which connect.js imports.
    expect(connect).toContain("from './requestTrust.js'");
    expect(requestTrust).toContain('Covex attaches the covenant witness. This wallet signs.');
    expect(app).toContain('function paintCovenantScript');
    expect(OPCODE_NAMES).toHaveLength(256);
    expect(OPCODE_EXECUTABLE.filter(Boolean)).toHaveLength(210);
    const covenant = describeLockingScript(`aa20${'ab'.repeat(32)}87`);
    expect(covenant.kind).toBe('covenant');
    expect(covenant.displayLine).toBe('OpBlake2b Push(32) OpEqual');
    const schnorr = describeLockingScript(`20${'11'.repeat(32)}ac`);
    expect(schnorr.kind).toBe('schnorr');
    expect(schnorr.displayLine).toContain('OpCheckSig');
    const ecdsa = describeLockingScript(`21${'22'.repeat(33)}ac`);
    expect(ecdsa.kind).toBe('ecdsa');
    expect(ecdsa.displayLine).toBe('Push(33) OpCheckSig');
    expect(describeLockingScript('ab').displayLine).toBe('OpCheckSigECDSA');
    expect(describeLockingScript('a6').displayLine).toBe('OpZkPrecompile');
    expect(covenant.fitsElement).toBe(true);
    expect(covenant.witness.sentence).not.toContain('does not fund');
    const over = describeLockingScript(`4d0902${'11'.repeat(521)}`);
    expect(over.bytes).toBe(524);
    expect(over.fitsElement).toBe(false);
    expect(app).toContain('This redeem does not fit in one element. This wallet does not spend it.');
    expect(describeLockingScript('80').displayLine).toBe('OpLeft (not executable)');
    expect(describeLockingScript('81').displayLine).toContain('OpRight (not executable)');
    expect(describeLockingScript('8d').displayLine).toContain('Op2Mul (not executable)');
    expect(describeLockingScript('8e').displayLine).toContain('Op2Div (not executable)');
    expect(describeLockingScript('98').displayLine).toContain('OpLShift (not executable)');
    expect(describeLockingScript('99').displayLine).toContain('OpRShift (not executable)');
    expect(describeLockingScript('17').ok).toBe(false);
    expect(describeLockingScript('').present).toBe(false);
    expect(app).toContain('createVaultRoster');
    expect(app).toContain('migrateFromSingleVault');
    expect(app).toContain('restoreIfEmpty');
    expect(app).toContain('parkActiveForAdd');
    expect(app).toContain('snapshotActive');
    expect(app).toContain('bootWallet');
    expect(connect).toContain('allowHttpsOrigins: true');
    expect(connect).toContain('isPermittedHostedOrigin');
    expect(connect).toContain("normalized.startsWith('https://')");
    expect(connect).toContain('This page is not Covex');
  });
});
