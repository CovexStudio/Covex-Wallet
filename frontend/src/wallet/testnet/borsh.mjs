// Keep the official SDK as the RPC and transaction implementation. Its old
// UtxoEntry projection omits v2 covenant metadata. Read only the bounded,
// public address-index reply before the SDK discards that extension.
// Pinned layouts: workflow-rpc 0.18 BorshServerMessageHeader,
// rusty-kaspa v2.3.0-tn14.1 rpc/core/src/model/{message,address,tx}.rs.
const check = ok => { if (!ok) throw new Error('Unsupported address-index reply.') }
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

export function parseIndex(data) {
  check(data instanceof ArrayBuffer && data.byteLength <= 2 * 1024 * 1024)
  const v = new DataView(data)
  let pos = 0
  const byte = () => v.getUint8(pos++)
  const uint32 = () => { const n = v.getUint32(pos, true); pos += 4; return n }
  const bytes = size => { const a = new Uint8Array(data, pos, size); pos += size; return a }
  const frame = read => {
    const length = uint32(), end = pos + length
    check(end <= data.byteLength)
    const result = read()
    check(pos === end)
    return result
  }
  check(byte() === 1)
  bytes(8)
  check(byte() === 0 && byte() === 1 && byte() === 135 && byte() === 1)
  const rows = frame(() => {
    check(byte() === 1 && byte() === 0)
    return frame(() => {
      const n = uint32()
      check(n <= 2048)
      return Array.from({ length: n }, () => frame(() => {
        check(byte() === 1 && byte() === 1 && byte() === 1 && byte() === 0)
        check(uint32() === 32)
        const owner = hex(bytes(32))
        const point = frame(() => {
          check(byte() === 1)
          return hex(bytes(32)) + ':' + uint32()
        })
        const covenantId = frame(() => {
          const version = byte()
          check(version === 1 || version === 2)
          bytes(8)
          check(byte() === 0 && byte() === 0 && uint32() === 34 &&
            byte() === 32 && hex(bytes(32)) === owner && byte() === 172)
          bytes(8)
          check(byte() <= 1)
          const bound = version === 2 ? byte() : 0
          check(bound <= 1)
          return bound ? hex(bytes(32)) : null
        })
        return { point, covenantId }
      }))
    })
  })
  check(pos === data.byteLength)
  return rows
}

// A wallet tab does one RPC operation at a time. Bind the observer to its
// reviewed URL and reject reconnections, extra frames or incomplete projections.
let current
export function allowRpc(url) {
  check(!current)
  current = { url, opened: false, last: null }
  return () => { current = null }
}
export function takeBindings(url, entries) {
  const values = current?.last
  check(current?.url === url && Array.isArray(values) && values.length === entries.length)
  current.last = null
  return entries.map((row, i) => {
    check(values[i].point === row.outpoint.transactionId + ':' + row.outpoint.index)
    row.utxoEntry.covenantId = values[i].covenantId
    return row
  })
}
export class WalletSocket {
  constructor(url) {
    const active = current
    check(active?.url === url && !active.opened)
    active.opened = true
    const socket = new globalThis.WebSocket(url)
    socket.addEventListener('message', event => {
      const bytes = event.data
      try {
        check(active === current && bytes instanceof ArrayBuffer && bytes.byteLength <= 2 * 1024 * 1024)
        if (new Uint8Array(bytes)[11] === 135) {
          check(!active.last)
          active.last = parseIndex(bytes)
        }
      } catch {
        active.last = null
        event.stopImmediatePropagation()
        socket.close()
      }
    })
    return socket
  }
}
