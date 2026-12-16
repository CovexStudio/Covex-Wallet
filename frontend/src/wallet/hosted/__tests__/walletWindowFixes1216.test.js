// walletWindowFixes1216.test.js - the request window, the balance after a login, and the
// extension package (Covenant Creator, 16 December 2026).
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequestFlow, STUCK_HINT_MS, IDLE_EXIT_MS } from '../../../../../wallet/web/requestMode.js';

const WEB = path.resolve(__dirname, '../../../../../wallet/web');
const EXT = path.resolve(__dirname, '../../../../../wallet/extension');
const connect = readFileSync(path.join(WEB, 'connect.js'), 'utf8');
const app = readFileSync(path.join(WEB, 'app.js'), 'utf8');

const RETURN = 'https://covex.studio/c/chess?tab=2#board';
const popupSearch = '?covexReq=popup&covexReturn=' + encodeURIComponent(RETURN);
function fakeWin(search) {
  const classes = new Set();
  const els = { 'request-splash-title': { textContent: 'Connecting' }, 'request-splash-text': { textContent: 'Waiting for Covex.' } };
  return {
    closed: false, location: { search, replace() {} }, close() {},
    document: { body: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) } }, getElementById: (id) => els[id] || null },
    els,
  };
}

describe('request window splash', () => {
  it('a held signing request no longer reads Connecting', () => {
    const win = fakeWin(popupSearch);
    const flow = createRequestFlow({ win, allowedOrigins: ['https://covex.studio'], schedule: () => {} });
    expect(flow.holdOpen()).toBe(true);
    expect(win.els['request-splash-title'].textContent).toBe('Opening request');
    expect(win.els['request-splash-text'].textContent).not.toMatch(/Waiting for Covex/);
  });
});

describe('a card that throws while it is built', () => {
  it('falls back to a refusal card with Decline only', () => {
    expect(connect).toMatch(/try \{\s*paintPendingItem\(queued, state, latest\.length\);\s*\} catch \(error\) \{\s*paintUnreadableItem\(queued, error\);/);
    const fn = connect.slice(connect.indexOf('function paintUnreadableItem'), connect.indexOf('function paintPendingItem'));
    expect(fn).toMatch(/settleApproval\(item\.id, false\)/);
    expect(fn).not.toMatch(/settleApproval\(item\.id, true/);
    expect(fn).toMatch(/openApprovalDialog\(sheet, decline\)/);
    expect(fn).not.toMatch(/className = 'primary'/);
  });
});

describe('old receipts in a request window', () => {
  it('accepted receipts are left out while the window serves a request', () => {
    const fn = connect.slice(connect.indexOf('function renderTransactionRecovery'), connect.indexOf('function renderRecentActivity'));
    expect(fn).toMatch(/classList\.contains\('request-mode'\)/);
    expect(fn).toMatch(/operation\.state !== 'accepted'/);
    expect(fn).toMatch(/for \(const operation of shownOperations\)/);
  });
});

describe('balance after a login or wallet switch', () => {
  it('clears the card when the address changes and drops reads for another address', () => {
    expect(app).toMatch(/if \(balanceAddress !== state\.address\) resetBalanceView\(state\.address\);/);
    const fn = app.slice(app.indexOf('async function loadBalance'), app.indexOf('// ── create / import / reveal'));
    const guards = fn.match(/if \(address !== balanceAddress\) return;/g) || [];
    expect(guards.length).toBe(2);
    expect(fn.indexOf('if (address !== balanceAddress) return;')).toBeLessThan(fn.indexOf('paintBalance(exactBalance)'));
    const reset = app.slice(app.indexOf('function resetBalanceView'), app.indexOf('async function loadBalance'));
    expect(reset).toMatch(/lastBalanceSompi = null/);
    expect(reset).toMatch(/'asset-kas-amount'/);
  });
});

describe('extension package', () => {
  it('ships the popup wordmark and a full icon set', () => {
    const build = readFileSync(path.join(EXT, 'build.mjs'), 'utf8');
    expect(build).toMatch(/popup\/wordmark\.png/);
    expect(build).toMatch(/'icons'/);
    for (const m of ['manifest.json', 'manifest.firefox-android.json']) {
      const j = JSON.parse(readFileSync(path.join(EXT, m), 'utf8'));
      for (const size of ['16', '32', '48', '128']) {
        expect(j.icons[size]).toBe('icons/icon-' + size + '.png');
        expect(existsSync(path.join(EXT, j.icons[size]))).toBe(true);
      }
    }
  });
});

describe('a popup Covex spoke to but never sent a request', () => {
  function run(openCard) {
    const win = fakeWin(popupSearch);
    const q = [];
    const flow = createRequestFlow({ win, allowedOrigins: ['https://covex.studio'], schedule: (fn, ms) => q.push({ fn, ms }) });
    flow.noteActivity();
    if (openCard) win.document.body.classList.add('approval-open');
    q.find((x) => x.ms === IDLE_EXIT_MS).fn();
    const hint = q.find((x) => x.ms === STUCK_HINT_MS - IDLE_EXIT_MS);
    expect(hint).toBeTruthy();
    hint.fn();
    return win.els['request-splash-title'].textContent;
  }
  it('stops saying Waiting for Covex after STUCK_HINT_MS', () => {
    expect(run(false)).toBe('Nothing to review yet');
  });
  it('leaves an open card alone', () => {
    expect(run(true)).toBe('Connecting');
  });
});
