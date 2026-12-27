import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { hostedWalletWindowFeatures } from '../hostedProvider.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WEB = path.resolve(HERE, '../../../../../wallet/web');

describe('Run 2 Wallet fixes (23 Dec)', () => {
  it('7a. desktop wallet approvals open as a focused sized popup window', () => {
    const desktopWin = {
      navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0', maxTouchPoints: 0 },
      screenX: 0, screenY: 0, outerWidth: 1440, outerHeight: 900,
      matchMedia: () => ({ matches: false }),
    };
    const features = hostedWalletWindowFeatures(desktopWin);
    expect(features).toContain('popup=yes');
    expect(features).toContain('width=440');
    expect(features).toContain('height=860');
    expect(features).toContain('left=');
    expect(features).toContain('top=');
    expect(features).toContain('resizable=yes');
  });

  it('7b. old Transaction recovery receipts never sit under an active signing request', () => {
    const connect = readFileSync(path.join(WEB, 'connect.js'), 'utf8');
    const style = readFileSync(path.join(WEB, 'style.css'), 'utf8');
    expect(connect).toContain("document.body.classList.contains('approval-open')");
    expect(connect).toContain('if (approvalOpen || (!lockedNotice && journalStatus.available && shownOperations.length === 0))');
    expect(style).toContain('body.approval-open .transaction-recovery, body.approval-open #transaction-recovery { display: none !important; }');
  });
});
