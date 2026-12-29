// Run from Covex/frontend after npm run build:webwallet. The complete app and
// wallet run on separate intercepted origins. No server, vault, RPC or keys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, firefox, webkit } from 'playwright';
import { rolldown } from 'rolldown';

const walletRoot = new URL('../../../../../wallet/web/dist/', import.meta.url);
const fixture = file => readFileSync(new URL(file, walletRoot), 'utf8');
const app = fixture('app.js');
const boot = app.indexOf('//#region ../wallet/web/app.js');
assert(boot > 0 && app.includes('reviewVersion: 1'), 'Rebuild the hosted wallet first.');
const site = 'http://localhost:5173';
const wallet = 'http://localhost:5000';
const route = site + '/chess/fixture?mode=review#board';
const mockApp = app.slice(0, boot) + `
  window.opener = null;
  document.getElementById('app').dataset.screen = 'wallet';
  window.state = { address:'demo', network:'mainnet', locked:false, hasVault:true };
  window.actionCount = 0;
  window.surface = startConnectSurface({
    refresh() {},
    keyring: {
      getState: async () => ({ ...window.state }),
      isConnected: async origin => origin === '${site}',
      accountsFor: async origin => origin === '${site}' ? [window.state.address] : [],
      signMessage: async () => { window.actionCount++; return 'reviewed'; },
    },
  });
`;
const bundle = await rolldown({input:new URL('../hostedProvider.js', import.meta.url).pathname, platform:'browser', external: [/^@onekeyfe\/kaspa-wasm/]});
const { output } = await bundle.generate({format:'es'});
await bundle.close();
const host = '<!doctype html><button id="review">Review</button><script type="module">' + `
  import { createHostedWalletConnection } from '/provider.js';
  Object.defineProperty(navigator,'standalone',{ value:true });
  localStorage.setItem('covex_hosted_wallet_address', 'demo');
  window.conn = createHostedWalletConnection({ walletOrigin:'${wallet}', walletUrl:'${wallet}/',
    requestTimeoutMs:30000, handshakeTimeoutMs:3000, returnAfterReply:false });
  window.receipts = [];
  document.querySelector('#review').onclick = () => {
    conn.provider.signMessage('isolated consent marker').then(
      result => receipts.push(result),
      error => receipts.push(error.cancelled ? 'cancelled' : 'refused')
    );
  };
` + '</script>';

const engines = {chromium,firefox,webkit};
for (const name of process.argv.length > 2 ? process.argv.slice(2) : ['chromium']) {
  const browser = await engines[name].launch({executablePath:name === 'webkit' ? process.env.WEBKIT_EXECUTABLE_PATH : undefined});
  try {
    const context = await browser.newContext({serviceWorkers:'block', viewport:{width:390,height:844},hasTouch:true});
    context.setDefaultTimeout(5000);
    const issues = [];
    context.on('page', p => p.on('pageerror', () => issues.push('Page exception')));
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      const file = url.pathname.slice(1) || 'index.html';
      const js = body => route.fulfill({ contentType:'text/javascript', body });
      if (url.origin === site && file === 'provider.js') return js(output[0].code);
      if (url.origin === site && url.pathname === '/chess/fixture') return route.fulfill({contentType:'text/html', body:host});
      if (url.origin === wallet && file === 'app.js') return js(mockApp);
      if (url.origin === wallet && file === 'build-info.json' && route.request().method() === 'GET') {
        return route.fulfill({ path:new URL(file, walletRoot).pathname, headers:{'Cache-Control':'no-store'} });
      }
      if (url.origin === wallet && /^(?:index\.html|style\.css|manifest\.webmanifest|(?:fonts|icons)\/[\w.-]+)$/.test(file)) {
        return route.fulfill({path:new URL(file,walletRoot).pathname});
      }
      issues.push('Unexpected request');
      return route.abort();
    });
    const opener = await context.newPage();
    await opener.goto(route);
    const start = () => opener.locator('#review').click();
    const [page] = await Promise.all([opener.waitForEvent('popup'),start()]);
    const approve = page.getByRole('button',{name:'Approve', exact:true});
    const decline = page.getByRole('button',{name:'Decline', exact:true});
    const count = () => page.evaluate(() => window.actionCount);
    const results = async expected => {
      await opener.waitForFunction(n => window.receipts.length === n, expected.length);
      assert.deepEqual(await opener.evaluate(() => window.receipts),expected);
    };
    await approve.waitFor();
    assert.equal(page.url(),wallet + '/');
    assert.equal(opener.url(),route);
    assert(await opener.evaluate(() => {
      const stored = JSON.parse(sessionStorage.getItem('covex.review.v1'));
      return Object.keys(stored).sort().join(',') === 'deadline,digest,id'
        && !JSON.stringify([localStorage,sessionStorage]).includes('isolated consent marker');
    }));
    assert.equal(await count(),0);
    // A duplicated application tab inherits sessionStorage. It must not be
    // able to attach to the original tab's wallet review.
    const [sibling] = await Promise.all([
      opener.waitForEvent('popup'),
      opener.evaluate(() => { window.open(location.href,'_blank'); }),
    ]);
    await sibling.waitForFunction(() => !!window.conn);
    assert(await sibling.evaluate(() => !!sessionStorage.getItem('covex.review.v1')));
    await sibling.locator('#review').click();
    await sibling.waitForFunction(() => window.receipts[0] === 'refused');
    assert.equal(await count(),0);
    await sibling.close();
    await opener.reload();
    await start();
    await opener.waitForSelector('#covex-wallet-approval-overlay');
    assert.equal(context.pages().length,2,'A reload must reattach to the surviving wallet');
    await opener.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
      document.querySelector('#review').click();
    });
    await results(['refused']);
    assert.equal(await page.evaluate(() => surface.pendingList().length),1);
    assert.equal(await count(),0);
    await approve.click();
    await results(['refused','reviewed']);
    assert.equal(await count(),1);
    assert.equal(await opener.evaluate(() => sessionStorage.getItem('covex.review.v1')),null);
    await start();
    await decline.click();
    await results(['refused','reviewed','refused']);
    assert.equal(await count(),1);
    await start();
    await approve.waitFor();
    await opener.evaluate(() => {
      history.replaceState(null,'','/chess/other');
      window.dispatchEvent(new Event('popstate'));
    });
    await results(['refused','reviewed','refused','refused']);
    assert.equal(await count(),1);
    await page.locator('#dapp-request').waitFor({state:'hidden'});
    await start();
    await approve.waitFor();
    await page.reload();
    await page.waitForFunction(() => !!window.surface);
    await opener.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await results(['refused','reviewed','refused','refused','refused']);
    assert.equal(await count(),0);
    await start();
    await approve.waitFor();
    await opener.evaluate(() => conn.cancelSigning());
    await page.locator('#dapp-request').waitFor({state:'hidden'});
    await results(['refused','reviewed','refused','refused','refused','cancelled']);
    await start();
    await approve.waitFor();
    await opener.evaluate(() => {
      const now = Date.now();
      Date.now = () => now + 60000;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await results(['refused','reviewed','refused','refused','refused','cancelled','refused']);
    await page.locator('#dapp-request').waitFor({state:'hidden'});
    assert.equal(await count(),0);
    assert.deepEqual(issues,[]);
    console.log(name, 'standalone mode, detached opener, duplicate tab, site reload, duplicate, cancellation, approval, rejection, route change, wallet reload and suspension passed');
  } finally { await browser.close(); }
}
