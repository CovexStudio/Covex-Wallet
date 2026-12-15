// phraseGrid.js - pure helpers for the numbered recovery-word grid (restore and reveal).
// UI only: no key material is derived, stored or logged here. The joined string is handed to
// the existing import handler unchanged; validity comes from the core's BIP39 wordlist and its
// isValidMnemonic (checksum), passed in by the caller.

export const PHRASE_LENGTHS = Object.freeze([12, 15, 18, 21, 24]);

/** Split pasted text into words: numbers like "1." or "12)", commas and other punctuation are
 *  dropped, the rest is lowercased. Mirrors the core's normalizeMnemonic, kept here so the
 *  grid can place words without touching the core. */
export function splitPhrase(text) {
  return String(text ?? '')
    .replace(/\b\d+[.)]*/g, ' ')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** Smallest supported phrase length that holds n words (24 at most). */
export function fitLength(n) {
  return PHRASE_LENGTHS.find((len) => len >= n) ?? PHRASE_LENGTHS[PHRASE_LENGTHS.length - 1];
}

/** Resize the cell array to a phrase length, keeping what was typed. */
export function resizeCells(cells, length) {
  const next = Array.from({ length }, (_, i) => String(cells?.[i] ?? ''));
  return next;
}

/** Apply a paste into cell `index`. One word fills that cell. A whole phrase (a supported
 *  length) fills from cell 1 and switches the length; any other run of words fills from the
 *  cell pasted into and grows the grid to the length that holds it. */
export function pasteIntoCells(cells, index, text, length) {
  const words = splitPhrase(text);
  if (words.length === 0) return { cells: resizeCells(cells, length), length, focus: index };
  if (words.length === 1) {
    const next = resizeCells(cells, length);
    next[index] = words[0];
    return { cells: next, length, focus: Math.min(index + 1, length - 1) };
  }
  const start = PHRASE_LENGTHS.includes(words.length) ? 0 : index;
  const words24 = words.slice(0, PHRASE_LENGTHS[PHRASE_LENGTHS.length - 1] - start);
  const nextLength = Math.max(length, fitLength(start + words24.length));
  const effectiveLength = PHRASE_LENGTHS.includes(words.length) ? words.length : nextLength;
  const next = resizeCells(start === 0 ? [] : cells, effectiveLength);
  words24.forEach((w, i) => { next[start + i] = w; });
  return { cells: next, length: effectiveLength, focus: Math.min(start + words24.length, effectiveLength - 1) };
}

/** The exact string the import handler receives: trimmed, lowercased, single spaces. */
export function joinPhrase(cells, length = cells.length) {
  return resizeCells(cells, length).map((w) => w.trim().toLowerCase()).join(' ');
}

/** 'empty' | 'partial' (a prefix of some word, still typing) | 'ok' | 'invalid'. */
export function wordStatus(word, wordlist, { typing = false } = {}) {
  const w = String(word ?? '').trim().toLowerCase();
  if (!w) return 'empty';
  if (wordlist.includes(w)) return 'ok';
  if (typing && wordlist.some((x) => x.startsWith(w))) return 'partial';
  return 'invalid';
}

/** Up to `max` wordlist entries starting with the prefix (none for an exact single match). */
export function suggestWords(prefix, wordlist, max = 4) {
  const p = String(prefix ?? '').trim().toLowerCase();
  if (!p) return [];
  const hits = [];
  for (const w of wordlist) { if (w.startsWith(p)) { hits.push(w); if (hits.length >= max) break; } }
  return hits.length === 1 && hits[0] === p ? [] : hits;
}

/** Overall state for the grid: message to show and whether submit is allowed. */
export function phraseState(cells, length, wordlist, isValidMnemonic) {
  const words = resizeCells(cells, length).map((w) => w.trim().toLowerCase());
  const invalid = words.map((w, i) => (w && !wordlist.includes(w) ? i : -1)).filter((i) => i >= 0);
  const filled = words.filter(Boolean).length;
  if (invalid.length) {
    return { ok: false, invalid, filled, message: invalid.length === 1 ? `Word ${invalid[0] + 1} is not in the list.` : `Words ${invalid.map((i) => i + 1).join(', ')} are not in the list.` };
  }
  if (filled < length) return { ok: false, invalid, filled, message: `${filled} of ${length} words entered.` };
  const valid = Boolean(isValidMnemonic(words.join(' ')));
  return { ok: valid, invalid, filled, message: valid ? 'Checksum OK. These words form a valid recovery phrase.' : 'Every word is in the list, but the checksum fails. A word is wrong or out of order.' };
}

/** Passphrase hint used on every setup form. Length-based, no scoring library. */
export function passphraseHint(value) {
  const v = String(value ?? '');
  if (!v) return { ok: false, level: 'empty', text: 'At least 8 characters. Longer is stronger.' };
  if (v.length < 8) return { ok: false, level: 'short', text: `Too short: ${8 - v.length} more character${8 - v.length === 1 ? '' : 's'} needed.` };
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length;
  if (v.length >= 14 || (v.length >= 12 && kinds >= 3)) return { ok: true, level: 'strong', text: 'Strong passphrase.' };
  return { ok: true, level: 'fair', text: 'OK. A longer passphrase is stronger.' };
}

export function matchHint(a, b) {
  if (!b) return { ok: false, text: '' };
  return a === b ? { ok: true, text: 'Passphrases match.' } : { ok: false, text: 'Passphrases do not match yet.' };
}

/** Restore offers two grid sizes as buttons. Other supported lengths (15, 18, 21) still come in
 *  through a paste; this names which button should read as selected for a length. */
export const GRID_CHOICES = Object.freeze([12, 24]);
export function lengthChoice(length) {
  return GRID_CHOICES.includes(Number(length)) ? Number(length) : null;
}

/** Layout for the 3-word backup check: one cell per word position, `ask` true where the user
 *  types. Carries positions only, never words. */
export function confirmCells(wordCount, indexes) {
  const ask = new Set(indexes);
  return Array.from({ length: Number(wordCount) || 0 }, (_, i) => ({ index: i, ask: ask.has(i) }));
}

/** Per-answer result for the backup check, in the order of `indexes`: 'empty' | 'ok' | 'wrong'.
 *  Same comparison as recoveryChallengeMatches (trimmed, lowercased). */
export function challengeResults(words, indexes, answers) {
  return (indexes || []).map((wordIndex, k) => {
    const a = String(answers?.[k] ?? '').trim().toLowerCase();
    if (!a) return 'empty';
    return a === String(words?.[wordIndex] ?? '').trim().toLowerCase() ? 'ok' : 'wrong';
  });
}
