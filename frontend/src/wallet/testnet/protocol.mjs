export const APP = 'https://test.covex.studio'
export const WALLET = 'https://test-wallet.covex.studio'
export const NETWORKS = Object.freeze(['testnet-10', 'testnet-14'])
export const TIMEOUT = 120_000
export const SESSION_TTL = 300_000
export const PREFIX = 'covex.test-wallet.v1.'
export const SESSION = 'covex.test-wallet.session.v1'
export const isNonce = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
export const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')

export class WalletNotice extends Error {}
export function ensure(allowed, message) {
  if (!allowed) throw new WalletNotice(message)
}
export function network(id) {
  ensure(NETWORKS.includes(id), 'Choose Testnet 10 or Testnet 14.')
  return id
}
export function exact(value, keys) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))
}
export function connectNetwork(options) {
  ensure(exact(options, ['networkId']), 'A single test network is required.')
  return network(options.networkId)
}
export function account(networkId, address, accountEpoch) {
  ensure(typeof address === 'string' && /^kaspatest:[a-z0-9]{61}$/.test(address), 'A test address is required.')
  ensure(Number.isSafeInteger(accountEpoch) && accountEpoch > 0, 'Choose this account again.')
  return Object.freeze({ schema: SESSION, networkId: network(networkId), address, accountEpoch,
    instanceId: networkId + ':' + accountEpoch, access: 'address-only' })
}
export function isAccount(data, expected) {
  if (!exact(data, ['schema', 'networkId', 'address', 'accountEpoch', 'instanceId', 'access']) || data.networkId !== expected) return false
  try {
    const valid = account(expected, data.address, data.accountEpoch)
    return Object.keys(valid).every(k => data[k] === valid[k])
  } catch { return false }
}
export function capabilities(activeNetwork = null) {
  return Object.freeze({ schema: 'covex.test-wallet.v1', networks: NETWORKS,
    activeNetwork: activeNetwork === null ? null : network(activeNetwork),
    methods: Object.freeze(['connect', 'getSession', 'disconnect']), canSign: false, canBroadcast: false })
}
export function popupRequest(hash) {
  const match = typeof hash === 'string' && /^#v1:(testnet-10|testnet-14):([a-f0-9]{32})$/.exec(hash)
  ensure(match, 'Start a new connection from Test Covex.')
  return Object.freeze({ networkId: match[1], nonce: match[2] })
}
export function popupHandshake(win, onRequest, now = Date.now) {
  ensure(win.location.origin === WALLET && win.location.pathname === '/connect.html' &&
    !win.location.search && win.top === win && win.opener && win.opener !== win,
  'Open a connection from Test Covex.')
  const opener = win.opener
  const request = popupRequest(win.location.hash)
  const deadline = now() + TIMEOUT
  let accepted = false, done = false
  const active = () => !done && !opener.closed && win.opener === opener && now() < deadline
  function reply(session = null) {
    if (done) return
    const usable = active() && accepted && isAccount(session, request.networkId)
    done = true
    win.removeEventListener('message', receive)
    win.removeEventListener('pagehide', close)
    win.clearTimeout(timer)
    if (!opener.closed && win.opener === opener) {
      opener.postMessage({ schema: 'covex.test-wallet.reply.v1', ...request, session: usable ? session : null }, APP)
    }
  }
  function close() { reply() }
  function receive(event) {
    const d = event.data
    if (!active() || accepted || event.source !== opener || event.origin !== APP ||
        !exact(d, ['schema', 'nonce', 'networkId']) || d.schema !== 'covex.test-wallet.request.v1' ||
        d.nonce !== request.nonce || d.networkId !== request.networkId) return
    accepted = true
    onRequest(request.networkId, reply, active)
  }
  const timer = win.setTimeout(() => { close(); win.close() }, TIMEOUT)
  win.addEventListener('message', receive)
  win.addEventListener('pagehide', close)
  win.history.replaceState(null, '', '/connect.html')
  opener.postMessage({ schema: 'covex.test-wallet.ready.v1', ...request }, APP)
  return close
}
