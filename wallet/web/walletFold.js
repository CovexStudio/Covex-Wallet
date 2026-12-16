// walletFold.js - fold pass.
// On phone and tablet the wallet content scrolls inside .wallet-stage above the bottom tab bar, and a
// request scrolls inside .req-detail above the Decline and Approve bar. When scrolling stops, the edge of
// that area can fall in the middle of a row, pill, button or line of text, which looks sliced.
// After the scroll settles, this nudges the scroll so each edge falls in a gap between elements.
// While more content continues past an edge, a short fade is drawn there, so moving content ends softly.

const SEL = [
  'button', 'a', 'input', 'select', 'textarea', 'summary', 'p', 'h1', 'h2', 'h3', 'h4', 'label', 'li',
  'dt', 'dd', 'code', 'img', 'canvas', '.activity-row', '.appearance-choice', '.chip-button', '.contact-chip',
  '.saved-wallet-row', '.acct-pick', '.wallet-pick', '.asset-row', '.req-row', '.seg', '.setup-tabs',
  '.phrase-cell', '.addr-row', '.receive-qr', '.session-card', '.list-card', 'details.card', '.receive-card',
  '.balance', '.balance-fiat', '.balance-meta', 'strong', '.quick-action', '.section-heading',
].join(',');
// Cards and lists hold many rows. A card may run past an edge; what is inside it may not be sliced.
const CONTAINER = '.session-card, .list-card, details.card, .receive-card, .wallet-hero, .approval-sheet';
const GAP = 6;

function visible(e) {
  const c = getComputedStyle(e);
  if (c.display === 'none' || c.visibility === 'hidden' || Number(c.opacity) < 0.05) return false;
  if (!e.getClientRects().length) return false;
  const d = e.closest('details:not([open])');
  if (d && !(e.tagName === 'SUMMARY' && e.parentElement === d)) return false;
  return true;
}

function atoms(sc, withEl = false) {
  const port = sc.clientHeight;
  const out = [];
  for (const e of sc.querySelectorAll(SEL)) {
    if (!visible(e)) continue;
    // An element inside another scroll area is clipped by that area, not by this one.
    let q = e.parentElement, inner = false;
    while (q && q !== sc) { const c = getComputedStyle(q); if (/(auto|scroll)/.test(c.overflowY) && q.scrollHeight > q.clientHeight + 1) { inner = true; break; } q = q.parentElement; }
    if (inner) continue;
    // Only elements that this area actually clips count.
    let c = e.parentElement, clipped = true;
    while (c && c !== sc) { const cs = getComputedStyle(c); if (cs.position === 'fixed') { clipped = false; break; } c = c.parentElement; }
    if (!clipped) continue;
    const r = e.getBoundingClientRect();
    if (r.height < 3 || r.width < 3) continue;
    // Something taller than the visible area cannot be shown whole; it has to cross an edge.
    if (r.height > port - 2 * GAP - 4) continue;
    out.push(withEl ? { r, e } : r);
  }
  return out;
}

function edges(sc) {
  const sr = sc.getBoundingClientRect();
  const top = sr.top + sc.clientTop;
  return { top, bottom: top + sc.clientHeight };
}

// Extra space added at the end of a scroll area when no scroll position avoids a sliced element
// (for example a tall QR code above a short fold). It is cleared when the section changes.
function clearExtra(sc) {
  if (sc.dataset.foldExtra) { sc.style.paddingBottom = ''; delete sc.dataset.foldExtra; }
}

export function settleFold(sc) {
  if (!sc || sc.scrollHeight <= sc.clientHeight + 1) return 0;
  const before = sc.scrollTop;
  const top0 = edges(sc).top;
  const H = sc.clientHeight;
  const extra0 = Number(sc.dataset.foldExtra || 0);
  const max = sc.scrollHeight - H;
  const baseMax = max - extra0;
  // Cards and lists may run past an edge; the rows, buttons and text inside them may not.
  const list = atoms(sc, true).filter(({ e }) => !e.matches(CONTAINER)).map(({ r }) => ({ a: r.top - top0 + before, b: r.bottom - top0 + before }));
  const contentEnd = list.reduce((m, x) => Math.max(m, x.b), 0);
  // m is the scroll range for this check; at the end of the range the bottom edge cuts nothing.
  const cuts = (S, m) => {
    if (S > 1 && list.some((x) => x.a < S - 1 && x.b > S + 1)) return true;
    if (S < m - 1 && list.some((x) => x.a < S + H - 1 && x.b > S + H + 1)) return true;
    return false;
  };
  if (!cuts(before, max)) return 0;
  const cands = new Set([0, baseMax]);
  for (const x of list) for (const y of [x.a, x.b]) { cands.add(y); cands.add(y - H); cands.add(y - GAP); cands.add(y + GAP - H); }
  let best = null;
  for (const c of cands) {
    if (c < 0) continue;
    // Positions past the natural end need extra space at the end, enough to show the last element whole.
    const need = Math.max(0, Math.ceil(c - baseMax));
    const m = baseMax + need;
    const S = Math.min(c, m);
    if (cuts(S, m)) continue;
    if (need > 0 && S + H < contentEnd) continue;
    // Prefer a small gap between the edge and the nearest element over an element flush with the edge.
    const flush = list.some((x) => (S > 1 && x.b > S + 1 && x.a < S + GAP - 1 && x.a > S - 1) || (S < m - 1 && x.a < S + H - 1 && x.b > S + H - GAP + 1 && x.b < S + H + 1));
    const score = need * 4 + Math.abs(S - before) + (flush ? 40 : 0);
    if (best === null || score < best.score) best = { S, need, score };
  }
  if (best === null) return 0;
  if (best.need !== extra0) {
    if (!sc.dataset.foldBase) sc.dataset.foldBase = String(parseFloat(getComputedStyle(sc).paddingBottom) - extra0 || 0);
    const base = Number(sc.dataset.foldBase);
    if (best.need > 0) { sc.style.paddingBottom = (base + best.need) + 'px'; sc.dataset.foldExtra = String(best.need); }
    else clearExtra(sc);
  }
  if (Math.abs(best.S - sc.scrollTop) >= 0.5) { sc.dataset.foldSettling = '1'; sc.scrollTop = best.S; setTimeout(() => { delete sc.dataset.foldSettling; }, 60); }
  return sc.scrollTop - before;
}

// While the content moves, a short fade ends it softly at an edge where more continues.
export function paintFoldFade(sc, moving) {
  if (!sc) return;
  const more = moving && sc.scrollHeight > sc.clientHeight + 1;
  sc.classList.toggle('fold-more-below', more && sc.scrollTop < sc.scrollHeight - sc.clientHeight - 1);
  sc.classList.toggle('fold-more-above', more && sc.scrollTop > 1);
}

// At rest, anything still crossing an edge (the start of a section, or a spot no scroll can clear)
// is faded out until the next scroll, so nothing shows sliced. Cards and lists may cross; their rows not.
export function untuck(sc) {
  for (const e of sc.querySelectorAll('[data-fold-tuck]')) e.removeAttribute('data-fold-tuck');
}
export function tuck(sc) {
  untuck(sc);
  if (sc.scrollHeight <= sc.clientHeight + 1) return 0;
  const { top, bottom } = edges(sc);
  const atEnd = sc.scrollTop >= sc.scrollHeight - sc.clientHeight - 1;
  const atTop = sc.scrollTop <= 1;
  const crossing = atoms(sc, true).filter(({ r, e }) => !e.matches(CONTAINER) &&
    ((!atEnd && r.top < bottom - 1 && r.bottom > bottom + 1) || (!atTop && r.top < top - 1 && r.bottom > top + 1)));
  const set = new Set(crossing.map((x) => x.e));
  let n = 0;
  for (const { e } of crossing) {
    let q = e.parentElement, inside = false;
    while (q && q !== sc) { if (set.has(q)) { inside = true; break; } q = q.parentElement; }
    if (!inside) { e.setAttribute('data-fold-tuck', ''); n++; }
  }
  return n;
}

const scrollers = () => [...document.querySelectorAll('.wallet-stage, .dapp-request .req-detail')];
const narrow = () => window.matchMedia('(max-width: 899px)').matches;

export function mountWalletFold() {
  const timers = new WeakMap();
  const supportsEnd = 'onscrollend' in window;
  const run = (sc, settle) => {
    // Never move the content while a finger is on the screen or the user scrolled a moment ago.
    if (settle && (touching || Date.now() - lastScroll < 120)) { clearTimeout(timers.get(sc)); timers.set(sc, setTimeout(() => run(sc, true), 200)); return; }
    const active = narrow() || sc.classList.contains('req-detail');
    // The top of a section is where it starts, so the scroll is never moved away from it.
    if (settle && active && sc.scrollTop > 1) settleFold(sc);
    paintFoldFade(sc, false);
    if (active) tuck(sc); else untuck(sc);
  };
  let lastScroll = 0;
  let touching = false;
  window.addEventListener('touchstart', () => { touching = true; }, { passive: true, capture: true });
  window.addEventListener('touchend', () => { touching = false; }, { passive: true, capture: true });
  window.addEventListener('touchcancel', () => { touching = false; }, { passive: true, capture: true });
  const schedule = (sc) => {
    lastScroll = Date.now();
    if (!sc.dataset.foldSettling) { untuck(sc); paintFoldFade(sc, true); }
    clearTimeout(timers.get(sc));
    // scrollend is the moment the user (or momentum) stops. Without it, wait for scrolling to pause.
    timers.set(sc, setTimeout(() => run(sc, true), supportsEnd ? 400 : 160));
  };
  // Scroll events on an element do not bubble, so each scroll area gets its own listeners.
  const bound = new WeakSet();
  const bind = () => {
    for (const sc of document.querySelectorAll('.wallet-stage, .req-detail')) {
      if (bound.has(sc)) continue;
      bound.add(sc);
      sc.addEventListener('scroll', () => schedule(sc), { passive: true });
      if (supportsEnd) sc.addEventListener('scrollend', () => { clearTimeout(timers.get(sc)); run(sc, true); });
    }
  };
  bind();
  // Layout changes (switching section, opening a panel, resizing) can also leave an edge mid-element.
  let lastView = '';
  const recheck = () => {
    bind();
    const app = document.getElementById('app');
    const view = app ? (app.dataset.screen || '') + '/' + (app.dataset.activeWalletView || '') : '';
    if (view !== lastView) { lastView = view; for (const sc of scrollers()) { clearExtra(sc); delete sc.dataset.foldBase; } }
    for (const sc of scrollers()) { clearTimeout(timers.get(sc)); timers.set(sc, setTimeout(() => run(sc, true), 120)); } };
  const mo = new MutationObserver(recheck);
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'open', 'data-active-wallet-view', 'data-screen'] });
  window.addEventListener('resize', recheck);
  recheck();
}
