// Called only by check-browser.sh inside an isolated Linux network namespace.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'
const require = createRequire(new URL('../../../frontend/package.json', import.meta.url))
const { chromium } = require('playwright')
const origin = 'https://test-wallet.covex.studio'
const endpoint = 'wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json'
const pin = process.argv[2]
assert.match(pin, /^[a-zA-Z0-9+/]{43}=$/)
assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
const errors = [], sockets = [], denied = []
const browser = await chromium.launch({ args: [
  '--host-resolver-rules=MAP test-wallet.covex.studio 127.0.0.1, MAP * ~NOTFOUND',
  '--disable-background-networking', '--no-proxy-server', '--ignore-certificate-errors-spki-list=' + pin,
] })
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 730 }, serviceWorkers: 'block' })
  page.on('pageerror', e => errors.push(e.name))
  page.on('websocket', ws => sockets.push(ws.url()))
  await page.route('**/*', route => {
    const path = new URL(route.request().url())
    if (path.origin !== origin || path.search || route.request().method() !== 'GET') {
      denied.push('unexpected request')
      return route.abort()
    }
    // Serve only the already reviewed transport and its direct dependency in memory.
    // The operator document, its application bundle, the SDK and the RPC route go through nginx.
    if (/^\/_fixture\/(transport|protocol)\.mjs$/.test(path.pathname)) {
      const file = path.pathname.split('/').pop()
      return route.fulfill({ contentType: 'text/javascript', body:
        readFileSync(new URL('../../../frontend/src/wallet/testnet/' + file, import.meta.url)) })
    }
    return route.continue()
  })
  const response = await page.goto(origin + '/')
  assert.equal(response.status(), 200)
  assert.ok(response.headers()['content-security-policy'].includes(' ' + endpoint + ';'))
  const choose = page.getByLabel('Network', { exact: true })
  await choose.waitFor({ timeout: 5000 })
  assert.equal(await choose.inputValue(), '')
  await choose.selectOption('testnet-10')
  assert.doesNotMatch(await page.locator('#network-note').innerText(), /optional Testnet 14/)
  await choose.selectOption('testnet-14')
  assert.match(await page.locator('#network-note').innerText(), /checks balances only/)
  assert.equal(await page.locator('#send').isVisible(), false)
  assert.equal(await page.locator('#account').isVisible(), false)
  assert.equal(sockets.length, 0)
  const result = await page.evaluate(async () => {
    const { withNode, sourceOptions, canReviewPayment, OPERATOR } = await import('/_fixture/transport.mjs')
    const sdk = await import('/sdk.mjs')
    const bytes = await (await fetch('/kaspa.wasm', { credentials: 'omit', redirect: 'error' })).arrayBuffer()
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      v => v.toString(16).padStart(2, '0')).join('')
    if (digest !== '97cbf561d387aad9c9f98a7b64645607f05199c3c814386c9f4c06354b9246b3') throw Error('SDK changed')
    await sdk.default({ module_or_path: bytes })
    const key = new sdk.PublicKey('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
    const address = key.toAddress('testnet-14')
    const fixture = address.toString()
    address.free()
    key.free()
    const sources = (id, enabled) => sourceOptions(id, enabled).filter(o => o.source === OPERATOR).length
    const records = []
    for (let i=0; i<4; i++) {
      let callbacks = 0
      try {
        records.push(await withNode({ networkId: 'testnet-14', source: OPERATOR, operatorEnabled: true,
          signal: AbortSignal.timeout(7000) }, async node => {
          callbacks++
          const { entries, score } = await node.entries(fixture)
          return { callbacks, indexed: entries.length === 1 && entries[0].address === fixture, score: String(score),
            exact: String(entries[0].utxoEntry.amount), readOnly: node.readOnly, submit: typeof node.submit }
        }))
      } catch {
        records.push({ callbacks, unavailable: true })
      }
    }
    return { records, sourceCounts: [sources('testnet-14',true), sources('testnet-10',true), sources('testnet-14',false)],
      canReview: canReviewPayment('testnet-14',OPERATOR), stored: localStorage.length }
  })
  assert.deepEqual(result, { sourceCounts:[1,0,0], canReview:false, stored:0, records:[
    { callbacks:1, indexed:true, score:'2360', exact:'9007199254740993', readOnly:true, submit:'undefined' },
    { callbacks:0, unavailable:true }, { callbacks:0, unavailable:true }, { callbacks:1, unavailable:true },
  ] })
  assert.deepEqual(sockets, Array(4).fill(endpoint))
  assert.deepEqual(errors, [])
  assert.deepEqual(denied, [])
  console.log(JSON.stringify({ engine:'chromium', login:false, synthetic:true, unmodifiedShell:true, sockets:sockets.length, ...result }))
} finally {
  await browser.close()
}
