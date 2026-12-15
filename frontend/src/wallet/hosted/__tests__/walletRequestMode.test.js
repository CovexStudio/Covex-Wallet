// walletRequestMode.test.js - the wallet page when a site sent the person here for one request:
// it closes itself after the answer, or sends the tab back with the answer in the fragment.
import { describe, it, expect } from 'vitest';
import {
  CLOSE_CHECK_MS, CLOSE_DELAY_MS, FOLLOW_UP_WAIT_MS, IDLE_EXIT_MS, REDIRECT_DELAY_MS, REQUEST_CLASS,
  createRequestFlow, markRequestModeEarly,
} from '../../../../../wallet/web/requestMode.js';
import { parseReturnHash } from '../returnUrl.js';

const ALLOW = ['https://covex.studio', 'https://www.covex.studio'];
const NONCE = 'd'.repeat(32);
const ADDR = `kaspa:q${'p'.repeat(60)}`;
const RETURN = 'https://covex.studio/c/chess?tab=2#board';

function fakeWin(search, { closeWorks = true } = {}) {
  const classes = new Set();
  const els = { 'request-splash-title': { textContent: '' }, 'request-splash-text': { textContent: '' } };
  const win = {
    closed: false,
    closeCalls: 0,
    replaced: [],
    location: { search, replace: (u) => win.replaced.push(u) },
    close() { win.closeCalls += 1; if (closeWorks) win.closed = true; },
    document: {
      body: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) } },
      getElementById: (id) => els[id] || null,
    },
    els,
    classes,
  };
  return win;
}

function clock() {
  const q = [];
  return {
    schedule: (fn, ms) => { q.push({ fn, ms }); },
    run() { while (q.length) q.shift().fn(); },
    pending: () => q.map((x) => x.ms),
  };
}

const popupSearch = `?covexReq=popup&covexReturn=${encodeURIComponent(RETURN)}`;
const redirectSearch = `?covexReq=redirect&covexReturn=${encodeURIComponent(RETURN)}&covexNonce=${NONCE}`;

describe('an ordinary visit', () => {
  it('is not request mode and clears any early mark', () => {
    const win = fakeWin('');
    win.classes.add(REQUEST_CLASS);
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW });
    expect(flow.active).toBe(false);
    expect(win.classes.has(REQUEST_CLASS)).toBe(false);
  });
  it('a framed wallet never serves a request', () => {
    const flow = createRequestFlow({ win: fakeWin(popupSearch), allowedOrigins: ALLOW, embedded: true });
    expect(flow.active).toBe(false);
  });
  it('the early mark only follows a real request parameter', () => {
    const a = fakeWin('?covexReq=popup'); markRequestModeEarly(a); expect(a.classes.has(REQUEST_CLASS)).toBe(true);
    const b = fakeWin('?covexReq=nope'); markRequestModeEarly(b); expect(b.classes.has(REQUEST_CLASS)).toBe(false);
    const c = fakeWin(''); markRequestModeEarly(c); expect(c.classes.has(REQUEST_CLASS)).toBe(false);
  });
});

describe('popup mode', () => {
  it('a payment asked for right after the connect keeps the window open until it is answered', () => {
    const win = fakeWin(popupSearch); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.noteActivity();
    flow.finish({ status: 'ok', address: ADDR });
    expect(flow.holdOpen()).toBe(true);
    t.run();
    expect(win.closeCalls).toBe(0);
    expect(win.replaced).toEqual([]);
    expect(flow.followUpDone({ pending: 1 })).toBe(false);
    expect(flow.followUpDone({ pending: 0 })).toBe(true);
    expect(t.pending()).toEqual([CLOSE_DELAY_MS]);
    t.run();
    expect(win.closeCalls).toBe(1);
  });
  it('a redirect trip is never held open', () => {
    const flow = createRequestFlow({ win: fakeWin(redirectSearch), allowedOrigins: ALLOW, schedule: clock().schedule });
    expect(flow.holdOpen()).toBe(false);
  });

  it('closes itself after an approve, once the answer has had time to leave', () => {
    const win = fakeWin(popupSearch); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.noteActivity();
    expect(flow.finish({ status: 'ok', address: ADDR })).toBe(true);
    expect(win.els['request-splash-title'].textContent).toBe('Connected');
    expect(win.closeCalls).toBe(0);
    expect(t.pending()).toEqual([IDLE_EXIT_MS, FOLLOW_UP_WAIT_MS]);
    t.run();
    expect(win.closeCalls).toBe(1);
    expect(win.replaced).toEqual([]);
  });

  it('a decline also closes it', () => {
    const win = fakeWin(popupSearch); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.finish({ status: 'no' });
    expect(win.els['request-splash-title'].textContent).toBe('Not connected');
    t.run();
    expect(win.closeCalls).toBe(1);
  });

  it('if the browser refuses to close, it goes back to the page the person came from', () => {
    const win = fakeWin(popupSearch, { closeWorks: false }); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.finish({ status: 'ok', address: ADDR });
    t.run();
    expect(win.closeCalls).toBe(1);
    expect(win.replaced).toEqual([RETURN]);
  });

  it('with no valid return page and no close, it becomes the ordinary wallet', () => {
    const win = fakeWin('?covexReq=popup', { closeWorks: false }); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.finish({ status: 'ok', address: ADDR });
    t.run();
    expect(win.replaced).toEqual([]);
    expect(win.classes.has(REQUEST_CLASS)).toBe(false);
  });

  it('never sends the window to an origin outside the allowlist', () => {
    const win = fakeWin(`?covexReq=popup&covexReturn=${encodeURIComponent('https://evil.example/')}`, { closeWorks: false });
    const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.finish({ status: 'ok', address: ADDR });
    t.run();
    expect(win.replaced).toEqual([]);
  });

  it('turns into the ordinary wallet if no site ever talks to it', () => {
    const win = fakeWin(popupSearch); const t = clock();
    createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    expect(win.classes.has(REQUEST_CLASS)).toBe(true);
    t.run();
    expect(win.classes.has(REQUEST_CLASS)).toBe(false);
  });

  it('runs once', () => {
    const win = fakeWin(popupSearch); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.noteActivity();
    expect(flow.finish({ status: 'ok', address: ADDR })).toBe(true);
    expect(flow.finish({ status: 'no' })).toBe(false);
    t.run();
    expect(win.closeCalls).toBe(1);
  });
});

describe('redirect mode (same tab)', () => {
  it('sends the tab back to the exact page with the approved address and the nonce', () => {
    const win = fakeWin(redirectSearch); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    expect(flow.mode).toBe('redirect');
    expect(flow.params.siteOrigin).toBe('https://covex.studio');
    flow.finish({ status: 'ok', address: ADDR });
    expect(t.pending()).toEqual([REDIRECT_DELAY_MS]);
    t.run();
    const target = new URL(win.replaced[0]);
    expect(target.origin + target.pathname + target.search).toBe('https://covex.studio/c/chess?tab=2');
    expect(parseReturnHash(target.hash)).toEqual({ status: 'ok', nonce: NONCE, address: ADDR });
    expect(win.closeCalls).toBe(0);
  });

  it('a cancel returns too, with a decline', () => {
    const win = fakeWin(redirectSearch); const t = clock();
    const flow = createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    flow.finish({ status: 'no' });
    t.run();
    expect(parseReturnHash(new URL(win.replaced[0]).hash)).toEqual({ status: 'no', nonce: NONCE, address: null });
  });

  it('is not served without a valid return page and nonce', () => {
    expect(createRequestFlow({ win: fakeWin(redirectSearch.replace(NONCE, 'x')), allowedOrigins: ALLOW }).active).toBe(false);
    expect(createRequestFlow({
      win: fakeWin(`?covexReq=redirect&covexReturn=${encodeURIComponent('https://evil.example/')}&covexNonce=${NONCE}`),
      allowedOrigins: ALLOW,
    }).active).toBe(false);
  });

  it('has no idle exit: the approval is parked in the wallet until the person answers', () => {
    const win = fakeWin(redirectSearch); const t = clock();
    createRequestFlow({ win, allowedOrigins: ALLOW, schedule: t.schedule });
    expect(t.pending()).toEqual([]);
  });
});
