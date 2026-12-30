import { ensure, network, WalletNotice } from './protocol.mjs'

// Explicit transport only. No SDK resolver defaults, page-supplied host or auto-retry.
export const RESOLVERS = Object.freeze(['https://eric.kaspa.stream', 'https://john.kaspa.red'])
export const OPERATOR = 'wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json'
export function sourceOptions(id, operatorEnabled) {
  network(id)
  const options = RESOLVERS.map(source => ({ label: new URL(source).hostname, source }))
  if (operatorEnabled === true && id === 'testnet-14') {
    options.push({ label: 'Covex · Testnet 14 · Read-only', source: OPERATOR })
  }
  return options
}

export function canReviewPayment(id, source) {
  return (id === 'testnet-10' || id === 'testnet-14') && RESOLVERS.includes(source)
}
const allowedHost = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.kaspa\.(?:stream|red|green|blue)$/
const TIMEOUT = 10000
const MAX_BYTES = 2 * 1024 * 1024
const closed = 'The node did not respond in time. Check its availability before trying again.'
const wrong = 'This node did not confirm the selected test network. No address shared.'
export function resolverUrl(id, base) {
  ensure(RESOLVERS.includes(base), 'Select an approved public resolver.')
  return base + '/v2/kaspa/' + network(id) + '/tls/wrpc/borsh'
}
export function nodeUrl(value, id) {
  network(id)
  let u
  try { u = new URL(value) } catch { throw new WalletNotice('Invalid node destination.') }
  ensure(typeof value === 'string' && value === u.href && u.protocol === 'wss:' &&
    !u.port && !u.username && !u.password && !u.search && !u.hash &&
    allowedHost.test(u.hostname) && u.hostname.split('.')[0].endsWith('-' + id.slice(8)) &&
    u.pathname === '/kaspa/' + id + '/wrpc/borsh', 'The public node is not approved for this network.')
  return value
}
export async function resolveNode(id, base, signal, request = fetch) {
  const url = resolverUrl(id, base)
  const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
  ensure(response.ok && !response.redirected && response.url === url &&
    Number(response.headers.get('content-length') ?? '0') <= 4096,
  'The resolver has no available secure node. Choose another resolver or try later.')
  const reader = response.body.getReader()
  let text = ''
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    let count = 0
    for (;;) {
      const row = await reader.read()
      if (row.done) break
      count += row.value.length
      ensure(count <= 4096, 'The resolver response is too large.')
      text += decoder.decode(row.value, { stream: true })
    }
    text += decoder.decode()
  } finally { await reader.cancel() }
  const value = JSON.parse(text)
  ensure(typeof value?.uid === 'string' && value.uid.length > 0 && value.uid.length <= 256, 'Missing public node reference.')
  return nodeUrl(value.url, id)
}

export function uint(value, label) {
  ensure((typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'bigint' ||
    (typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value)), 'Invalid ' + label + '.')
  const amount = BigInt(value)
  ensure(amount >= 0n && amount <= 18446744073709551615n, 'Invalid ' + label + '.')
  return amount
}

export function verifyNode(id, server, dag) {
  network(id)
  ensure(server?.networkId === id && dag?.network === id, wrong)
  const api = server.rpcApiVersion
  const version = Array.isArray(api) || ArrayBuffer.isView(api) ? api[0] : api
  ensure(version === 1 && typeof server.serverVersion === 'string' && server.serverVersion.length > 0,
    'The node uses an unsupported RPC version.')
  ensure(server.isSynced === true && server.hasUtxoIndex === true,
    'A synchronized node with a coin index is required.')
  const first = uint(server.virtualDaaScore, 'server score')
  const last = uint(dag.virtualDaaScore, 'DAG score')
  ensure(first > 0n && last >= first && last - first <= 300n, 'Node scores disagree. Refresh before continuing.')
  return last
}

function deadline(work, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new WalletNotice(closed))
    const clear = () => { clearTimeout(timer); signal.removeEventListener('abort', stop) }
    const timer = setTimeout(stop, TIMEOUT)
    signal.addEventListener('abort', stop, { once: true })
    Promise.resolve(work).then(resolve, reject).finally(clear)
    if (signal.aborted) stop()
  })
}

async function borsh(sdk, id, url, signal) {
  const client = new sdk.RpcClient({ networkId: id, url: nodeUrl(url, id), encoding: sdk.Encoding.Borsh })
  const clear = sdk.allowRpc(url)
  let ended = false
  const close = async () => {
    if (ended) return
    ended = true
    try { await client.disconnect() } finally { clear(); client.free() }
  }
  const connected = () => ensure(!ended && !signal.aborted && client.isConnected && client.url === url, closed)
  try {
    await deadline(client.connect({ blockAsyncConnect: true, strategy: sdk.ConnectStrategy.Fallback,
      timeoutDuration: TIMEOUT }), signal)
    connected()
    return {
      async call(method, params = {}) {
        connected()
        const value = await deadline(client[method](params), signal)
        connected()
        return value
      },
      close,
    }
  } catch (e) { await close(); throw e }
}

// The dedicated operator speaks the same Serde JSON protocol as workflow-rpc.
// u64 JSON amounts must never be rounded, even on older browsers.
export function jsonCallData(data, request) {
  ensure(typeof data === 'string' && data.length <= MAX_BYTES, 'Unexpected RPC response size.')
  const result = JSON.parse(data, (key, value, context) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) &&
        ['amount', 'virtualDaaScore', 'blockDaaScore'].includes(key)) {
      ensure(context && /^\d{1,20}$/.test(context.source), 'The browser cannot represent this node value exactly.')
      return BigInt(context.source)
    }
    return value
  })
  ensure(result?.id === request.id && result.method === request.method && !result.error &&
    result.params && typeof result.params === 'object', 'The node did not acknowledge the request.')
  return result.params
}

async function operator(networkId, signal) {
  const unavailable = 'The read-only source could not confirm Testnet 14 availability. Check the node before trying again.'
  ensure(networkId === 'testnet-14', wrong)
  const socket = new WebSocket(OPERATOR)
  let id = 0
  try {
    await deadline(new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = socket.onclose = () => reject(new WalletNotice(unavailable))
    }), signal)
    return {
      call(method, params = {}) {
        ensure(!signal.aborted && socket.readyState === 1 && socket.url === OPERATOR, closed)
        ensure(['getServerInfo', 'getBlockDagInfo', 'getUtxosByAddresses'].includes(method),
          'The Testnet 14 operator is read-only.')
        const request = { id: ++id, method, params }
        return deadline(new Promise((resolve, reject) => {
          socket.onerror = socket.onclose = () => reject(new WalletNotice(unavailable))
          socket.onmessage = event => {
            try { resolve(jsonCallData(event.data, request)) } catch (e) { reject(e) }
          }
          socket.send(JSON.stringify(request))
        }), signal)
      },
      close() { socket.close() },
    }
  } catch (e) { socket.close(); throw e }
}

function borshCoin(row) {
  const addr = row.address, out = row.outpoint, spk = row.scriptPublicKey
  try {
    return { address: addr?.toString(), outpoint: { transactionId: out.transactionId, index: out.index },
      utxoEntry: { amount: row.amount, isCoinbase: row.isCoinbase, blockDaaScore: row.blockDaaScore,
        scriptPublicKey: spk.version === 0 ? '0000' + spk.script : null } }
  } finally { addr?.free(); out.free(); spk.free(); row.free() }
}

export async function withNode({ sdk, networkId, source, operatorEnabled, signal, pin }, inspect) {
  network(networkId)
  const json = source === OPERATOR
  ensure(!json || (operatorEnabled === true && networkId === 'testnet-14' && pin === undefined), 'This operator route is unavailable.')
  if (!json) resolverUrl(networkId, source)
  const url = json ? OPERATOR : pin ? nodeUrl(pin, networkId) : await resolveNode(networkId, source, signal)
  signal.throwIfAborted()
  const transport = json ? await operator(networkId, signal) : await borsh(sdk, networkId, url, signal)
  try {
    const verify = async () => verifyNode(networkId, await transport.call('getServerInfo'), await transport.call('getBlockDagInfo'))
    let score = await verify()
    const reader = {
      url,
      networkId,
      readOnly: json,
      async entries(address) {
        const { entries } = await transport.call('getUtxosByAddresses', { addresses: [address] })
        ensure(Array.isArray(entries) && entries.length <= 2048, 'This account has too many outputs for this wallet.')
        const next = await verify()
        ensure(next >= score, 'The node changed history. Refresh this balance.')
        score = next
        return { entries: json ? entries : sdk.takeBindings(url, entries.map(borshCoin)), score }
      },
      async recheck() { ensure(await verify() >= score, 'The node changed history. Review this payment again.') },
    }
    if (!json) {
      reader.submit = signed => {
        signal.throwIfAborted()
        return transport.call('submitTransaction', { transaction: signed, allowOrphan: false })
      }
    }
    return await inspect(Object.freeze(reader))
  } finally { await transport.close() }
}
