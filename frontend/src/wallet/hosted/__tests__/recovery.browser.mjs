// Run from frontend after npm run build:webwallet. The built wallet surface
// runs with a synthetic account, no signer, no network and an intercepted index.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { makeHostedRequest } from '../protocol.js';
import { PAGE_MESSAGES } from '../../ext/messages.js';
import { transactionIdFor } from '../../core/broadcast.js';

const root = resolve(process.env.WALLET_DIST || '../wallet/web/dist');
const site = 'http://localhost:5000';
const caller = 'http://localhost:5173';
const source = readFileSync(resolve(root,'app.js'),'utf8');
const boot = source.indexOf('//#region ../wallet/web/app.js');
assert(boot > 0, 'Rebuild the hosted wallet first.');
const account = 'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
const sender = '11'.repeat(32);
const restTransaction = {transaction:{version:0,
  inputs:[{previousOutpoint:{transactionId:sender,index:3},sequence:0}],
  outputs:[{amount:'9000000',scriptPublicKey:{version:0,scriptPublicKey:'51'}}],
}};
const txid = transactionIdFor(restTransaction);
const operation = {
  id:'fixture',txid,state:'unknown',createdAt:1000,updatedAt:1001,restTransaction,
  intent:{origin:site,fromAddress:account,sompi:'9000000',
    toAddress:'kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf'},
};
const script = source.slice(0,boot) + `
  if (!localStorage.getItem('covex.hostedSendJournal.v1')) {
    localStorage.setItem('covex.hostedSendJournal.v1', JSON.stringify(${JSON.stringify({version:2,operations:[operation]})}));
  }
  window.state = { address:'${account}', network:'mainnet', locked:false, hasVault:true };
  document.getElementById('app').dataset.screen = 'wallet';
  window.surface = startConnectSurface({
    refresh() {},
    keyring: {
      getState: async () => ({ ...window.state }),
      isConnected: async origin => origin === '${caller}' && !!window.connected,
      accountsFor: async origin => origin === '${caller}' && window.connected ? [window.state.address] : [],
    },
  });
  window.surface.setReceiptAccount?.(window.state);
  window.fixtureChain = createPendingChain({storage:localStorage, locks:navigator.locks, now:() => window.clock, requireDurable:true});
`;
const engines = {chromium,firefox,webkit};
for (const name of process.argv.length > 2 ? process.argv.slice(2) : ['chromium']) {
  const browser = await engines[name].launch({executablePath:name === 'webkit' ? process.env.WEBKIT_EXECUTABLE_PATH : undefined});
  try {
    const context = await browser.newContext({serviceWorkers:'block', viewport:{width:390,height:844},hasTouch:true});
    context.setDefaultTimeout(5000);
    const issues = [];
    let checks = 0;
    let previews = 0;
    context.on('page', p => p.on('pageerror', err => issues.push(err.message)));
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      const file = url.pathname.slice(1) || 'index.html';
      if (route.request().method() === 'GET') {
        if (url.origin === caller && file === 'index.html') {
          return route.fulfill({ contentType:'text/html',body:'<!doctype html><button>Open</button>' });
        }
        if (url.origin === site && file === 'api/address/' + encodeURIComponent(account) + '/utxos') {
          previews++;
          return route.fulfill({json:[]});
        }
        if (url.origin === site && file === 'app.js') return route.fulfill({ contentType:'text/javascript',body:script });
        if (url.origin === site && /^(?:index\.html|style\.css|manifest\.webmanifest|(?:fonts|icons)\/[\w.-]+)$/.test(file)) {
          return route.fulfill({path:resolve(root,file)});
        }
        if (url.origin === 'https://api.kaspa.org' && file === 'transactions/' + txid) {
          checks++;
          const headers = await route.request().allHeaders();
          if (headers.cookie || headers.authorization || headers.referer) issues.push('Private lookup header');
          const body=JSON.stringify({transaction_id:txid,is_accepted:true,
            inputs:[{previous_outpoint_hash:sender,previous_outpoint_index:checks === 1 ? 2 : 3}]});
          return route.fulfill({contentType:'application/json',
            body:checks === 2 ? body.replace('{','{"is_accepted":false,') : body});
        }
      }
      issues.push('Unexpected request');
      return route.abort();
    });
    const page = await context.newPage();
    await page.goto(site);
    const panel = page.locator('#transaction-recovery');
    await panel.getByText('Payment result unknown').waitFor();
    assert.equal(checks,0);
    for (const [width,height] of [[320,700],[375,800],[390,844],[600,900],[601,900],[768,1024],[844,390],[1024,768],[1440,900],[1920,1080]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(() => document.fonts.ready);
      // Under CSS zoom WebKit rounds scrollWidth up and clientWidth down even
      // for an empty box. Check every rendered element and text fragment.
      const overflow = await panel.evaluate(panel => {
        const bounds = panel.getBoundingClientRect();
        const errors = [];
        if (bounds.left < 0 || bounds.right > innerWidth) errors.push('viewport');
        const walker = document.createTreeWalker(panel, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = node.nodeType === Node.ELEMENT_NODE ? node.getClientRects() : range.getClientRects();
          for (const rect of rects) {
            if (rect.width && (rect.left < bounds.left || rect.right > bounds.right)) errors.push(node.nodeName);
          }
        }
        return errors;
      });
      assert.deepEqual(overflow, [], 'horizontal overflow at ' + width + ' ' + JSON.stringify(overflow));
      if (process.env.WALLET_SHOTS) {
        await panel.screenshot({path:resolve(process.env.WALLET_SHOTS,name+'-'+width+'.png')});
      }
    }
    const check = panel.getByRole('button',{name:'Check transaction',exact:true});
    assert.equal(await check.count(),1,'Unknown receipts need an exact check action');
    assert.equal(await panel.getByRole('button',{name:/clear/i}).count(),0);
    await check.focus();
    await page.keyboard.press('Enter');
    await panel.getByText(/still unresolved/i).waitFor();
    assert.equal(checks,1);
    await page.reload();
    await panel.getByText('Payment result unknown').waitFor();
    await page.evaluate(() => {
      const current = window.state;
      window.state = {...current,address:'signing-address',kip22Address:current.address};
      window.surface.setReceiptAccount(window.state);
    });
    assert.equal(await check.count(),1,'KIP-22 receipts must remain accessible to the signing account');
    await check.click();
    await panel.getByText(/still unresolved/i).waitFor();
    assert.equal(checks,2,'Duplicate JSON keys cannot establish acceptance');
    assert.equal(await panel.getByRole('button',{name:/clear/i}).count(),0);
    await check.click();
    await panel.getByText('Payment accepted').waitFor();
    assert.equal(checks,3);
    await page.evaluate(() => window.surface.setReceiptAccount({locked:true}));
    assert.equal(await panel.getByText(txid).count(),0);
    await page.evaluate(() => window.surface.setReceiptAccount({...window.state,address:'different',kip22Address:null}));
    assert.equal(await panel.getByText(txid).count(),0);
    await page.evaluate(() => window.surface.setReceiptAccount({...window.state, network:'different'}));
    assert.equal(await panel.getByText(txid).count(),0);
    await page.evaluate(() => window.surface.setReceiptAccount({...window.state,hasVault:false}));
    assert.equal(await panel.getByText(txid).count(),0);
    await page.evaluate(() => window.surface.setReceiptAccount({...window.state,locked:undefined}));
    assert.equal(await panel.getByText(txid).count(),0);
    await page.evaluate(() => window.surface.setReceiptAccount(window.state));
    await panel.getByRole('button',{name:'Clear receipt'}).click();
    await panel.waitFor({state:'hidden'});

    const sibling = await context.newPage();
    await sibling.goto(site);
    const submit = p => p.evaluate(async () => {
      window.clock = 100;
      const tx = {inputs:[{previousOutpoint:{transactionId:'aa'.repeat(32),index:5}}],outputs:[]};
      window.calls = 0;
      try {
        await window.fixtureChain.submit('bb'.repeat(32),tx,async () => {
          window.calls++;
          throw Object.assign(new Error('synthetic timeout'),{outcomeUnknown:true});
        }, window.state.kip22Address || window.state.address);
      } catch { return window.calls; }
      return -1;
    });
    const attempts = await Promise.all([submit(page),submit(sibling)]);
    assert.equal(attempts[0]+attempts[1],1);
    await sibling.reload();
    assert.deepEqual(await sibling.evaluate(other => {
      window.clock = 24 * 3600000;
      const ids = address => window.fixtureChain.unresolved(address).map(row => row.id);
      return [ids(window.state.address),ids(other),ids(null)];
    }, operation.intent.toAddress), [['bb'.repeat(32)],[],[]]);
    // A site may retry an accepted payment while another tab replaces the
    // vault. Changing the keyring before the storage event reaches this page
    // must not let the new account erase the old account's receipt.
    assert.equal(previews,0);
    const opener = await context.newPage();
    await opener.goto(caller);
    await opener.evaluate(target => {
      document.querySelector('button').onclick = () => { window.peer = window.open(target); };
    },site);
    const [retry] = await Promise.all([opener.waitForEvent('popup'),opener.locator('button').click()]);
    await retry.waitForFunction(() => !!window.surface);
    await retry.evaluate(async record => {
      window.connected = true;
      localStorage.setItem('covex.hostedSendJournal.v1', JSON.stringify({version:2,operations:[record]}));
      await window.surface.transactionJournal.sync();
    },{...operation,state:'accepted',intent:{...operation.intent,origin:caller}});
    const {toAddress,sompi} = operation.intent;
    const message = makeHostedRequest(PAGE_MESSAGES.SEND_KASPA,{toAddress,sompi},'receipt-retry');
    await opener.evaluate(({message,site}) => window.peer.postMessage(message,site),{message,site});
    const rebuild = retry.getByRole('button',{name:'Clear receipt and review new payment',exact:true});
    await rebuild.waitFor();
    const records = () => retry.evaluate(() => JSON.parse(localStorage.getItem('covex.hostedSendJournal.v1')).operations.map(r=>r.txid));
    for (const change of [{address:toAddress},{network:'testnet-12'},{locked:true},{hasVault:false}]) {
      await retry.evaluate(change => Object.assign(window.state,change),change);
      await rebuild.click();
      await retry.waitForFunction(() => !document.querySelector('.receipt-choice')?.disabled);
      assert.deepEqual(await records(),[txid],'A stale review must preserve the prior receipt');
      assert.equal(previews,0);
      await retry.evaluate(address => Object.assign(window.state,{address,network:'mainnet',locked:false,hasVault:true}),account);
    }
    await retry.evaluate(() => { window.connected = false; });
    await rebuild.click();
    await retry.getByRole('alert').filter({hasText:/connection changed/}).waitFor();
    assert.deepEqual(await records(),[txid],'A disconnected site cannot clear a retained receipt');
    assert.equal(previews,0);
    await retry.evaluate(() => { window.connected = true; });
    await rebuild.click();
    await rebuild.waitFor({state:'detached'});
    assert.deepEqual(await records(),[],'The connected original account may clear its receipt');
    await retry.getByText(/could not build a complete send review/i).waitFor();
    assert.equal(previews,1,'Clearing a receipt starts a new review only');
    assert.equal(checks,3);
    await retry.close();
    assert.deepEqual(issues,[]);
    console.log(name, '10 widths, private lookup, conflicting input, duplicate JSON then exact lookup, wallet switch, clear receipt, stale retry across wallet, lock and network changes, two tabs, account-scoped reload after 24 hours passed');
  } finally { await browser.close(); }
}
