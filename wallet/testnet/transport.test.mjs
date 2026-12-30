import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync as file } from 'node:fs'
import { OPERATOR, withNode, RESOLVERS } from '../../frontend/src/wallet/testnet/transport.mjs'
import { prepare, readBalance } from '../../frontend/src/wallet/testnet/payment.mjs'
import { parseIndex } from '../web/dist/borsh.mjs'
import * as sdk from '../web/dist/sdk.mjs'

sdk.initSync({ module: file(new URL('../web/dist/kaspa.wasm', import.meta.url)) })
const publicVector = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const address = new sdk.PublicKey('02' + publicVector).toAddress('testnet-10').toString()
const receiver = new sdk.PublicKey('02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5')
  .toAddress('testnet-14').toString()
const b = (...v) => Buffer.concat(v.map(x => typeof x === 'number' ? Buffer.from([x]) : x))
function u64(n) {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE(BigInt(n))
  return out
}
function u32(n) {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(n)
  return out
}
function frame(...items) {
  const a = b(...items)
  return b(u32(a.length), a)
}
function response(suffix, bound, version = 2) {
  const addr = Buffer.from(publicVector, 'hex')
  const score = u64(12340)
  const network = b(1, 1, u32(suffix))
  const outpoint = frame(1, Buffer.alloc(32, 0xaa), u32(2))
  const binding = bound ? b(1, Buffer.alloc(32, 0xdd)) : Buffer.of(0)
  const utxo = frame(version, u64(1000000000), 0, 0, frame(32, addr, 172), u64(1), 0,
    version >= 2 ? binding : Buffer.alloc(0))
  const row = frame(1, 1, 1, 0, frame(addr), outpoint, utxo)
  return {
    114: b(1, 0, 1, 0, 1, 0, frame(Buffer.from('2.1.0')), network, 1, 1, score),
    131: b(1, 0, network, u64(12000), u64(12000), u32(0), u64(1), u64(10000), u32(0),
      Buffer.alloc(32, 1), score, Buffer.alloc(32, 2)),
    135: b(1, 0, frame(u32(1), row)),
  }
}

class OfflineSocket extends EventTarget {
  constructor(url) {
    super()
    this.url = url
    this.readyState = 0
    setTimeout(() => { this.readyState = 1; this.emit('open') }, 10)
  }
  emit(type, data) {
    const ev = type === 'message' ? new MessageEvent(type, { data }) : new Event(type)
    this['on' + type]?.(ev)
    this.dispatchEvent(ev)
  }
  close() {
    this.readyState = 3
    setTimeout(() => this.emit('close'), 1)
  }
}

for (const suffix of [10, 14]) {
  for (const bound of [false, true]) {
    test('real SDK, synthetic Borsh TN' + suffix + ' index v2, bound=' + bound, async t => {
      const ops = response(suffix, bound)
      const calls = []
      const original = globalThis.WebSocket
      t.after(() => { globalThis.WebSocket = original })
      globalThis.WebSocket = class extends OfflineSocket {
        send(value) {
          const a = Buffer.from(value), op = a[9]
          calls.push(op)
          assert.ok(ops[op])
          const bytes = b(a.subarray(0, 9), 0, 1, op, 1, frame(ops[op]))
          setTimeout(() => this.emit('message', Uint8Array.from(bytes).buffer), 1)
        }
      }
      const networkId = 'testnet-' + suffix
      const result = await withNode({ sdk, networkId, signal: new AbortController().signal,
        pin: 'wss://sample-' + suffix + '.kaspa.green/kaspa/' + networkId + '/wrpc/borsh', source: RESOLVERS[0] },
      node => readBalance(sdk, node, networkId, address))
      assert.deepEqual(calls, [114, 131, 135, 114, 131])
      assert.equal(result.amount, 1000000000n)
      assert.equal(result.available, bound ? 0n : result.amount)
      if (bound) assert.throws(() => prepare(sdk, result, receiver, '1'))
      else {
        const { review, transaction } = prepare(sdk, result, receiver, '1')
        transaction.free()
        assert.equal(review.networkId, networkId)
        assert.equal(review.inputs[0].index, 2)
      }
    })
  }
}
test('legacy v1 reader exact lengths and explicit version', () => {
  const bytes = version => Uint8Array.from(b(1, u64(1), 0, 1, 135, 1, frame(response(10, false, version)[135]))).buffer
  assert.equal(parseIndex(bytes(1))[0].covenantId, null)
  assert.throws(() => parseIndex(bytes(3)))
  assert.throws(() => parseIndex(bytes(2).slice(0, -1)))
})
for (const suffix of [10, 14]) {
  test('optional operator TN14, server reports TN' + suffix, async t => {
    const calls = []
    const original = globalThis.WebSocket
    t.after(() => { globalThis.WebSocket = original })
    globalThis.WebSocket = class extends OfflineSocket {
      send(data) {
        const { id, method } = JSON.parse(data)
        calls.push(method)
        const reported = 'testnet-' + suffix
        const options = {
          getServerInfo: { networkId: reported, serverVersion: '2.3.0', rpcApiVersion: 1,
            isSynced: true, hasUtxoIndex: true, virtualDaaScore: 2000 },
          getBlockDagInfo: { network: reported, virtualDaaScore: 2001 },
          getUtxosByAddresses: { entries: [{ address, outpoint: { transactionId: 'aa'.repeat(32), index: 3 },
            utxoEntry: { amount: 1000000000, blockDaaScore: 1000, isCoinbase: false, covenantId: null,
              scriptPublicKey: '000020' + publicVector + 'ac' } }] },
        }
        assert.ok(options[method])
        setImmediate(() => this.emit('message', JSON.stringify({ id, method, params: options[method] })))
      }
    }
    const networkId = 'testnet-14'
    const reading = withNode({ sdk, networkId, source: OPERATOR, operatorEnabled: true,
      signal: new AbortController().signal }, node => readBalance(sdk, node, networkId, address))
    if (suffix === 10) {
      await assert.rejects(reading)
      assert.deepEqual(calls, ['getServerInfo', 'getBlockDagInfo'])
    } else {
      const balance = await reading
      assert.equal(balance.available, 1000000000n)
      assert.throws(() => prepare(sdk, balance, receiver, '1'), /read.only/i)
      assert.equal(calls.length, 5)
    }
  })
}
