// walletRequestTrust.test.js - audit W-03 and W-04 (2026-12-16).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { originTrust, sealLine, SEAL_ALL, SEAL_PARTIAL, SEAL_MISSING } from '../../../../../wallet/web/requestTrust.js';

const CONNECT_JS = readFileSync(fileURLToPath(new URL('../../../../../wallet/web/connect.js', import.meta.url)), 'utf8');

describe('W-03: the Official chip needs a browser-stamped origin', () => {
  it('a listed origin from a link is not Official', () => {
    const t = originTrust('https://covex.studio', 'link', true);
    expect(t.known).toBe(false);
    expect(t.badge).toBe('Opened by link');
    expect(t.note).toMatch(/cannot confirm that this site sent it/);
  });
  it('a listed origin from a MessageEvent is known and carries no badge (the Official tag was removed)', () => {
    expect(originTrust('https://covex.studio', 'message', true)).toMatchObject({ known: true, badge: '' });
  });
  it('no wallet card text says Official', () => {
    for (const via of ['message', 'link']) {
      for (const listed of [true, false]) {
        expect(originTrust('https://covex.studio', via, listed).badge).not.toBe('Official');
      }
    }
    expect(CONNECT_JS).toMatch(/if \(trust\.badge\) \{/);
  });
  it('an unlisted origin is Not Covex either way', () => {
    expect(originTrust('https://evil.example', 'message', false)).toMatchObject({ known: false, badge: 'Not Covex' });
    expect(originTrust('https://evil.example', 'link', false)).toMatchObject({ known: false, badge: 'Not Covex' });
  });
  it('connect.js marks URL fragment requests as link and reads the chip from originTrust', () => {
    expect(CONNECT_JS).toMatch(/handleRequest\(urlRequest\.type, urlRequest\.payload, requestFlow\.params\.siteOrigin, \{ via: 'link' \}\)/);
    expect(CONNECT_JS).toMatch(/originTrust\(item\.origin, item\.via,/);
    expect(CONNECT_JS).toMatch(/handleRequest\(PAGE_MESSAGES\.REQUEST_ACCOUNTS, \{\}, siteOrigin, \{ via: 'link' \}\)/);
  });
});

describe('W-04: no full seal sentence without a review', () => {
  it('a missing review turns Approve off and never claims a full seal', () => {
    const s = sealLine(null);
    expect(s.approve).toBe(false);
    expect(s.text).toBe(SEAL_MISSING);
    expect(s.text).not.toBe(SEAL_ALL);
  });
  it('a review that seals everything keeps the full sentence, a partial one the cautious sentence', () => {
    expect(sealLine({ sealsAll: true })).toEqual({ approve: true, text: SEAL_ALL });
    expect(sealLine({ sealsAll: false })).toEqual({ approve: true, text: SEAL_PARTIAL });
  });
  it('connect.js no longer gives a null review the full seal and disables Approve', () => {
    expect(CONNECT_JS).not.toMatch(/!review \|\| review\.sealsAll/);
    expect(CONNECT_JS).toMatch(/const seal = sealLine\(review\);[\s\S]{0,400}approve\.disabled = true;/);
  });
  it('the copy has no dashes or the banned word', () => {
    for (const s of [SEAL_ALL, SEAL_PARTIAL, SEAL_MISSING, originTrust('x', 'link', true).note]) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s.toLowerCase()).not.toContain('template');
    }
  });
});

const APP_JS = readFileSync(fileURLToPath(new URL('../../../../../wallet/web/app.js', import.meta.url)), 'utf8');
describe('setup heading follows the tab (wallet audit 2026-12-16)', () => {
  it('Restore existing is headed Restore wallet', () => {
    expect(APP_JS).toMatch(/heading\.textContent = create \? 'New wallet' : 'Restore wallet'/);
  });
});
