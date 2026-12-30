import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync as file } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP, WALLET, NETWORKS, account, capabilities, connectNetwork, popupHandshake,
  popupRequest, isAccount, TIMEOUT } from '../../frontend/src/wallet/testnet/protocol.mjs'
import { installWorker, isCommand } from '../../frontend/src/wallet/testnet/extension.mjs'
import { OPERATOR, RESOLVERS, jsonCallData, nodeUrl, resolverUrl, resolveNode, verifyNode, withNode } from '../../frontend/src/wallet/testnet/transport.mjs'
import { asWire, amountSompi, checkReview, display, prepare, publicScript, readBalance, sendReviewed, REVIEW_TTL } from '../../frontend/src/wallet/testnet/payment.mjs'
import { checkedBackup, holdKey, persist, readPending, recordKey } from '../../frontend/src/wallet/testnet/vault.mjs'
import * as sdk from '../web/dist/sdk.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (target, path) => file(join(root, target, 'dist', path))
const sha = data => createHash('sha256').update(data).digest('hex')
const [ten, fourteen] = NETWORKS
const id = 'ab'.repeat(16)
const node = 'wss://sample-10.kaspa.green/kaspa/testnet-10/wrpc/borsh'
sdk.initSync({ module: read('web', 'kaspa.wasm') })
// Public SEC test vectors. No secrets or signing in this suite.
const points = ['0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5']
function address(n, i = 0) {
  const pk = new sdk.PublicKey(points[i])
  const a = pk.toAddress(n)
  try { return a.toString() } finally { a.free(); pk.free() }
}
const from = address(ten), to = address(ten, 1)
const mockStatus = n => ({ networkId: n, serverVersion: '2.1.0', rpcApiVersion: 1, isSynced: true,
  hasUtxoIndex: true, virtualDaaScore: 11000n })
const mockDag = n => ({ network: n, virtualDaaScore: 11001n })
function entry(n, i = 0) {
  return { address: from, outpoint: { transactionId: 'aa'.repeat(32), index: i },
    utxoEntry: { scriptPublicKey: '0000' + publicScript(sdk, n, from), amount: 1000000000n,
      isCoinbase: false, blockDaaScore: 1n, covenantId: null } }
}
function mockNode(n, entries = [entry(n)]) {
  // Both unsigned payment fixtures model the public Borsh path. The optional JSON path is read-only.
  return { url: nodeUrl(n === ten ? node : node.replaceAll('-10', '-14'), n), networkId: n,
    entries: async () => ({ score: 11001n, entries }), recheck: async () => {} }
}

test('build roots contain only test wallet output, locked library and isolated host permissions', () => {
  assert.equal(sdk.version(), '0.15.2')
  for (const target of ['web', 'extension']) {
    const identity = JSON.parse(read(target, 'identity.json'))
    assert.deepEqual(identity.networks, NETWORKS)
    // Rolldown's module labels must not reveal the physical tooling checkout.
    const labels = String(read(target, 'wallet.mjs')).split('\n')
      .filter(line => line.startsWith('//#region ') && line.includes('node_modules/'))
    assert.ok(labels.length > 0, 'Expected bundled dependency labels')
    assert.ok(labels.every(line => line.startsWith('//#region frontend/node_modules/')),
      'Dependency labels must be relative to the wallet frontend')
    for (const [name, digest] of Object.entries(identity.sha256)) assert.equal(sha(read(target, name)), digest)
    assert.equal(identity.sha256['kaspa.wasm'], '97cbf561d387aad9c9f98a7b64645607f05199c3c814386c9f4c06354b9246b3')
    assert.ok(!/\beval\(|new Function\(|require\(/.test(read(target, 'sdk.mjs')))
    assert.ok(!/https:\/\/(api.kaspa.org|wallet.covex.studio|covex.studio)\b/.test(read(target, 'wallet.mjs')))
    assert.ok(String(read(target, 'connect.html')).includes("script-src 'self' 'wasm-unsafe-eval'"))
  }
  const manifest = JSON.parse(read('extension', 'manifest.json'))
  assert.deepEqual(manifest.host_permissions, RESOLVERS.map(a => a + '/*'))
  assert.deepEqual(manifest.permissions, ['storage'])
  assert.equal(manifest.content_scripts.length, 2)
  for (const script of manifest.content_scripts) {
    assert.deepEqual(script.matches, [APP + '/*'])
    assert.equal(script.all_frames, false)
  }
  assert.equal(manifest.externally_connectable, undefined)
  assert.equal(manifest.web_accessible_resources, undefined)
})

test('no account or network assumed and no signer or payment bridge', () => {
  assert.deepEqual(capabilities(), { schema: 'covex.test-wallet.v1', networks: [...NETWORKS], activeNetwork: null,
    methods: ['connect', 'getSession', 'disconnect'], canSign: false, canBroadcast: false })
  for (const options of [{}, null, { networkId: 'mainnet' }, { networkId: 'testnet' }, { networkId: ten, url: node }]) {
    assert.throws(() => connectNetwork(options))
  }
  assert.equal(isCommand({ schema: 'covex.test-wallet.bridge.v1', method: 'sign', id }), false)
  assert.equal(isCommand({ schema: 'covex.test-wallet.bridge.v1', method: 'getSession', id, payload: 0 }), false)
})

for (const n of NETWORKS) {
  test(n + ' binds accounts to a single explicit network and positive epoch', () => {
    const a = account(n, address(n), 1)
    assert.ok(isAccount(a, n))
    assert.ok(!isAccount(a, n === ten ? fourteen : ten))
    assert.ok(!isAccount({ ...a, permissions: ['sign'] }, n))
    assert.throws(() => account(n, from, 0))
    assert.throws(() => account(n, address('mainnet'), 1))
    assert.throws(() => publicScript(sdk, n, address('mainnet')))
    assert.throws(() => publicScript(sdk, n, from.slice(0, -1) + '!'))
  })
  test(n + ' explicit opt-in popup validates origin, source, challenge and exact envelope once', () => {
    let calls = 0, send, clock = 0
    const events = {}, out = []
    const opener = { closed: false, postMessage: (d, origin) => { assert.equal(origin, APP); out.push(d) } }
    const w = { opener, top: null, location: { origin: WALLET, pathname: '/connect.html', hash: '#v1:' + n + ':' + id },
      history: { replaceState() {} }, setTimeout() {}, clearTimeout() {},
      addEventListener(type, cb) { events[type] = cb }, removeEventListener(type) { delete events[type] } }
    w.top = w
    popupHandshake(w, (networkId, reply) => { assert.equal(networkId, n); calls++; send = reply }, () => clock)
    assert.deepEqual(out[0], { schema: 'covex.test-wallet.ready.v1', networkId: n, nonce: id })
    const d = { schema: 'covex.test-wallet.request.v1', networkId: n, nonce: id }
    const ev = { origin: APP, source: opener, data: d }
    for (const change of [{ origin: WALLET }, { source: {} }, { data: { ...d, networkId: 'testnet' } },
      { data: { ...d, nonce: '0'.repeat(32) } }, { data: { ...d, redirect: true } }]) events.message({ ...ev, ...change })
    assert.equal(calls, 0)
    events.message(ev)
    events.message(ev)
    assert.equal(calls, 1)
    const result = account(n, from, 9)
    if (n === fourteen) clock = TIMEOUT
    send(result)
    send(result)
    assert.equal(out.length, 2)
    assert.equal(out[1].session, n === fourteen ? null : result)
    assert.equal(events.message, undefined)
  })
  test(n + ' unsigned native SDK v0 exact amount, fee, change, ordered outpoints and storage mass', async () => {
    const balance = await readBalance(sdk, mockNode(n, [entry(n, 5), entry(n, 1)]), n, from)
    const { transaction, review } = prepare(sdk, balance, to, '15.00000001')
    try {
      assert.equal(balance.amount, 2000000000n)
      assert.equal(review.inputs.length, 2)
      assert.equal(review.inputs[0].index, 1)
      assert.equal(review.version, 0)
      assert.equal(review.networkId, n)
      assert.equal(1500000001n + BigInt(review.change) + BigInt(review.fee), balance.amount)
      assert.ok(BigInt(review.fee) > 0n && BigInt(review.storageMass) > 0n)
      const raw = transaction.serializeToSafeJSON()
      const wire = asWire(review, raw, false)
      assert.deepEqual(wire.inputs.map(i => i.sequence), [0, 1])
      assert.equal(wire.outputs[0].value, 1500000001)
      assert.equal(wire.mass, Number(review.storageMass))
      for (const mutate of [t => t.inputs.reverse(), t => t.outputs.reverse(), t => { t.version = 1 },
        t => { t.mass = '0' }, t => { t.inputs[0].sequence = '1' }, t => { t.inputs[0].utxo.amount = '0' },
        t => { t.outputs[0].value = '0' }]) {
        const data = JSON.parse(raw)
        mutate(data)
        assert.throws(() => asWire(review, JSON.stringify(data), false))
      }
      assert.throws(() => asWire(review, raw, true))
      checkReview(review, review, 2000, 2001)
      assert.throws(() => checkReview(review, review, 2000, 1999))
      assert.throws(() => checkReview(review, review, 2000, 2000 + REVIEW_TTL))
      assert.throws(() => checkReview(review, { ...review, url: 'changed' }, 2000, 2001))
    } finally { transaction.free() }
  })
  test(n + ' mismatched, expired or changed inputs stop before key access or submission', async () => {
    const original = await readBalance(sdk, mockNode(n), n, from)
    const { transaction, review } = prepare(sdk, original, to, '2')
    transaction.free()
    let keys = 0, submissions = 0
    for (const [source, started] of [[mockNode(n, [entry(n, 99)]), Date.now()], [mockNode(n), 1],
      [mockNode(n === ten ? fourteen : ten), Date.now()], [mockNode(n, []), Date.now()]]) {
      source.submit = () => { submissions++ }
      await assert.rejects(() => sendReviewed({ sdk, node: source, review, started, useKey: () => { keys++ }, guard() {} }))
    }
    assert.equal(keys + submissions, 0)
  })
  test(n + ' hard refusal of immature, repeated, misaddressed and bound coins', async () => {
    const a = entry(n)
    await assert.rejects(() => readBalance(sdk, mockNode(n, [a, a]), n, from))
    await assert.rejects(() => readBalance(sdk, mockNode(n, [{ ...a, address: to }]), n, from))
    for (const data of [{ covenantId: 'ff'.repeat(32) }, { isCoinbase: true, blockDaaScore: 10988n }, { blockDaaScore: 11000n }]) {
      const result = await readBalance(sdk, mockNode(n, [{ ...a, utxoEntry: { ...a.utxoEntry, ...data } }]), n, from)
      assert.equal(result.available, 0n)
      assert.equal(result.amount, a.utxoEntry.amount)
      assert.throws(() => prepare(sdk, result, to, '1'))
    }
    const live = await readBalance(sdk, mockNode(n), n, from)
    assert.throws(() => prepare(sdk, live, to, '0.00000001'))
    assert.throws(() => prepare(sdk, live, from, '1'))
  })
}

test('strict popup fragment and exact ordinary amounts', () => {
  for (const value of ['#v1:mainnet:' + id, '#v1:' + ten + ':' + id + '?', '#v1:' + ten + ':', '']) {
    assert.throws(() => popupRequest(value))
  }
  assert.equal(amountSompi('0.00000001'), 1n)
  assert.equal(display(100000001n), '1.00000001 test KAS')
  for (const x of ['1e4', '+1', '00', ' 2', '1.', '0', '-0.5', '0.000000001', '21000000001', 1]) {
    assert.throws(() => amountSompi(x))
  }
})
test('approved v2 routes, secure hostname suffix and exact network only', async () => {
  assert.equal(nodeUrl(node, ten), node)
  for (const candidate of [node.replace('wss:', 'ws:'), node.replace('sample', 'other@sample'),
    node.replace('green', 'green.invalid'), node.replace('-10.', '-14.'), node.replace('testnet-10', fourteen),
    node + '#url', node + '?target=x', node.replace('green', 'green:9999'), node.replace('borsh', 'json')]) {
    assert.throws(() => nodeUrl(candidate, ten))
  }
  const url = resolverUrl(ten, RESOLVERS[0])
  assert.ok(url.endsWith('/v2/kaspa/testnet-10/tls/wrpc/borsh'))
  assert.throws(() => resolverUrl('mainnet', RESOLVERS[0]))
  const mock = async (target, settings) => {
    assert.equal(target, url)
    assert.equal(settings.credentials, 'omit')
    assert.equal(settings.redirect, 'error')
    const response = Response.json({ url: node, uid: 'synthetic' })
    Object.defineProperty(response, 'url', { value: url })
    return response
  }
  assert.equal(await resolveNode(ten, RESOLVERS[0], new AbortController().signal, mock), node)
})
test('operator is off by default and cannot be selected on Testnet 10', async () => {
  let visits = 0
  for (const [networkId, operatorEnabled] of [[ten, true], [fourteen, false]]) {
    await assert.rejects(() => withNode({ sdk, networkId, source: OPERATOR, operatorEnabled }, () => { visits++ }))
  }
  assert.equal(visits, 0)
})
test('dual network identity and synchronized score before address access', () => {
  const server = mockStatus(ten), dag = mockDag(ten)
  assert.equal(verifyNode(ten, server, dag), 11001n)
  for (const bad of [{ networkId: fourteen }, { networkId: 'testnet' }, { networkId: 'mainnet' },
    { isSynced: false }, { hasUtxoIndex: false }, { rpcApiVersion: 2 }, { virtualDaaScore: 9999n }]) {
    assert.throws(() => verifyNode(ten, { ...server, ...bad }, dag))
  }
  assert.throws(() => verifyNode(ten, server, { ...dag, network: 'testnet' }))
  assert.throws(() => verifyNode(ten, server, { ...dag, virtualDaaScore: 100n }))
})
test('JSON wire rejects stale method, id or RPC error and never rounds large values', () => {
  const request = { id: 8, method: 'getUtxosByAddresses' }
  const result = jsonCallData('{"id":8,"method":"getUtxosByAddresses","params":{"amount":9007199254740993}}', request)
  assert.equal(result.amount, 9007199254740993n)
  for (const patch of [{ id: 9 }, { method: 'submitTransaction' }, { error: {} }]) {
    assert.throws(() => jsonCallData(JSON.stringify({ ...request, ...patch, params: {} }), request))
  }
})

test('network-separated records, legacy/malformed backup rejection and durable pending exclusion', () => {
  const fake = { schema: 'covex.test-wallet.backup.v1', networkId: ten, encrypted: {
    v: 1, kdf: { t: 3, m: 19456, p: 1 }, ctHex: 'a'.repeat(96), saltHex: 'b'.repeat(32), ivHex: 'c'.repeat(24) } }
  assert.equal(checkedBackup(JSON.stringify(fake), ten).networkId, ten)
  for (const value of [fake.encrypted, {}, { ...fake, url: node }, { ...fake, networkId: fourteen }]) {
    assert.throws(() => checkedBackup(JSON.stringify(value), ten))
  }
  const memory = new Map(), storage = { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) }
  assert.notEqual(recordKey(ten), recordKey(fourteen))
  assert.equal(readPending(storage, ten), null)
  const pending = { id: 'a'.repeat(64), networkId: ten, points: ['c'.repeat(64) + ':1'] }
  persist(storage, holdKey(ten), JSON.stringify(pending))
  assert.throws(() => persist(storage, holdKey(ten), '{}'))
  assert.ok(readPending(storage, ten))
  assert.equal(readPending(storage, fourteen), null)
  memory.set(holdKey(ten), 'invalid')
  assert.throws(() => readPending(storage, ten))
})

test('extension requires a trusted top-level tab and the separate matching review window', async () => {
  let receive, url
  const memory = {}
  const ext = 'chrome-extension://test/'
  const chrome = { action: { onClicked: { addListener() {} } }, windows: { onRemoved: { addListener() {} }, create: async options => {
    url = options.url
    return { id: 19 }
  } }, runtime: { id: 'test', getURL: route => ext + route, onMessage: { addListener(fn) { receive = fn } } },
  tabs: { onRemoved: { addListener() {} } }, storage: { session: {
    get: async () => memory, remove: async k => { delete memory[k] }, set: async items => Object.assign(memory, items),
  } } }
  installWorker(chrome)
  const sender = { id: 'test', frameId: 0, documentId: 'test-doc', tab: { id: 1 }, url: APP, origin: APP }
  const ask = (d, who = sender) => new Promise(resolve => {
    if (!receive(d, who, resolve)) resolve(false)
  })
  const command = method => ({ id, method, schema: 'covex.test-wallet.bridge.v1' })
  const d = { ...command('connect'), options: { networkId: ten } }
  assert.equal(await ask(d, { ...sender, frameId: 1 }), false)
  assert.equal(await ask(d, { ...sender, origin: WALLET }), false)
  assert.equal(await ask(command('getSession')), null)
  const pending = ask(d)
  await new Promise(resolve => setImmediate(resolve))
  const review = { ...sender, url: ext + 'connect.html', tab: { windowId: 19 } }
  const msg = { method: 'share', nonce: popupRequest(new URL(url).hash).nonce, session: account(ten, from, 1) }
  assert.equal(await ask(msg, { ...review, tab: { windowId: 20 } }), false)
  assert.ok(await ask(msg, review))
  assert.ok(isAccount(await pending, ten))
  assert.ok(isAccount(await ask(command('getSession')), ten))
  assert.equal(await ask(command('disconnect')), null)
  assert.equal(await ask(command('getSession')), null)
})
test('disconnect while a review is opening cannot release a fresh grant', async () => {
  let receive, open = 0, releaseStorage
  const pause = new Promise(resolve => { releaseStorage = resolve })
  const chrome = { action: { onClicked: { addListener() {} } }, windows: { onRemoved: { addListener() {} },
    create: async () => { open++; return { id: 2 } } }, tabs: { onRemoved: { addListener() {} } },
    storage: { session: { remove: () => pause } },
    runtime: { id: 'test', getURL: route => 'chrome-extension://test/' + route, onMessage: { addListener(fn) { receive = fn } } } }
  installWorker(chrome)
  const sender = { id: 'test', frameId: 0, documentId: 'test-doc', tab: { id: 12 }, url: APP, origin: APP }
  const ask = method => new Promise(resolve => {
    receive({ schema: 'covex.test-wallet.bridge.v1', id, method,
      ...(method === 'connect' ? { options: { networkId: ten } } : {}) }, sender, resolve)
  })
  const pending = ask('connect')
  const cancelled = ask('disconnect')
  releaseStorage()
  assert.equal(await cancelled, null)
  assert.equal(await pending, null)
  assert.equal(open, 0)
})
