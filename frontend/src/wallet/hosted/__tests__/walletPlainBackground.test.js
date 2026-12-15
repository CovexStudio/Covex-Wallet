// CC-61 (owner): every Covex Wallet screen sits on one plain dark base. No drawn network, DAG or
// node picture behind the cards, on any screen, popup or full page.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const WEB = path.resolve(__dirname, '../../../../../wallet/web');
const css = readFileSync(path.join(WEB, 'style.css'), 'utf8');
const html = readFileSync(path.join(WEB, 'index.html'), 'utf8');

describe('wallet background is plain dark', () => {
  it('references no background picture', () => {
    expect(css).not.toMatch(/dag\.svg/);
    expect(html).not.toMatch(/dag\.svg/);
    expect(css).not.toMatch(/url\([^)]*\.svg[^)]*\)[^;]*no-repeat/);
  });
  it('paints html and body solid black like covex.studio', () => {
    expect(css).toMatch(/html, body \{ background: #000 !important; background-image: none !important; \}/);
  });
  it('draws nothing in body pseudo elements', () => {
    expect(css).toMatch(/body::before, body::after \{ content: none !important;/);
  });
});
