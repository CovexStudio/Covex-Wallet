// W2 wallet setup (owner t38u): numbered grid with 12 / 24 choice, paste split, and the
// 3-word backup check on create. Pure helpers plus source wiring; the real browser flow is
// tests/wallet/w2-setup-flow.mjs (Playwright, throwaway phrases only).
import { describe, it, expect } from 'vitest';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { isValidMnemonic } from '../../core/derivation.js';
import {
  GRID_CHOICES, lengthChoice, confirmCells, challengeResults,
  pasteIntoCells, joinPhrase, phraseState, splitPhrase,
} from '../../../../../wallet/web/phraseGrid.js';
import { recoveryChallengeIndexes, recoveryChallengeMatches } from '../../../../../wallet/web/uiLogic.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const V12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const V24 = 'abandon '.repeat(23) + 'art';
const WEB = path.resolve(__dirname, '../../../../../wallet/web');

describe('W2 grid: 12 or 24 cells', () => {
  it('offers exactly 12 and 24 as buttons', () => {
    expect(GRID_CHOICES).toEqual([12, 24]);
    expect(lengthChoice(12)).toBe(12);
    expect(lengthChoice('24')).toBe(24);
    expect(lengthChoice(18)).toBeNull();
  });
  it('a numbered 24-word paste into cell 1 of a 12 grid fills all 24 cells in order', () => {
    const numbered = V24.split(' ').map((w, i) => `${i + 1}. ${w}`).join('\n');
    const r = pasteIntoCells(Array(12).fill(''), 0, numbered, 12);
    expect(r.length).toBe(24);
    expect(r.cells.filter(Boolean)).toHaveLength(24);
    expect(joinPhrase(r.cells, r.length)).toBe(V24);
    expect(phraseState(r.cells, r.length, wordlist, isValidMnemonic).ok).toBe(true);
  });
  it('a comma separated 12-word paste into a later cell still starts at cell 1', () => {
    const r = pasteIntoCells(Array(24).fill(''), 9, V12.split(' ').join(', '), 24);
    expect(r.length).toBe(12);
    expect(r.cells[0]).toBe('abandon');
    expect(r.cells[11]).toBe('about');
  });
  it('per-cell validation names the bad cell and blocks submit', () => {
    const cells = V12.split(' '); cells[2] = 'abandn';
    const st = phraseState(cells, 12, wordlist, isValidMnemonic);
    expect(st.ok).toBe(false);
    expect(st.invalid).toEqual([2]);
    expect(st.message).toBe('Word 3 is not in the list.');
  });
  it('splitting drops numbering and punctuation but keeps every word', () => {
    expect(splitPhrase('1) zoo; 2) zone\t3. abandon')).toEqual(['zoo', 'zone', 'abandon']);
  });
});

describe('W2 backup check: three words', () => {
  it('asks three distinct positions, ascending, inside the phrase', () => {
    for (let n = 0; n < 50; n += 1) {
      const idx = recoveryChallengeIndexes(24);
      expect(idx).toHaveLength(3);
      expect(new Set(idx).size).toBe(3);
      expect([...idx].sort((a, b) => a - b)).toEqual(idx);
      expect(idx.every((i) => i >= 0 && i < 24)).toBe(true);
    }
  });
  it('lays out every position with inputs only at the asked ones, and no words', () => {
    const cells = confirmCells(24, [3, 9, 17]);
    expect(cells).toHaveLength(24);
    expect(cells.filter((c) => c.ask).map((c) => c.index)).toEqual([3, 9, 17]);
    expect(cells.every((c) => Object.keys(c).sort().join() === 'ask,index')).toBe(true);
  });
  it('marks each answer ok, wrong or empty with the same rule as the gate', () => {
    const words = V24.split(' ');
    const idx = [0, 11, 23];
    expect(challengeResults(words, idx, ['abandon', ' ABANDON ', 'art'])).toEqual(['ok', 'ok', 'ok']);
    expect(recoveryChallengeMatches(words, idx, ['abandon', ' ABANDON ', 'art'])).toBe(true);
    expect(challengeResults(words, idx, ['abandon', 'zoo', ''])).toEqual(['ok', 'wrong', 'empty']);
    expect(recoveryChallengeMatches(words, idx, ['abandon', 'zoo', ''])).toBe(false);
  });
});

describe('W2 wiring', () => {
  const html = readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const ui = readFileSync(path.join(WEB, 'phraseGridUi.js'), 'utf8');
  const app = readFileSync(path.join(WEB, 'app.js'), 'utf8');
  const css = readFileSync(path.join(WEB, 'style.css'), 'utf8');
  it('the restore grid has 12 / 24 buttons bound to the length select', () => {
    expect(html).toContain('id="import-length-choice"');
    expect(html).toMatch(/data-length="12"[^>]*>12 words/);
    expect(html).toMatch(/data-length="24"[^>]*>24 words/);
    expect(app).toContain("lengthButtons: $('import-length-choice')");
  });
  it('the backup check renders a grid of inputs keyed by position and reads them in order', () => {
    expect(html).toMatch(/<ol id="reveal-challenges" class="phrase-grid confirm-grid"/);
    expect(app).toContain('renderConfirmGrid(fields, pendingRecoveryWords.length, pendingRecoveryIndexes');
    expect(ui).toContain('input.dataset.recoveryWord = String(cell.index)');
    expect(app).toContain("[...$('reveal-challenges').querySelectorAll('input')].map((input) => input.value)");
  });
  it('the confirm grid never writes a recovery word into the page', () => {
    const fn = ui.slice(ui.indexOf('export function renderConfirmGrid'), ui.indexOf('export function markConfirmGrid'));
    expect(fn).not.toMatch(/\.value\s*=/);
    expect(fn).not.toMatch(/\bwords\b|pendingRecoveryWords/);
  });
  it('the opening wallet still goes through the existing commit path after the check', () => {
    expect(app).toContain('await kr.importMnemonic(mnemonic, passphrase)');
    expect(app).toContain("$('reveal-done').hidden = false;");
  });
  it('Log out is in the toolbar and at the top of Settings', () => {
    const toolbar = html.slice(html.indexOf('class="wallet-toolbar"'), html.indexOf('class="wallet-stage"'));
    expect(toolbar).toContain('<span class="lock-label">Log out</span>');
    const tools = html.slice(html.indexOf('id="wallet-view-tools"'));
    expect(tools.indexOf('id="settings-lock"')).toBeLessThan(tools.indexOf('id="saved-wallets-heading"'));
  });
  it('fields and tab tracks carry no fill in the W2 layer', () => {
    const layer = css.slice(css.indexOf('Design layer W2'));
    expect(layer).toMatch(/input, textarea, select \{\s*background: transparent;/);
    expect(layer).toMatch(/\.setup-tabs \{[^}]*background: transparent;/);
    expect(layer).toMatch(/\.password-field, \.input-action-field \{\s*background: transparent;/);
  });
  it('setup copy has no dashes', () => {
    const fresh = html.slice(html.indexOf('data-when="fresh"'), html.indexOf('data-when="locked"'));
    const text = fresh.replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(/[\u2012\u2013\u2014\u2015]| - /);
  });
});

describe('W2 activity (L1-G6)', () => {
  const app = readFileSync(path.join(WEB, 'app.js'), 'utf8');
  it('a load for a new address is never dropped behind an older one, and only the newest paints', () => {
    const fn = app.slice(app.indexOf('async function loadHistory'), app.indexOf('function historyLoadingRows'));
    expect(fn).not.toMatch(/if \(!address \|\| historyLoading\) return;/);
    expect(fn).toContain('const token = ++historyToken;');
    expect(fn).toMatch(/if \(token !== historyToken \|\| historyAddress !== address\) return;\s*paintHistory/);
  });
  it('an empty address gets a real empty state with Receive and the explorer', () => {
    expect(app).toContain("title.textContent = 'No activity yet';");
    expect(app).toContain("go.textContent = 'Receive KAS';");
    expect(app).toContain('if (address) actions.append(explorerAddressLink(address));');
  });
});

describe('W2 toolbar tap target (W-01 / W2)', () => {
  const css = readFileSync(path.join(WEB, 'style.css'), 'utf8');
  it('keeps .lock-button at min-height var(--tap) (44px) after the W5 layer', () => {
    const w5 = css.slice(css.lastIndexOf('.open-covex'));
    expect(w5).toMatch(/\.lock-button\s*\{[^}]*min-height:\s*var\(--tap\)/);
    expect(w5).not.toMatch(/\.lock-button[^{]*\{[^}]*min-height:\s*36px/);
  });
});
