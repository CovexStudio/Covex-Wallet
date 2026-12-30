import { schnorr } from '@noble/curves/secp256k1'
import { sendFeeSompi, quoteWalletFee, enforceWalletFee, P2PK_SIGSCRIPT_BYTES } from '../core/feeMass.js'
import { ensure, network, WalletNotice } from './protocol.mjs'
import { OPERATOR, uint } from './transport.mjs'

const MAX = 2100000000000000000n
const MAX_INPUTS = 24
const HASH = /^[a-f0-9]{64}$/
export const REVIEW_TTL = 90_000
export function amountSompi(text) {
  ensure(typeof text === 'string' && /^(?:0|[1-9]\d{0,10})(?:\.\d{1,8})?$/.test(text),
    'Enter a positive test KAS amount with at most eight decimal places.')
  const [whole, fraction = ''] = text.split('.')
  const value = BigInt(whole + fraction.padEnd(8, '0'))
  ensure(value > 0n && value <= MAX, 'The amount is outside the permitted range.')
  return value
}
export function display(amount) {
  const digits = uint(amount, 'amount').toString().padStart(9, '0')
  return digits.slice(0, -8) + '.' + digits.slice(-8) + ' test KAS'
}
export function publicScript(sdk, id, address) {
  network(id)
  const reason = 'Enter a valid kaspatest public-key address. Script and legacy destinations are unsupported.'
  ensure(typeof address === 'string' && /^kaspatest:[a-z0-9]{61}$/.test(address), reason)
  let a, spk
  try {
    a = new sdk.Address(address)
    ensure(a.toString() === address && a.prefix === 'kaspatest' && a.version === 'PubKey', reason)
    spk = sdk.payToAddressScript(a)
    ensure(spk.version === 0 && /^20[a-f0-9]{64}ac$/.test(spk.script), reason)
    schnorr.utils.lift_x(BigInt('0x' + spk.script.slice(2, -2)))
    return spk.script
  } catch { throw new WalletNotice(reason) }
  finally { a?.free(); spk?.free() }
}
export async function readBalance(sdk, node, id, address) {
  ensure(node.networkId === network(id), 'Wrong network. Start again.')
  const script = publicScript(sdk, id, address)
  const { entries, score } = await node.entries(address)
  const used = new Set(), coins = []
  let amount = 0n, available = 0n, bound = 0n
  for (const row of entries) {
    const { transactionId, index } = row?.outpoint ?? {}
    const key = transactionId + ':' + index
    const u = row?.utxoEntry
    ensure(row?.address === address && u?.scriptPublicKey === '0000' + script &&
      typeof u.isCoinbase === 'boolean' && typeof transactionId === 'string' && HASH.test(transactionId) &&
      Number.isInteger(index) && index >= 0 && index <= 4294967295 && !used.has(key),
    'An output is repeated or does not match this address. No balance is available.')
    used.add(key)
    const value = uint(u.amount, 'output value')
    const age = uint(u.blockDaaScore, 'output score')
    ensure(age > 0n && age <= score && value > 0n && amount + value <= MAX, 'Invalid output age or total.')
    amount += value
    if (u.covenantId != null) { bound += value; continue }
    // The pinned v0 builder numbers input sequences from zero. Keep every
    // selected input mature even when placed last in a full payment.
    if (score - age < (u.isCoinbase ? 1000n : BigInt(MAX_INPUTS))) continue
    available += value
    coins.push({ key, value, transactionId, index, script, blockDaaScore: age, isCoinbase: u.isCoinbase })
  }
  coins.sort((a, b) => a.value === b.value ? (a.key < b.key ? -1 : 1) : a.value > b.value ? -1 : 1)
  return { networkId: id, url: node.url, address, amount, available, bound, coins, score, used }
}

function select(coins, amount) {
  const selected = []
  let total = 0n
  for (const coin of coins.slice(0, MAX_INPUTS)) {
    selected.push(coin)
    total += coin.value
    if (total - amount === sendFeeSompi(selected.length, 1)) return { selected, total, change: 0n }
    const change = total - amount - sendFeeSompi(selected.length, 2)
    if (change >= 3000000n) return { selected, total, change }
  }
  throw new WalletNotice('Insufficient eligible outputs for the amount, fee and change. Use up to 24 inputs and leave 0.03 test KAS for change.')
}

export function asWire(review, raw, signed) {
  const tx = JSON.parse(raw)
  const mismatch = 'Transaction differs from the review. Start a new payment.'
  ensure(review.version === 0 && tx.id === review.id && HASH.test(tx.id) &&
    tx.version === 0 && tx.subnetworkId === '0'.repeat(40) && tx.lockTime === '0' && tx.gas === '0' &&
    tx.mass === review.storageMass && tx.payload === '' && tx.inputs.length === review.inputs.length &&
    tx.outputs.length === review.outputs.length, mismatch)
  const inputs = tx.inputs.map((input, i) => {
    const coin = review.inputs[i]
    ensure(input.transactionId === coin.transactionId && input.index === coin.index && input.sigOpCount === 1 &&
      coin.sequence === i && input.sequence === String(coin.sequence) && input.utxo?.amount === coin.amount &&
      input.utxo?.scriptPublicKey === coin.scriptPublicKey && input.utxo?.isCoinbase === coin.isCoinbase &&
      input.utxo?.blockDaaScore === coin.blockDaaScore && input.utxo?.address === review.from &&
      (signed ? /^41[0-9a-f]{128}01$/.test(input.signatureScript) : input.signatureScript === ''), mismatch)
    return { previousOutpoint: { transactionId: input.transactionId, index: input.index },
      sequence: coin.sequence, signatureScript: input.signatureScript, sigOpCount: 1 }
  })
  const outputs = tx.outputs.map((output, i) => {
    ensure(output.value === review.outputs[i].amount && output.scriptPublicKey === review.outputs[i].scriptPublicKey,
      mismatch)
    ensure(Number.isSafeInteger(Number(output.value)), 'This payment is too large for exact JSON relay. Choose a smaller input.')
    return { value: Number(output.value), scriptPublicKey: output.scriptPublicKey }
  })
  return { version: 0, inputs, outputs, lockTime: 0, gas: 0, subnetworkId: tx.subnetworkId,
    mass: Number(tx.mass), payload: '' }
}

export function prepare(sdk, balance, destination, amount) {
  ensure(balance.url !== OPERATOR, 'The Testnet 14 operator is read-only.')
  const { networkId, address, url, coins } = balance
  const to = publicScript(sdk, networkId, destination)
  const changeScript = publicScript(sdk, networkId, address)
  ensure(destination !== address, 'Choose another test address.')
  const value = amountSompi(amount)
  const { selected, total, change } = select(coins, value)
  const fee = total - value - change
  const inputs = selected.map((c, i) => ({ transactionId: c.transactionId, index: c.index, sequence: i,
    scriptPublicKey: '0000' + c.script, amount: String(c.value), blockDaaScore: String(c.blockDaaScore), isCoinbase: c.isCoinbase }))
  const outputs = [{ address: destination, scriptPublicKey: '0000' + to, amount: String(value) }]
  if (change) outputs.push({ address, scriptPublicKey: '0000' + changeScript, amount: String(change) })
  const quote = quoteWalletFee({ version: 0, payloadLen: 0,
    inputs: inputs.map(c => ({ value: c.amount, scriptLen: 34, sigOps: 1, sigScriptLen: P2PK_SIGSCRIPT_BYTES })),
    outputs: outputs.map(c => ({ value: c.amount, scriptLen: 34 })) })
  if (BigInt(quote.storageMass) > BigInt(quote.storageLimit)) {
    throw new WalletNotice('A payment or change output is too small for the storage limit. Review the amount.')
  }
  enforceWalletFee(quote)
  // Use the SDK's network-neutral v0 encoder. The old Generator does not know TN14.
  // Never substitute another network's settings or normalize away a prior binding.
  const transaction = sdk.createTransaction(selected.map(c => ({
    outpoint: { transactionId: c.transactionId, index: c.index }, address, amount: c.value,
    scriptPublicKey: { version: 0, script: c.script }, blockDaaScore: c.blockDaaScore, isCoinbase: c.isCoinbase,
  })), outputs.map(o => ({ address: o.address, amount: BigInt(o.amount) })), fee)
  try {
    transaction.mass = BigInt(quote.storageMass)
    transaction.finalize()
    const review = Object.freeze({ networkId, url, from: address, version: 0, id: transaction.id, inputs, outputs,
      destination, amount, total: String(total), fee: String(fee), change: String(change), storageMass: quote.storageMass })
    asWire(review, transaction.serializeToSafeJSON(), false)
    return { transaction, review }
  } catch (error) { transaction.free(); throw error }
}

export function checkReview(original, candidate, start, now = Date.now()) {
  ensure(Number.isSafeInteger(start) && now >= start && now - start < REVIEW_TTL, 'The quote expired. Review it again.')
  ensure(JSON.stringify(original) === JSON.stringify(candidate), 'The inputs or payment changed. Review it again.')
}

// This function lives in the trusted wallet only. Site requests cannot invoke it.
export async function sendReviewed({ sdk, node, review, started, useKey, guard, reserve }) {
  ensure(!node.readOnly && node.url !== OPERATOR && review.url !== OPERATOR,
    'The Testnet 14 operator is read-only.')
  guard()
  const fresh = await readBalance(sdk, node, review.networkId, review.from)
  const { transaction, review: candidate } = prepare(sdk, fresh, review.destination, review.amount)
  let signed
  try {
    checkReview(review, candidate, started)
    await node.recheck()
    signed = await useKey(key => {
      guard()
      checkReview(review, candidate, started)
      return sdk.signTransaction(transaction, [key], true)
    })
    const wire = asWire(candidate, signed.serializeToSafeJSON(), true)
    await node.recheck()
    guard()
    checkReview(review, candidate, started)
    reserve({ networkId: candidate.networkId, id: candidate.id,
      points: candidate.inputs.map(c => c.transactionId + ':' + c.index) })
    const result = await node.submit(signed, wire)
    ensure(result?.transactionId === candidate.id, 'The node did not confirm the reviewed transaction ID.')
    return candidate.id
  } finally { signed?.free(); transaction.free() }
}
