import { describe, it, expect } from 'vitest';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { isValidMnemonic } from '../../core/derivation.js';
import { PHRASE_LENGTHS, splitPhrase, fitLength, pasteIntoCells, joinPhrase, wordStatus, suggestWords, phraseState, passphraseHint, matchHint } from '../../../../../wallet/web/phraseGrid.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const V12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const V24 = 'abandon '.repeat(23) + 'art';
const WEB = path.resolve(__dirname, '../../../../../wallet/web');

describe('recovery-word grid: paste split', () => {
  it('splits numbered, comma and newline pastes the way the core normalizes', () => {
    expect(splitPhrase('1. Abandon, 2) ability\n3.able')).toEqual(['abandon', 'ability', 'able']);
  });
  it('a whole 24-word phrase pasted into any cell fills from 1 and switches the length', () => {
    const r = pasteIntoCells(Array(12).fill(''), 5, V24, 12);
    expect(r.length).toBe(24);
    expect(r.cells).toHaveLength(24);
    expect(r.cells[23]).toBe('art');
    expect(joinPhrase(r.cells, r.length)).toBe(V24);
  });
  it('a 12-word paste into a 24 grid switches back to 12', () => {
    const r = pasteIntoCells(Array(24).fill('x'), 3, V12, 24);
    expect(r.length).toBe(12);
    expect(joinPhrase(r.cells, r.length)).toBe(V12);
  });
  it('a partial run fills from the pasted cell and grows to the length that holds it', () => {
    const cells = Array(12).fill('');
    cells[0] = 'keep';
    const r = pasteIntoCells(cells, 10, 'one two three four', 12);
    expect(r.length).toBe(15);
    expect(r.cells.slice(10, 14)).toEqual(['one', 'two', 'three', 'four']);
    expect(r.cells[0]).toBe('keep');
  });
  it('a single word fills one cell and moves focus on', () => {
    const r = pasteIntoCells(Array(12).fill(''), 2, ' Zoo ', 12);
    expect(r.cells[2]).toBe('zoo');
    expect(r.focus).toBe(3);
    expect(r.length).toBe(12);
  });
  it('supports exactly the BIP39 lengths', () => {
    expect(PHRASE_LENGTHS).toEqual([12, 15, 18, 21, 24]);
    expect(fitLength(13)).toBe(15);
    expect(fitLength(30)).toBe(24);
  });
});

describe('recovery-word grid: join and validity', () => {
  it('joins trimmed, lowercased, single-spaced', () => {
    expect(joinPhrase([' Abandon', 'ABOUT  ', 'zoo'], 3)).toBe('abandon about zoo');
  });
  it('marks words not in the list and names the cell', () => {
    expect(wordStatus('abandonx', wordlist)).toBe('invalid');
    expect(wordStatus('aban', wordlist, { typing: true })).toBe('partial');
    expect(wordStatus('abandon', wordlist)).toBe('ok');
    const cells = V12.split(' '); cells[6] = 'abandonx';
    expect(phraseState(cells, 12, wordlist, isValidMnemonic).message).toBe('Word 7 is not in the list.');
  });
  it('reports the checksum before submit', () => {
    expect(phraseState(V12.split(' '), 12, wordlist, isValidMnemonic).ok).toBe(true);
    const bad = V12.split(' '); bad[11] = 'abandon';
    const st = phraseState(bad, 12, wordlist, isValidMnemonic);
    expect(st.ok).toBe(false);
    expect(st.message).toMatch(/checksum fails/);
  });
  it('suggests words from the list', () => {
    expect(suggestWords('zo', wordlist)).toEqual(['zone', 'zoo']);
    expect(suggestWords('zoo', wordlist)).toEqual([]);
  });
  it('passphrase hints', () => {
    expect(passphraseHint('short').ok).toBe(false);
    expect(passphraseHint('long enough pass phrase').level).toBe('strong');
    expect(matchHint('a', 'b').ok).toBe(false);
    expect(matchHint('a', 'a').ok).toBe(true);
  });
});

describe('recovery-word grid: wiring', () => {
  const html = readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const ui = readFileSync(path.join(WEB, 'phraseGridUi.js'), 'utf8');
  const app = readFileSync(path.join(WEB, 'app.js'), 'utf8');
  it('every cell turns off autocomplete, autocapitalize, autocorrect and spellcheck', () => {
    expect(ui).toMatch(/autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false'/);
  });
  it('typed words never reach storage, logs or URLs', () => {
    expect(ui).not.toMatch(/localStorage|sessionStorage|console\.|location\.|history\./);
  });
  it('the import handler still reads import-mnemonic, filled from the grid first', () => {
    expect(app).toContain("await kr.importMnemonic($('import-mnemonic').value, passphrase)");
    expect(app.indexOf("$('import-mnemonic').value = restoreGrid.phrase()")).toBeLessThan(app.indexOf("$('import-form').onsubmit"));
    expect(html).toContain('id="import-grid"');
  });
  it('Log out stays in the toolbar with a visible label', () => {
    const toolbar = html.slice(html.indexOf('class="wallet-toolbar"'), html.indexOf('class="wallet-stage"'));
    expect(toolbar).toContain('id="lock-now"');
    expect(toolbar).toContain('<span class="lock-label">Log out</span>');
  });
});
