import * as sdk from './sdk.mjs'
import { account, ensure, network, popupHandshake, popupRequest, TIMEOUT, WALLET, WalletNotice } from './protocol.mjs'
import { canReviewPayment, OPERATOR, sourceOptions, withNode } from './transport.mjs'
import { checkedBackup, freshBackup, holdKey, persist, readPending, recordKey, withKey } from './vault.mjs'
import { display, prepare, publicScript, readBalance, sendReviewed, REVIEW_TTL } from './payment.mjs'

const $ = id => document.getElementById(id)
const show = (name, state) => { $(name).hidden = !state }
const say = (text, error = false) => {
  $('feedback').textContent = text
  $('feedback').toggleAttribute('data-error', error)
  if (error) $('feedback').scrollIntoView({ block: 'center' })
}
const extension = location.protocol === 'chrome-extension:'
const connect = location.pathname === '/connect.html'
const operatorEnabled = TEST_OPERATOR_ENABLED
const paymentSource = () => canReviewPayment(choice, $('resolver').value)
const requirePaymentSource = () => ensure(paymentSource(), 'Select a compatible public node to review a payment. The operator is read-only.')
let accountData, choice, request, review, sdkReady, activity, reviewTimer, busy
let generation = 0
const networkName = id => 'Testnet ' + network(id).slice(8)
function prompt(id, reply, active) {
  request = { id, reply, active }
  show('choose', true)
  show('deny-row', true)
  say('Test Covex requests the public address for ' + networkName(id) + '. Choose that network to continue.')
}
async function respond(accepted) {
  const grant = accepted && request?.active() && accountData?.networkId === request?.id &&
    localStorage.getItem(recordKey(request.id)) === accountData.raw
    ? account(request.id, accountData.address, accountData.epoch) : null
  try { await request?.reply(grant) }
  finally { reset(); window.close() }
}
function extensionPrompt() {
  const { networkId, nonce } = popupRequest(location.hash)
  const deadline = Date.now() + TIMEOUT
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => window.close()), 20000)
  const stop = setTimeout(() => window.close(), TIMEOUT)
  history.replaceState(null, '', '/connect.html')
  prompt(networkId, session => {
    clearInterval(keepAlive)
    clearTimeout(stop)
    return chrome.runtime.sendMessage({ method: 'share', nonce, session }).catch(() => false)
  }, () => Date.now() < deadline)
}

async function loadSDK() {
  if (sdkReady) return
  const res = await fetch('./kaspa.wasm', { credentials: 'omit', redirect: 'error', cache: 'no-store' })
  ensure(res.ok, 'The bundled wallet library is unavailable.')
  const bytes = await res.arrayBuffer()
  const check = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    v => v.toString(16).padStart(2, '0')).join('')
  ensure(check === WASM_DIGEST, 'The bundled wallet library changed. Reinstall this version.')
  await sdk.default({ module_or_path: bytes })
  ensure(sdk.version() === '0.15.2', 'Unsupported SDK version.')
  sdkReady = true
}
function resetReview() {
  clearTimeout(reviewTimer)
  review = null
  $('submit').reset()
  $('terms').replaceChildren()
  $('inputs').replaceChildren()
  show('review', false)
  show('send', !!accountData && !connect && !$('balance').hidden && !$('pending').textContent && paymentSource())
}
function reset() {
  generation++
  activity?.abort()
  choice = accountData = null
  $('network').value = ''
  $('backup').value = ''
  show('clear', false)
  delete $('clear').dataset.reference
  $('resolver').replaceChildren(new Option('Choose a source', ''))
  for (const name of ['open-form', 'transfer']) $(name).reset()
  for (const name of ['unlock', 'account', 'balance', 'lock', 'send', 'share']) show(name, false)
  for (const name of ['address', 'pending', 'network-note', 'readout']) $(name).textContent = ''
  $('available').textContent = 'No balance requested'
  resetReview()
}
function lock() {
  reset()
  if (extension && !connect) chrome.runtime.sendMessage({ method: 'lock' }).catch(() => {})
  say(request ? 'Choose ' + networkName(request.id) + ' to share its test address.' : 'Wallet locked.')
  $('network').focus()
}
function checkCurrent() {
  ensure(accountData && choice === accountData.networkId && localStorage.getItem(recordKey(choice)) === accountData.raw,
    'The wallet changed. Lock and reopen it.')
}

function run(label, task) {
  if (busy) return
  busy = true
  const step = generation
  const controller = new AbortController()
  activity = controller
  const guard = () => {
    controller.signal.throwIfAborted()
    ensure(step === generation && (!request || request.active()), 'This request expired. Start a new connection.')
  }
  const controls = [...document.querySelectorAll('button, input, select')].filter(el =>
    el.id !== 'lock' && el.id !== 'deny' && !el.disabled)
  controls.forEach(el => { el.disabled = true })
  say(label)
  Promise.resolve().then(() => task(guard, controller.signal)).catch(error => {
    if (step !== generation) return
    const uncertain = $('pending').textContent && task === submit
    say(uncertain ? 'A submission may still be pending. Review its reference and refresh the balance before continuing.'
      : error instanceof WalletNotice ? error.message
      : 'The operation was interrupted. Check the selected network, available node and local storage.', true)
  }).finally(() => {
    controls.forEach(el => { el.disabled = false })
    busy = false
  })
}

function configureForm() {
  const existing = localStorage.getItem(recordKey(choice)) !== null
  $('open-form').dataset.action = existing ? 'open' : 'create'
  const restore = !existing && $('backup').files.length > 0
  show('file-choice', !existing)
  show('repeat-label', !existing && !restore)
  $('repeat').required = !existing && !restore
  $('repeat').value = $('phrase').value = ''
  $('open').textContent = existing ? 'Open wallet' : restore ? 'Restore encrypted backup' : 'Create test wallet'
  $('unlock-title').textContent = networkName(choice) + ' wallet'
  $('phrase-label').textContent = existing || restore ? 'Wallet password' : 'New wallet password · 12 characters minimum'
  $('create-copy').textContent = existing
    ? 'Open the encrypted test wallet saved in this browser. Never enter a seed phrase.'
    : 'Create a separate test account or open its encrypted backup. Keep the backup and password separately. Never enter a seed phrase or password used for real funds.'
}
function selectNetwork() {
  const selected = $('network').value
  if (extension && !connect && accountData) chrome.runtime.sendMessage({ method: 'lock' }).catch(() => {})
  reset()
  $('network').value = selected
  if (!selected) return say('')
  if (request && selected !== request.id) return say('This request requires ' + networkName(request.id) + '.', true)
  try {
    choice = network(selected)
    configureForm()
    $('network-note').textContent = choice === 'testnet-14'
      ? operatorEnabled && !connect
        ? 'The optional Testnet 14 reader checks balances only. To send test coins, choose a compatible public node.'
        : 'Testnet 14 requires a compatible node. If none is available, balances and sending stay offline. Only standard public-key transfers are supported.'
      : 'Testnet 10 uses standard public-key transfers. No covenant or mainnet payments.'
    show('unlock', true)
    say(request ? 'Test Covex requests the public address for ' + networkName(request.id) + '.' : '')
  } catch { say('Cannot access this network’s storage. Check your browser settings.', true) }
}
function inspectPending() {
  const held = readPending(localStorage, choice)
  $('pending').textContent = held ? 'Awaiting independent confirmation. Do not send again.\n' + held.id : ''
  return held
}
async function exclusive(id, work) {
  ensure(navigator.locks?.request, 'Open this wallet in a browser with Web Locks support.')
  return navigator.locks.request(recordKey(id), { ifAvailable: true }, lock => {
    ensure(lock, 'Another tab is using this wallet. Finish that action first.')
    return work()
  })
}
async function unlock(guard) {
  const id = network(choice)
  const slot = recordKey(id)
  const existing = localStorage.getItem(slot)
  ensure((existing === null) === ($('open-form').dataset.action === 'create'),
    'Storage changed in another tab. Choose the network again.')
  const file = $('backup').files[0]
  const phrase = $('phrase').value, repeat = $('repeat').value
  $('open-form').reset()
  if (existing === null && !file) ensure(phrase === repeat, 'The passwords differ. Enter both again.')
  await loadSDK()
  guard()
  let raw = existing
  if (raw === null) {
    if (file) {
      ensure(file.size > 0 && file.size <= 2048, 'Choose a small encrypted Test Wallet backup.')
      raw = await file.text()
    } else raw = await freshBackup(id, phrase)
  }
  checkedBackup(raw, id)
  const address = await withKey(sdk, raw, id, phrase, null, (_, current) => current)
  publicScript(sdk, id, address)
  guard()
  if (existing === null) await exclusive(id, () => { guard(); persist(localStorage, slot, raw) })
  guard()
  ensure(localStorage.getItem(slot) === raw, 'This wallet has changed in another tab. Open it again.')
  accountData = { raw, networkId: id, address, epoch: Date.now() }
  $('address').textContent = address
  $('account-title').textContent = networkName(id) + ' address'
  show('unlock', false)
  show('account', true)
  show('lock', true)
  show('share', connect)
  show('balance', !connect)
  if (!connect) {
    for (const { label, source } of sourceOptions(id, operatorEnabled)) $('resolver').add(new Option(label, source))
    inspectPending()
  }
  say(existing === null ? 'Save the encrypted backup before receiving any test coins.' : '')
  $('account-title').focus()
}
function resetSource() {
  show('clear', false)
  delete $('clear').dataset.reference
  resetReview()
  show('send', false)
  $('available').textContent = 'No balance requested'
  $('readout').textContent = ''
  $('privacy').textContent = $('resolver').value === OPERATOR
    ? 'Refresh shares this public test address and your IP address with the Testnet 14 operator. This source checks balances only. Nothing refreshes in the background.'
    : 'Refreshing or reviewing contacts this resolver and shares your public test address with a synchronized node. The node can see your IP address. Nothing updates in the background.'
  say('')
}
function useNode(signal, action, pin) {
  ensure(!connect, 'Connections can only share an address.')
  checkCurrent()
  ensure($('resolver').value, 'Choose a node source first.')
  return withNode({ sdk, networkId: choice, source: $('resolver').value, operatorEnabled, signal, pin }, action)
}
function describeBalance(balance) {
  $('available').textContent = balance.url === OPERATOR ? display(balance.amount) + ' · Read-only' : display(balance.available) + ' eligible'
  $('readout').textContent = 'Node reported ' + display(balance.amount) + ' at score ' + balance.score + ' via ' +
    new URL(balance.url).host + (balance.url === OPERATOR
      ? '. The total includes recent, immature and covenant outputs. Sending is unavailable through this source.'
      : '. Excludes recent outputs, immature mining rewards and identified covenant outputs from the eligible amount.')
}
async function refresh(guard, signal) {
  resetSource()
  const id = choice, { address } = accountData
  await exclusive(id, () => useNode(signal, async node => {
    const balance = await readBalance(sdk, node, id, address)
    guard()
    checkCurrent()
    const held = inspectPending()
    if (paymentSource() && held && held.points.every(point => !balance.used.has(point))) {
      $('pending').textContent = 'Previous inputs are no longer listed. This does not confirm the recipient. Verify independently before clearing this local hold.\n' + held.id
      $('clear').dataset.reference = held.id
      show('clear', true)
      say('Check the previous transfer independently.')
    } else say(held ? 'The previous submission still needs verification.' : 'Balance refreshed.')
    describeBalance(balance)
    show('send', !held && paymentSource())
  }))
}
function presentReview(data) {
  const terms = $('terms')
  for (const [label, value] of [
    ['Network', networkName(data.networkId)], ['Node', new URL(data.url).host], ['Recipient', data.destination],
    ['Recipient receives', display(data.outputs[0].amount)], ['Network fee', display(data.fee)],
    ['Total debit', display(BigInt(data.fee) + BigInt(data.outputs[0].amount))],
    ['Change returned to you', display(data.change)],
  ]) {
    const title = document.createElement('dt'), text = document.createElement('dd')
    title.textContent = label
    text.textContent = value
    terms.append(title, text)
  }
  $('inputs').textContent = data.inputs.map(i => i.transactionId + ':' + i.index + '\n' + display(i.amount) + ' · sequence ' + i.sequence).join('\n\n') +
    (data.change !== '0' ? '\n\nChange to ' + data.from : '') + '\n\nTransaction ' + data.id
  show('send', false)
  show('review', true)
  $('review-title').focus()
  reviewTimer = setTimeout(() => {
    if (!busy) { resetReview(); say('The quote expired. Review the payment again.', true) }
  }, REVIEW_TTL)
}
async function quote(guard, signal) {
  requirePaymentSource()
  const id = choice, { address } = accountData
  const destination = $('recipient').value, amount = $('amount').value
  publicScript(sdk, id, destination)
  await useNode(signal, async node => {
    const balance = await readBalance(sdk, node, id, address)
    guard()
    checkCurrent()
    ensure(!inspectPending(), 'Check your previous submission first.')
    describeBalance(balance)
    const data = prepare(sdk, balance, destination, amount)
    data.transaction.free()
    review = { data: data.review, started: Date.now() }
    presentReview(data.review)
    say('')
  })
}
async function submit(guard, signal) {
  requirePaymentSource()
  const { data, started } = review
  const { networkId: id, address, raw } = accountData
  const password = $('confirm').value
  const approved = $('consent').checked
  $('submit').reset()
  ensure(approved && !connect, 'Confirm the recipient and network.')
  const valid = () => {
    guard()
    checkCurrent()
    ensure(review?.data === data && !inspectPending(), 'Review the current payment first.')
  }
  try {
    const accepted = await exclusive(id, () => useNode(signal, node => sendReviewed({
      sdk, node, review: data, started, guard: valid,
      useKey: callback => withKey(sdk, raw, id, password, address, callback),
      reserve: pending => {
        valid()
        persist(localStorage, holdKey(id), JSON.stringify(pending))
        inspectPending()
      },
    }), data.url))
    guard()
    $('transfer').reset()
    $('pending').textContent = 'Node acknowledged submission. Check acceptance before sending again.\n' + accepted
    say('Submitted. Refresh to check the selected inputs.')
  } finally {
    resetReview()
    $('available').textContent = 'Refresh for a current balance'
    $('readout').textContent = ''
    show('send', false)
  }
}
function init() {
  const trusted = extension
    ? globalThis.chrome?.runtime?.getURL('') === location.origin + '/'
    : location.origin === WALLET
  ensure(window.top === window && trusted && window.isSecureContext && !location.search &&
    (connect || (!location.hash && ['/', '/index.html'].includes(location.pathname))),
  'Open the official Test Wallet directly.')
  reset()
  if (connect) {
    if (extension) extensionPrompt()
    else popupHandshake(window, prompt)
  } else { show('choose', true); say('') }
  $('network').onchange = selectNetwork
  $('backup').onchange = configureForm
  $('lock').onclick = lock
  $('deny').onclick = () => respond(false)
  $('approve').onclick = () => respond(true)
  $('resolver').onchange = resetSource
  $('clear').onclick = () => run('Checking the local hold…', async guard => {
    const id = choice, reference = $('clear').dataset.reference
    await exclusive(id, () => {
      guard()
      checkCurrent()
      requirePaymentSource()
      ensure(!$('clear').hidden && reference && inspectPending()?.id === reference,
        'Refresh and check the previous submission first.')
      localStorage.removeItem(holdKey(id))
      $('pending').textContent = ''
      resetSource()
      say('Local hold cleared. Refresh before reviewing a new payment.')
    })
  })
  $('refresh').onclick = () => run('Checking the selected test node…', refresh)
  $('cancel').onclick = () => { resetReview(); $('recipient').focus(); say('Review cancelled. Nothing submitted.') }
  $('copy').onclick = () => run('Copying…', async () => {
    checkCurrent()
    await navigator.clipboard.writeText(accountData.address)
    say('Address copied.')
  })
  $('export').onclick = () => run('Preparing encrypted backup…', () => {
    checkCurrent()
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([accountData.raw], { type: 'application/json' }))
    a.download = 'covex-wallet-' + choice + '.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    say('Keep the encrypted download and password separately.')
  })
  for (const [form, text, action] of [
    ['open-form', 'Opening your local wallet…', unlock],
    ['transfer', 'Checking inputs and fee…', quote],
    ['submit', 'Checking current inputs before signing…', submit],
  ]) {
    $(form).onsubmit = event => { event.preventDefault(); run(text, action) }
  }
  window.addEventListener('storage', event => { if (choice && (!event.key || event.key === recordKey(choice) || event.key === holdKey(choice))) lock() })
  window.addEventListener('pagehide', reset)
}
try { init() } catch (e) { say(e instanceof WalletNotice ? e.message : 'Wallet initialization failed.', true) }
