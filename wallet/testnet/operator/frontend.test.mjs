import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import * as rpc from '../../../frontend/src/wallet/testnet/transport.mjs'
import { prepare, sendReviewed } from '../../../frontend/src/wallet/testnet/payment.mjs'

const root = new URL('../../../', import.meta.url)
const route = 'wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json'
const id = 'testnet-14'
const profile = { COVEX_TEST_OPERATOR_TN14: '1', COVEX_TEST_OPERATOR_ROUTE: route }
const from = name => readFileSync(new URL(name, root), 'utf8')

test('a read source cannot start a payment review or remove a local hold', () => {
  assert.deepEqual(rpc.sourceOptions(id, true).map(opt => opt.source), [...rpc.RESOLVERS, route])
  for (const [net, flag] of [['testnet-10', true], [id, false], [id, '1']]) {
    assert.deepEqual(rpc.sourceOptions(net, flag).map(opt => opt.source), rpc.RESOLVERS)
  }
  for (const net of ['testnet-10', id]) {
    assert.equal(rpc.canReviewPayment(net, route), false)
    for (const resolver of rpc.RESOLVERS) assert.equal(rpc.canReviewPayment(net, resolver), true)
  }
  assert.equal(rpc.canReviewPayment('mainnet', rpc.RESOLVERS[0]), false)
  assert.equal(rpc.canReviewPayment(id, ''), false)
  assert.equal(rpc.canReviewPayment(id, route + '?other'), false)
})

test('the isolated reader exposes no submission method and never accepts a transaction pin', async t => {
  const prior = globalThis.WebSocket
  t.after(() => { globalThis.WebSocket = prior })
  const calls = []
  let sockets = 0
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = url
      this.readyState = 1
      sockets++
      setImmediate(() => this.onopen())
    }
    send(text) {
      const request = JSON.parse(text)
      calls.push(request.method)
      const params = request.method === 'getServerInfo' ? { networkId: id, rpcApiVersion: 1,
        serverVersion: '2.3.0-tn14.1', hasUtxoIndex: true, isSynced: true, virtualDaaScore: '234' } :
        { network: id, virtualDaaScore: '234' }
      setImmediate(() => this.onmessage({ data: JSON.stringify({ ...request, params }) }))
    }
    close() { this.readyState = 3 }
    static OPEN = 1
  }
  const opts = { networkId: id, source: route, operatorEnabled: true, signal: new AbortController().signal }
  await rpc.withNode(opts, node => {
    assert.equal(node.readOnly, true)
    assert.equal(typeof node.submit, 'undefined')
  })
  assert.deepEqual(calls, ['getServerInfo', 'getBlockDagInfo'])
  for (const options of [{ networkId: 'testnet-10' }, { pin: route }, { operatorEnabled: false },
    { pin: 'wss://sample-10.kaspa.green/kaspa/testnet-10/wrpc/borsh' }, { source: route + '/' }]) {
    await assert.rejects(() => rpc.withNode({ ...opts, ...options }, () => assert.fail('unexpected grant')))
  }
  assert.equal(sockets, 1)
})

test('read-only funding review is refused before SDK access or any authorization', async () => {
  let touched = 0
  const stop = () => { touched++; throw Error('unexpected access') }
  const sdk = new Proxy({}, { get: stop })
  assert.throws(() => prepare(sdk, { url: route, networkId: id }, '', ''), /read.only/i)
  for (const [node, review] of [[{ url: route }, {}], [{}, { url: route }], [{ readOnly: true }, {}]]) {
    await assert.rejects(() => sendReviewed({ sdk, node, review, useKey: stop, guard: stop, reserve: stop }), /read.only/i)
  }
  assert.equal(touched, 0)
})

test('only a dedicated hosted build with the approved endpoint can opt in', () => {
  for (const [file, env] of [
    ['web', profile], ['extension', profile], ['testnet/operator', {}],
    ['testnet/operator', { COVEX_TEST_OPERATOR_TN14: '1' }], ['testnet/operator', { COVEX_TEST_OPERATOR_ROUTE: route }],
    ...[route + '/', route + '?append', route.replace('-14', '-10'), route.replace('json', 'borsh')].map(url =>
      ['testnet/operator', { ...profile, COVEX_TEST_OPERATOR_ROUTE: url }]),
  ]) {
    const run = spawnSync(process.execPath, ['wallet/' + file + '/build.mjs'], {
      cwd: root, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /operator build/i)
  }
})

test('the edge digest, origin, exact RPC route and policy must agree before the operator build', async t => {
  const copy = mkdtempSync(join(tmpdir(), 'covex-reader-'))
  t.after(() => rmSync(copy, { recursive: true, force: true }))
  mkdirSync(join(copy, 'operator'))
  writeFileSync(join(copy, 'build.mjs'), from('wallet/testnet/build.mjs'))
  const { operatorProfile } = await import(pathToFileURL(join(copy, 'build.mjs')))
  const path = join(copy, 'operator', 'test-wallet.conf.in')
  const baseline = from('wallet/testnet/operator/test-wallet.conf.in')
  writeFileSync(path, baseline)
  assert.equal(operatorProfile(profile).operatorUrl, route)
  for (const [needle, changed] of [[route, ''], ['location = /kaspa/testnet-14/', 'location = /kaspa/testnet-10/'],
    ['127.0.0.1:18944', '127.0.0.1:18214'], ['https://test-wallet.covex.studio', 'https://example.invalid']]) {
    const next = baseline.replace(needle, changed)
    assert.notEqual(next, baseline)
    writeFileSync(path, next)
    assert.throws(() => operatorProfile(profile), /reviewed edge and CSP/)
  }
})

test('approved artifact grants the specific route only in the main hosted document', () => {
  const get = name => from('wallet/testnet/operator/dist/' + name)
  const info = JSON.parse(get('identity.json'))
  assert.equal(info.operator, true)
  assert.equal(info.operatorMode, 'read-only')
  assert.equal(info.operatorUrl, route)
  assert.equal(from('wallet/testnet/operator/test-wallet.conf.in').split(route).length, 2)
  assert.ok(get('index.html').includes(' ' + route + '"'))
  assert.ok(!get('connect.html').includes(route))
  assert.ok(get('connect.html').includes("connect-src 'self'\""))
  assert.ok(get('wallet.mjs').includes('const operatorEnabled = true;'))
  for (const target of ['web','extension']) {
    assert.equal(JSON.parse(from('wallet/' + target + '/dist/identity.json')).operator, false)
  }
})
