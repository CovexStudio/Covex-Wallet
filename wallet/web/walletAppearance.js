// walletAppearance.js - wallet styles.
//
// Six curated styles replace the separate accent, background, corner, text size and font pickers.
// Each style sets the accent colour and the background together, so it looks finished everywhere.
// The choice is kept in this browser only (localStorage covex.wallet.appearance.v1).
// Every background is a pre-rendered smooth image: a soft light from above over deep graphite.
// No lines, no nodes, no dots, no pattern.

export const APPEARANCE_KEY = 'covex.wallet.appearance.v1';

export const WALLET_STYLES = Object.freeze([
  { id: 'kaspa', name: 'Kaspa Aurora', vibe: 'The classic Covex look. Kaspa green light over graphite.', accent: '#49eacb', ink: '#04120f', bg: '#040508', image: 'icons/wallet-bg-v2.png', corners: 'soft' },
  { id: 'tide', name: 'Midnight Tide', vibe: 'Cool ocean blue light over deep navy.', accent: '#5cb8ff', ink: '#03101d', bg: '#03050a', image: 'icons/wallet-bg-tide.png', corners: 'soft' },
  { id: 'gilded', name: 'Gilded Noir', vibe: 'Warm champagne gold on near black.', accent: '#e6b85c', ink: '#1b1304', bg: '#080603', image: 'icons/wallet-bg-gilded.png', corners: 'square' },
  { id: 'orchid', name: 'Orchid Dusk', vibe: 'Soft violet light over dark plum graphite.', accent: '#b794ff', ink: '#120a24', bg: '#06040b', image: 'icons/wallet-bg-orchid.png', corners: 'round' },
  { id: 'evergreen', name: 'Evergreen', vibe: 'Deep forest green, calm and rich.', accent: '#5ee0b5', ink: '#03140e', bg: '#030706', image: 'icons/wallet-bg-v2-forest.png', corners: 'soft' },
  { id: 'onyx', name: 'Onyx Silver', vibe: 'Quiet silver light on pure graphite.', accent: '#dfe4ea', ink: '#0b0c0f', bg: '#050506', image: 'icons/wallet-bg-onyx.png', corners: 'soft' },
]);

export const DEFAULT_STYLE = 'kaspa';

const CORNERS = {
  soft: { radius: '18px', radiusSm: '12px', sheet: '24px' },
  round: { radius: '26px', radiusSm: '18px', sheet: '30px' },
  square: { radius: '6px', radiusSm: '4px', sheet: '8px' },
};

// Older saved choices (accent and background picked separately) map to the closest style,
// so a wallet that was customised before keeps a matching look.
const OLD_ACCENT_TO_STYLE = { kaspa: 'kaspa', teal: 'evergreen', blue: 'tide', violet: 'orchid', gold: 'gilded', rose: 'orchid', silver: 'onyx' };
const OLD_BG_TO_STYLE = { forest: 'evergreen', navy: 'tide' };

export function styleById(id) {
  return WALLET_STYLES.find((s) => s.id === id) || WALLET_STYLES[0];
}

export function normalizeAppearance(raw) {
  if (raw && typeof raw === 'object') {
    if (WALLET_STYLES.some((s) => s.id === raw.style)) return { style: raw.style };
    if (typeof raw.accent === 'string' || typeof raw.background === 'string') {
      if (raw.accent && raw.accent !== 'kaspa' && OLD_ACCENT_TO_STYLE[raw.accent]) return { style: OLD_ACCENT_TO_STYLE[raw.accent] };
      if (raw.background && OLD_BG_TO_STYLE[raw.background]) return { style: OLD_BG_TO_STYLE[raw.background] };
    }
  }
  return { style: DEFAULT_STYLE };
}

export function readAppearance(storage) {
  try { return normalizeAppearance(JSON.parse(storage.getItem(APPEARANCE_KEY) || 'null')); } catch { return { style: DEFAULT_STYLE }; }
}

export function applyAppearance(doc, prefs) {
  const p = normalizeAppearance(prefs);
  const s = styleById(p.style);
  const root = doc.documentElement;
  root.style.setProperty('--wallet-accent', s.accent);
  root.style.setProperty('--wallet-accent-ink', s.ink);
  root.style.setProperty('--wallet-bg', s.bg);
  const c = CORNERS[s.corners] || CORNERS.soft;
  root.style.setProperty('--radius', c.radius);
  root.style.setProperty('--radius-sm', c.radiusSm);
  root.style.setProperty('--wallet-sheet-radius', c.sheet);
  root.style.removeProperty('--wallet-font');
  root.style.removeProperty('--wallet-text');
  root.dataset.walletStyle = s.id;
  root.dataset.walletAccent = s.id;
  root.dataset.walletBg = s.id;
  root.dataset.walletCustom = String(s.id !== DEFAULT_STYLE);
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', s.bg);
  return p;
}

// Small crisp SVG marks, one per style. Drawn, not emoji.
const MARKS = {
  kaspa: '<path d="M12 2.6 20.4 7v10L12 21.4 3.6 17V7z"/><path d="M8.2 12h7.6M12 8.2v7.6" opacity=".0"/><path d="M7.6 14.8 12 7.4l4.4 7.4" />',
  tide: '<path d="M3 9.5c2.2-2.4 4.4-2.4 6.6 0s4.4 2.4 6.6 0 3.2-2 4.8-.8"/><path d="M3 15c2.2-2.4 4.4-2.4 6.6 0s4.4 2.4 6.6 0 3.2-2 4.8-.8"/>',
  gilded: '<path d="M12 2.8 14.6 9l6.6.5-5 4.3 1.6 6.4L12 16.8l-5.8 3.4 1.6-6.4-5-4.3L9.4 9z"/>',
  orchid: '<path d="M12 21c0-5 1.5-8.5 6.5-10.5C18 16 16 19.5 12 21z"/><path d="M12 21c0-5-1.5-8.5-6.5-10.5C6 16 8 19.5 12 21z"/><path d="M12 13.5c-2.6-1.6-3.4-4.4-2.2-8 2.4 1.4 3.2 4.2 2.2 8z"/><path d="M12 13.5c2.6-1.6 3.4-4.4 2.2-8-2.4 1.4-3.2 4.2-2.2 8z"/>',
  evergreen: '<path d="M12 2.8 17.5 10h-3l4 5.6H5.5L9.5 10h-3z"/><path d="M12 15.6V21"/>',
  onyx: '<path d="M7 3.5h10L21 9l-9 11.5L3 9z"/><path d="M3 9h18M7 3.5 9.5 9 12 20.5 14.5 9 17 3.5"/>',
};

function markSvg(id) {
  return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (MARKS[id] || MARKS.kaspa) + '</svg>';
}

export function mountAppearance(doc) {
  const storage = doc.defaultView.localStorage;
  let prefs = applyAppearance(doc, readAppearance(storage));
  const host = doc.getElementById('appearance-controls');
  const help = doc.querySelector('.appearance-card .field-help');
  if (help) help.textContent = 'Choose a style for this wallet. Each style sets the colours and the background together.';
  if (!host) return prefs;
  const save = () => { try { storage.setItem(APPEARANCE_KEY, JSON.stringify({ style: prefs.style })); } catch { /* private mode */ } };

  const render = () => {
    host.textContent = '';
    const grid = doc.createElement('div');
    grid.className = 'style-grid';
    grid.setAttribute('role', 'radiogroup');
    grid.setAttribute('aria-label', 'Wallet style');
    for (const s of WALLET_STYLES) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'style-card';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(prefs.style === s.id));
      b.tabIndex = prefs.style === s.id ? 0 : -1;
      b.dataset.style = s.id;
      b.style.setProperty('--sc-accent', s.accent);
      b.style.setProperty('--sc-ink', s.ink);
      b.innerHTML =
        '<span class="style-preview" aria-hidden="true" style="background-image:url(' + s.image + ')">' +
          '<span class="style-preview-card"><span class="style-preview-balance"></span><span class="style-preview-line"></span></span>' +
          '<span class="style-preview-actions"><span class="style-preview-primary"></span><span class="style-preview-secondary"></span></span>' +
        '</span>' +
        '<span class="style-meta"><span class="style-mark">' + markSvg(s.id) + '</span>' +
          '<span class="style-text"><span class="style-name"></span></span>' +
          '<span class="style-check" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>' +
        '</span>' +
        '<span class="style-vibe"></span>';
      b.querySelector('.style-name').textContent = s.name;
      b.querySelector('.style-vibe').textContent = s.vibe;
      b.setAttribute('aria-label', s.name + '. ' + s.vibe);
      b.onclick = () => {
        prefs = applyAppearance(doc, { style: s.id });
        save();
        for (const card of grid.children) {
          const selected = card === b;
          card.tabIndex = selected ? 0 : -1;
          card.setAttribute('aria-checked', String(selected));
        }
        b.focus({ preventScroll: true });
      };
      b.onkeydown = event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const count = grid.children.length;
        const index = WALLET_STYLES.indexOf(s);
        let next;
        switch (event.key) {
          case 'ArrowDown': case 'ArrowRight': next = (index + 1) % count; break;
          case 'ArrowUp': case 'ArrowLeft': next = (index + count - 1) % count; break;
          case 'Home': next = 0; break;
          case 'End': next = count - 1; break;
          default: return;
        }
        event.preventDefault();
        const card = grid.children[next];
        card.click();
        card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };
      grid.append(b);
    }
    host.append(grid);
  };
  render();
  return prefs;
}
