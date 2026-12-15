// phraseGridUi.js - DOM for the numbered recovery-word grid. Values live only in the inputs
// and in memory; nothing is logged, stored, or put in a URL.
import { PHRASE_LENGTHS, pasteIntoCells, resizeCells, joinPhrase, wordStatus, suggestWords, phraseState, lengthChoice, confirmCells } from './phraseGrid.js';

const INPUT_ATTRS = { type: 'text', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', inputmode: 'text', enterkeyhint: 'next' };

export function mountPhraseGrid({ grid, lengthSelect, lengthButtons, lengthNote, toggle, clear, suggest, status, wordlist, isValidMnemonic, onChange }) {
  let length = Number(lengthSelect?.value || 12);
  let cells = resizeCells([], length);
  let shown = false;
  let active = -1;
  let rendering = false; // removing a focused input fires blur synchronously; ignore it

  const inputs = () => [...grid.querySelectorAll('input')];
  // The 12 / 24 buttons mirror the select; a pasted 15, 18 or 21 word phrase selects neither
  // and the note names the length instead.
  const syncLength = () => {
    const pick = lengthChoice(length);
    for (const b of lengthButtons?.querySelectorAll('[data-length]') || []) {
      const on = Number(b.dataset.length) === pick;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    if (lengthNote) { lengthNote.hidden = pick !== null; lengthNote.textContent = pick === null ? `${length} words` : ''; }
    grid.dataset.length = String(length);
  };
  const emit = () => {
    const st = phraseState(cells, length, wordlist, isValidMnemonic);
    const anyTyped = cells.some((w) => w.trim());
    status.textContent = anyTyped ? st.message : '';
    status.className = 'phrase-status' + (anyTyped ? (st.ok ? ' is-ok' : (st.invalid.length || st.filled === length ? ' is-error' : '')) : '');
    onChange?.(st);
  };
  const markCell = (i, typing) => {
    const input = inputs()[i]; if (!input) return;
    const s = wordStatus(cells[i], wordlist, { typing });
    const bad = s === 'invalid';
    input.closest('li').classList.toggle('is-invalid', bad);
    input.closest('li').classList.toggle('is-ok', s === 'ok');
    input.setAttribute('aria-invalid', bad ? 'true' : 'false');
    const msg = input.closest('li').querySelector('.phrase-cell-error');
    msg.textContent = bad ? `Word ${i + 1} is not in the list` : '';
    msg.hidden = !bad;
  };
  const renderSuggest = () => {
    suggest.textContent = '';
    const list = active >= 0 ? suggestWords(cells[active], wordlist, 4) : [];
    suggest.hidden = list.length === 0;
    for (const w of list) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip-button phrase-suggestion'; b.textContent = w;
      b.addEventListener('pointerdown', (e) => e.preventDefault());
      b.addEventListener('click', () => { const i = active; cells[i] = w; const inp = inputs()[i]; inp.value = w; markCell(i, false); focusCell(i + 1); emit(); });
      suggest.append(b);
    }
  };
  const focusCell = (i) => { const all = inputs(); const t = all[Math.max(0, Math.min(i, all.length - 1))]; t?.focus(); t?.select?.(); };
  const applyPaste = (i, text) => {
    const r = pasteIntoCells(cells, i, text, length);
    cells = r.cells;
    if (r.length !== length) { length = r.length; if (lengthSelect) lengthSelect.value = String(length); syncLength(); }
    render();
    cells.forEach((_, j) => markCell(j, false));
    focusCell(r.focus);
    emit();
  };
  function render() {
    rendering = true;
    grid.textContent = '';
    rendering = false;
    grid.classList.toggle('is-masked', !shown);
    cells.forEach((value, i) => {
      const li = document.createElement('li');
      li.className = 'phrase-cell';
      const num = document.createElement('span');
      num.className = 'phrase-num'; num.textContent = `${i + 1}.`; num.setAttribute('aria-hidden', 'true');
      const input = document.createElement('input');
      for (const [k, v] of Object.entries(INPUT_ATTRS)) input.setAttribute(k, v);
      input.setAttribute('aria-label', `Word ${i + 1}`);
      input.dataset.phraseIndex = String(i);
      input.value = value;
      const err = document.createElement('span');
      err.className = 'phrase-cell-error'; err.hidden = true;
      input.addEventListener('focus', () => { active = i; renderSuggest(); });
      input.addEventListener('blur', () => { if (rendering || !input.isConnected) return; cells[i] = input.value.trim().toLowerCase(); input.value = cells[i]; markCell(i, false); setTimeout(() => { if (!grid.contains(document.activeElement)) { active = -1; renderSuggest(); } }, 0); emit(); });
      input.addEventListener('paste', (e) => {
        const text = e.clipboardData?.getData('text') ?? '';
        if (text.trim().split(/\s+/).length > 1 || /[\d,.;]/.test(text)) { e.preventDefault(); applyPaste(i, text); }
      });
      input.addEventListener('input', () => {
        const v = input.value;
        // Mobile keyboards insert the space instead of sending a key event: treat it as next.
        if (/\s/.test(v)) { applyPaste(i, v); return; }
        cells[i] = v.toLowerCase();
        markCell(i, true); renderSuggest(); emit();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          if (e.key === 'Enter' && i === cells.length - 1) return; // last cell: let the form submit
          e.preventDefault(); focusCell(i + 1);
        } else if (e.key === 'Backspace' && !input.value && i > 0) {
          e.preventDefault(); focusCell(i - 1);
        }
      });
      li.append(num, input, err);
      grid.append(li);
    });
  }
  lengthSelect?.addEventListener('change', () => {
    length = Number(lengthSelect.value);
    if (!PHRASE_LENGTHS.includes(length)) length = 12;
    cells = resizeCells(cells, length); syncLength(); render(); cells.forEach((_, j) => markCell(j, false)); emit();
  });
  for (const b of lengthButtons?.querySelectorAll('[data-length]') || []) {
    b.addEventListener('click', () => {
      if (!lengthSelect) return;
      lengthSelect.value = b.dataset.length;
      lengthSelect.dispatchEvent(new Event('change'));
    });
  }
  toggle?.addEventListener('click', () => {
    shown = !shown;
    grid.classList.toggle('is-masked', !shown);
    toggle.setAttribute('aria-pressed', String(shown));
    toggle.textContent = shown ? 'Hide words' : 'Show words';
  });
  const api = {
    clear() { cells = resizeCells([], length); active = -1; render(); renderSuggest(); emit(); },
    phrase: () => joinPhrase(cells, length),
    get length() { return length; },
  };
  clear?.addEventListener('click', () => { api.clear(); focusCell(0); });
  syncLength(); render(); emit();
  return api;
}

/** Read-only grid for the generated words. Words are rendered only while revealed. */
export function renderRevealGrid(list, words, shown) {
  list.textContent = '';
  list.classList.toggle('is-masked', !shown);
  words.forEach((w, i) => {
    const li = document.createElement('li');
    li.className = 'phrase-cell';
    const num = document.createElement('span');
    num.className = 'phrase-num'; num.textContent = `${i + 1}.`;
    const word = document.createElement('span');
    word.className = 'phrase-word';
    word.textContent = shown ? w : '••••••';
    if (!shown) word.setAttribute('aria-label', `Word ${i + 1} hidden`);
    li.append(num, word);
    list.append(li);
  });
}

/** The backup check: every word position in order, with an input only at the asked positions.
 *  Inputs carry data-recovery-word (the 0-based position) and appear in ascending order, which
 *  is the order the check reads them in. No word is ever written into this grid. */
export function renderConfirmGrid(list, wordCount, indexes, { wordlist, onEnter } = {}) {
  list.textContent = '';
  for (const cell of confirmCells(wordCount, indexes)) {
    const li = document.createElement('li');
    li.className = 'phrase-cell' + (cell.ask ? ' is-ask' : ' is-skip');
    const num = document.createElement('span');
    num.className = 'phrase-num'; num.textContent = `${cell.index + 1}.`; num.setAttribute('aria-hidden', 'true');
    li.append(num);
    if (cell.ask) {
      const input = document.createElement('input');
      for (const [k, v] of Object.entries(INPUT_ATTRS)) input.setAttribute(k, v);
      input.setAttribute('enterkeyhint', 'done');
      input.setAttribute('aria-label', `Word ${cell.index + 1}`);
      input.dataset.recoveryWord = String(cell.index);
      input.addEventListener('input', () => {
        li.classList.remove('is-wrong', 'is-right');
        const st = wordlist ? wordStatus(input.value, wordlist, { typing: true }) : 'empty';
        li.classList.toggle('is-invalid', st === 'invalid');
      });
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        const all = [...list.querySelectorAll('input')];
        const next = all[all.indexOf(input) + 1];
        if (next) next.focus(); else onEnter?.();
      });
      li.append(input);
    } else {
      const dot = document.createElement('span');
      dot.className = 'phrase-skip'; dot.setAttribute('aria-hidden', 'true');
      li.append(dot);
    }
    list.append(li);
  }
}

/** Paint the result of a check on the asked cells: 'ok' | 'wrong' | 'empty' per input. */
export function markConfirmGrid(list, results) {
  [...list.querySelectorAll('input')].forEach((input, k) => {
    const li = input.closest('li');
    li.classList.toggle('is-right', results[k] === 'ok');
    li.classList.toggle('is-wrong', results[k] === 'wrong' || results[k] === 'empty');
    input.setAttribute('aria-invalid', results[k] === 'ok' ? 'false' : 'true');
  });
}
