import { APP, account, capabilities, connectNetwork, ensure, exact, isAccount, isNonce, network, nonce, SESSION_TTL, TIMEOUT } from './protocol.mjs'

const BRIDGE = 'covex.test-wallet.bridge.v1'
const CHANGE = 'covex.test-wallet.changed.v1'
const REPLY = 'covex.test-wallet.result.v1'
export function isCommand(d) {
  if (d?.schema !== BRIDGE || !isNonce(d.id)) return false
  if (d.method === 'connect') {
    try { connectNetwork(d.options) } catch { return false }
    return exact(d, ['schema', 'id', 'method', 'options'])
  }
  return (d.method === 'disconnect' || d.method === 'getSession') && exact(d, ['schema', 'id', 'method'])
}

export function installProvider(win) {
  if (win.location.origin !== APP || win.top !== win || Object.hasOwn(win, 'covexTestWallet')) return
  const queue = new Map(), listeners = new Set()
  let current = null, expiry
  const changed = session => {
    win.clearTimeout(expiry)
    current = session
    if (session) expiry = win.setTimeout(() => changed(null), SESSION_TTL)
    for (const listener of listeners) {
      try { listener(current) } catch { /* An app listener cannot block revocation. */ }
    }
  }
  win.addEventListener('message', event => {
    const d = event.data
    if (event.origin !== APP || event.source !== win) return
    if (d?.schema === CHANGE && exact(d, ['schema'])) return changed(null)
    if (!exact(d, ['schema', 'id', 'session']) || d.schema !== REPLY || !queue.has(d.id)) return
    const { method, expected, finish } = queue.get(d.id)
    const valid = isAccount(d.session, expected ?? d.session?.networkId)
    const session = valid && method !== 'disconnect'
      ? account(d.session.networkId, d.session.address, d.session.accountEpoch) : null
    if (current?.instanceId !== session?.instanceId || current?.address !== session?.address) changed(session)
    finish(session)
  })
  const ask = (method, options) => new Promise((resolve, reject) => {
    if (method === 'connect') {
      connectNetwork(options)
      ensure(win.navigator.userActivation?.isActive, 'Use the connect button in Test Covex.')
    }
    const id = nonce()
    const timer = win.setTimeout(() => {
      queue.delete(id)
      changed(null)
      reject(new Error('The Test Wallet request timed out.'))
    }, method === 'connect' ? TIMEOUT + 2000 : 5000)
    queue.set(id, { method, expected: options?.networkId, finish: value => {
      queue.delete(id)
      win.clearTimeout(timer)
      if (method === 'connect' && !value) reject(new Error('Address sharing was declined or expired.'))
      else resolve(value)
    } })
    win.postMessage({ schema: BRIDGE, id, method, ...(options ? { options } : {}) }, APP)
  })
  const provider = Object.freeze({
    getCapabilities: () => capabilities(current?.networkId ?? null),
    connect: options => ask('connect', options),
    getSession: () => ask('getSession'),
    disconnect: () => ask('disconnect'),
    on(type, listener) {
      ensure(type === 'change' && typeof listener === 'function', 'Only change events are supported.')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    off(type, listener) { if (type === 'change') listeners.delete(listener) },
  })
  Object.defineProperty(win, 'covexTestWallet', { value: provider, enumerable: true })
}
export function installContent(win, chrome) {
  if (win.location.origin !== APP || win.top !== win) return
  chrome.runtime.onMessage.addListener((d, sender) => {
    if (sender.id === chrome.runtime.id && d?.schema === CHANGE) win.postMessage({ schema: CHANGE }, APP)
  })
  win.addEventListener('message', async event => {
    const d = event.data
    if (event.source !== win || event.origin !== APP || !isCommand(d)) return
    let session = null
    try {
      if (d.method !== 'connect' || win.navigator.userActivation?.isActive) session = await chrome.runtime.sendMessage(d)
    } catch { /* A closed or replaced extension cannot retain a grant. */ }
    win.postMessage({ schema: REPLY, id: d.id, session: session ?? null }, APP)
  })
}
export function installWorker(chrome) {
  // MV3 worker suspension also closes in-memory pending requests. No credentials in the worker.
  const held = new Map()
  const gate = chrome.runtime.getURL('connect.html')
  const home = chrome.runtime.getURL('index.html')
  const store = chrome.storage.session
  const key = d => 'covex.test-wallet.grant.' + d
  async function revokeAll() {
    for (const entry of held.values()) entry.cancel()
    const grants = await store.get(null)
    const records = Object.entries(grants).filter(([k]) => k.startsWith(key('')))
    await store.remove(records.map(([k]) => k))
    for (const [, value] of records) {
      chrome.tabs.sendMessage(value.tab, { schema: CHANGE }, { documentId: value.documentId }).catch(() => {})
    }
  }
  chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: home }))
  chrome.windows.onRemoved.addListener(id => {
    for (const entry of held.values()) if (entry.windowId === id) entry.finish(null)
  })
  chrome.tabs.onRemoved.addListener(tab => {
    for (const entry of held.values()) if (entry.tab === tab) entry.cancel()
  })
  chrome.runtime.onMessage.addListener((d, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab || !sender.documentId) return false
    const senderUrl = new URL(sender.url)
    if (senderUrl.href === home && d?.method === 'lock') {
      revokeAll().then(() => respond(true), () => respond(false))
      return true
    }
    if (senderUrl.href.split('#')[0] === gate && d?.method === 'share') {
      const match = held.get(d.nonce)
      if (match && sender.tab.windowId === match.windowId) {
        match.finish(isAccount(d.session, match.networkId) ? d.session : null)
        respond(true)
      } else respond(false)
      return false
    }
    if (senderUrl.origin !== APP || sender.origin !== APP || !isCommand(d)) return false
    const documentId = sender.documentId, tab = sender.tab.id, slot = key(documentId)
    async function handle() {
      if (d.method === 'getSession') {
        const grant = (await store.get(slot))[slot]
        if (grant && grant.tab === tab && grant.until > Date.now()) return grant.session
        await store.remove(slot)
        return null
      }
      if (d.method === 'disconnect') {
        for (const entry of held.values()) if (entry.documentId === documentId) entry.cancel()
        await store.remove(slot)
        return null
      }
      ensure(held.size === 0, 'Finish the previous connection first.')
      const networkId = network(d.options.networkId)
      const challenge = nonce()
      const deadline = Date.now() + TIMEOUT
      return new Promise(resolve => {
        const finish = session => {
          if (!held.delete(challenge)) return
          clearTimeout(timer)
          if (session && Date.now() < deadline) {
            store.set({ [slot]: { session, tab, documentId, until: Date.now() + SESSION_TTL } })
              .then(() => resolve(session), () => resolve(null))
          } else resolve(null)
        }
        const cancel = () => {
          finish(null)
          if (entry.windowId != null) chrome.windows.remove(entry.windowId).catch(() => {})
        }
        const timer = setTimeout(cancel, TIMEOUT)
        const entry = { tab, documentId, networkId, finish, cancel }
        held.set(challenge, entry)
        store.remove(slot).then(async () => {
          if (!held.has(challenge)) return
          const w = await chrome.windows.create({ url: gate + '#v1:' + networkId + ':' + challenge,
            type: 'popup', width: 460, height: 680 })
          if (!held.has(challenge)) await chrome.windows.remove(w.id)
          else entry.windowId = w.id
        }).catch(() => finish(null))
      })
    }
    handle().then(respond, () => respond(null))
    return true
  })
}
