// requestReview.js - plain-words review of a covenant signing request (task R6-T6).
//
// Presentation only. It reads the SAME transaction the signer will hash (parseSafeJsonTx), so
// every role it shows comes from the transaction itself: which coins are this wallet's, which
// are covenant coins, and for every output whether it continues the covenant, pays this wallet,
// or pays someone else. The entry name and arguments are the only facts the requesting site
// supplies (options.covexReview); they are labelled as the site's description and checked
// against the transaction where they can be. Signing is unchanged and lives in signPskt.js.
// Graded by frontend/src/wallet/hosted/__tests__/walletRequestReview.test.js.

import { parseSafeJsonTx } from '../../frontend/src/wallet/ext/signPskt.js';
import { addressFromScriptHex } from '../../frontend/src/wallet/core/txReview.js';
import { formatKas, middleTruncate } from './walletView.js';
import { sighashWords } from '../../frontend/src/wallet/core/sighash.js';

const P2SH = /^aa20[0-9a-f]{64}87$/;
const P2PK = /^(20[0-9a-f]{64}ac|21[0-9a-f]{66}ab)$/;
const HIGH_FEE_SOMPI = 100000000n;

/** An internal entry name (snake or camel case, leading underscores) read as words. */
export function entryLabel(name) {
  const raw = String(name ?? '').trim().replace(/^_+/, '').slice(0, 64);
  if (!raw) return '';
  const words = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : '';
}

function cleanText(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function siteDescription(options) {
  const raw = options && typeof options === 'object' ? options.covexReview : null;
  if (!raw || typeof raw !== 'object') return null;
  const args = Array.isArray(raw.args) ? raw.args : [];
  // The covenant fee the site says its contract keeps, in basis points (Covex games list 0 to
  // 5000, so 0% to 50%). Shown as the site's description; the covenant script enforces it.
  let feeBps = null;
  if (raw.feeBps !== undefined && raw.feeBps !== null && raw.feeBps !== '') {
    const n = Number(raw.feeBps);
    feeBps = Number.isInteger(n) && n >= 0 && n <= 10000 ? n : NaN;
  }
  // Wallet stream G2: a co-signed spend says how many signatures it holds and who it waits on.
  // Shown as the site's description; the wallet still signs only what the transaction says.
  let cosign = null;
  if (raw.cosign && typeof raw.cosign === 'object') {
    const needed = Number(raw.cosign.needed);
    const signed = Number(raw.cosign.signed);
    if (Number.isInteger(needed) && needed > 0 && needed < 1000 && Number.isInteger(signed) && signed >= 0 && signed <= needed) {
      cosign = {
        needed, signed,
        waiting: (Array.isArray(raw.cosign.waiting) ? raw.cosign.waiting : []).slice(0, 12).map((w) => cleanText(w, 80)).filter(Boolean),
      };
    }
  }
  const story = (Array.isArray(raw.story) ? raw.story : []).slice(0, 16).map((t) => cleanText(t, 240)).filter(Boolean);
  return {
    cosign,
    story,
    entry: cleanText(raw.entry, 64),
    entryLabel: entryLabel(raw.entry),
    game: cleanText(raw.game, 64),
    feeBps,
    covenantId: cleanText(raw.covenantId, 80).toLowerCase(),
    args: args.map((arg, index) => ({
      name: cleanText(arg?.name, 64) || `Argument ${index + 1}`,
      type: cleanText(arg?.type, 32),
      value: cleanText(arg?.value, 600),
    })),
  };
}

const OUTPUT_PLAIN = {
  continues: 'Stays locked under the covenant rules as its next coin.',
  yours: 'Arrives in this wallet.',
  'other-key': 'Goes to another key, not this wallet.',
  'other-script': 'Locks into a different covenant or script.',
  unknown: 'Covex Wallet cannot read this script or say who can spend it.',
};

const OUTPUT_TITLE = {
  continues: 'Continues the covenant',
  yours: 'Pays you',
  'other-key': 'Pays another key',
  'other-script': 'Another covenant or script',
  unknown: 'Unknown script',
};

const INPUT_TITLE = {
  yours: 'Your coin',
  covenant: 'Covenant coin',
  other: 'Another key\'s coin',
};

/**
 * @param {{ txJsonString: string, options?: object, walletAddresses: string[], walletXonly?: string }} req
 */
export function reviewSignRequest({ txJsonString, options, walletAddresses, walletXonly = '' }) {
  const tx = parseSafeJsonTx(txJsonString);
  const mine = new Set((walletAddresses || []).filter(Boolean));
  const signList = Array.isArray(options?.signInputs) ? options.signInputs : [];
  const signing = new Set(signList.map((entry) => Number(entry && typeof entry === 'object' ? entry.index : entry)));
  // Wallet stream G10: the signature type and scheme of each signed coin.
  const signKind = new Map(signList.map((entry) => {
    const o = entry && typeof entry === 'object' ? entry : { index: entry };
    const t = Number(o.sighashType ?? o.sighash_type ?? 1);
    return [Number(o.index), { sighashType: Number.isInteger(t) ? t : 1, scheme: o.scheme === 'ecdsa' ? 'ecdsa' : 'schnorr' }];
  }));

  const inputs = tx.inputs.map((input, index) => {
    const scriptHex = String(input.prevSpkHex || '').toLowerCase();
    const address = addressFromScriptHex(scriptHex);
    const kind = address && mine.has(address) ? 'yours' : P2SH.test(scriptHex) ? 'covenant' : 'other';
    return {
      index,
      address,
      scriptHex,
      kind,
      title: INPUT_TITLE[kind],
      amountSompi: BigInt(input.amountSompi),
      sigOpCount: input.sigOpCount,
      computeBudget: input.computeBudget ?? null,
      covenantId: input.covenantId || '',
      signing: signing.has(index),
      sighashType: signing.has(index) ? signKind.get(index).sighashType : null,
      scheme: signing.has(index) ? signKind.get(index).scheme : null,
      outpoint: `${input.transactionId}:${input.index}`,
    };
  });
  const covenantScripts = new Set(inputs.filter((i) => i.kind === 'covenant').map((i) => i.scriptHex));

  const covenantIds = [];
  const inputCovenantIds = new Set(inputs.map((i) => i.covenantId).filter(Boolean));
  const covenantIdsKnown = inputs.filter((i) => i.kind === 'covenant').every((i) => i.covenantId);
  const outputs = tx.outputs.map((output, index) => {
    const scriptHex = String(output.scriptHex || '').toLowerCase();
    const address = addressFromScriptHex(scriptHex);
    const binding = output.covenant && output.covenant.covenantId ? output.covenant : null;
    let role;
    if (binding) role = 'continues';
    else if (covenantScripts.has(scriptHex)) role = 'continues';
    else if (address && mine.has(address)) role = 'yours';
    else if (P2PK.test(scriptHex)) role = 'other-key';
    else if (P2SH.test(scriptHex)) role = 'other-script';
    else role = 'unknown';
    const covenantId = binding ? String(binding.covenantId).toLowerCase() : '';
    if (covenantId && !covenantIds.includes(covenantId)) covenantIds.push(covenantId);
    // A bound output whose covenant id no spent coin carries is the genesis of a new covenant
    // (KIP-20: the id is derived from this transaction's own outpoint). Only said when the
    // inputs' covenant ids are known; otherwise the binding is shown without that claim.
    const createsCovenant = Boolean(covenantId) && tx.version >= 1
      && covenantIdsKnown
      && !inputCovenantIds.has(covenantId);
    return {
      index,
      role,
      createsCovenant,
      title: createsCovenant ? 'Creates a covenant coin' : OUTPUT_TITLE[role],
      plain: OUTPUT_PLAIN[role],
      address,
      scriptHex,
      amountSompi: BigInt(output.valueSompi),
      covenantId,
      authorizingInput: binding ? Number(binding.authorizingInput) : null,
    };
  });

  const sum = (list) => list.reduce((acc, item) => acc + item.amountSompi, 0n);
  const totalIn = sum(inputs);
  const totalOut = sum(outputs);
  const fromWallet = sum(inputs.filter((i) => i.kind === 'yours'));
  const toWallet = sum(outputs.filter((o) => o.role === 'yours'));
  const covenantIn = sum(inputs.filter((i) => i.kind === 'covenant'));
  const continuing = sum(outputs.filter((o) => o.role === 'continues'));
  const net = toWallet - fromWallet;
  const fee = totalIn - totalOut;

  const site = siteDescription(options);
  const warnings = [];
  // Game value: what this transaction leaves locked under the covenant rules (the next coin of
  // the game, or a new game's opening coin). Read from the outputs, not from the site.
  const gameValue = sum(outputs.filter((o) => o.role === 'continues'));
  let covenantFee = null;
  if (site && site.feeBps !== null) {
    if (Number.isNaN(site.feeBps)) {
      warnings.push('The page sent a covenant fee that is not a whole number of basis points from 0 to 10000.');
    } else {
      covenantFee = {
        bps: site.feeBps,
        percent: `${(site.feeBps / 100).toFixed(2).replace(/\.?0+$/, '')}%`,
        // Of the game value at stake, rounded down like integer script math.
        ofGameValueSompi: ((gameValue * BigInt(site.feeBps)) / 10000n).toString(),
      };
    }
  }
  if (outputs.some((o) => o.role === 'unknown')) {
    warnings.push('One or more outputs use a script Covex Wallet cannot read. Only approve if you trust the page.');
  }
  if (inputs.some((i) => i.signing && i.kind === 'other')) {
    warnings.push('This request asks this wallet to sign a coin that is neither yours nor a covenant coin.');
  }
  if (fee > HIGH_FEE_SOMPI) warnings.push(`The network fee is high: ${formatKas(fee)}.`);
  if (site?.covenantId && covenantIds.length && !covenantIds.includes(site.covenantId)) {
    warnings.push(`The page named covenant ${middleTruncate(site.covenantId, 10, 6)}, but the transaction binds ${middleTruncate(covenantIds[0], 10, 6)}.`);
  }
  if (tx.version >= 1 && inputs.some((i) => i.kind === 'covenant' && i.computeBudget != null && i.sigOpCount !== 0)) {
    warnings.push('Version 1 covenant input with a compute budget also has a non-zero sigOpCount.');
  }
  if (tx.version >= 1 && inputs.some((i) => i.signing && i.kind === 'covenant' && i.computeBudget == null)) {
    warnings.push('A version 1 covenant coin is signed without a compute budget. The network may refuse this transaction.');
  }
  if (outputs.some((o) => o.authorizingInput != null && (!Number.isInteger(o.authorizingInput) || o.authorizingInput < 0 || o.authorizingInput >= inputs.length))) {
    warnings.push('An output covenant binding points outside the transaction inputs.');
  }
  if (site && walletXonly) {
    for (const arg of site.args) {
      if (arg.value.toLowerCase() === walletXonly.toLowerCase()) arg.note = 'This is your key.';
    }
  }

  // Wallet stream G10: any signature that leaves part of the transaction open is said in words.
  const signatureKinds = [];
  for (const input of inputs) {
    if (!input.signing) continue;
    let words;
    try { words = sighashWords(input.sighashType, { inputIndex: input.index, outputCount: outputs.length }); } catch { words = null; }
    if (!words) { warnings.push(`Coin ${input.index + 1} asks for a signature type Kaspa does not allow.`); continue; }
    if (input.sighashType !== 1 || input.scheme === 'ecdsa') {
      signatureKinds.push({ index: input.index, scheme: input.scheme, ...words });
      if (words.risky) warnings.push(`Coin ${input.index + 1}: ${words.outputs}`);
    }
  }
  const sealsAll = signatureKinds.every((k) => k.type === 1);

  // Plain words, from the transaction itself: which rule, from where, to where, how much.
  const short = (a) => (a ? middleTruncate(a, 14, 8) : 'a script with no address');
  const plainLines = [];
  if (site?.entryLabel) {
    const at = inputs.find((i) => i.kind === 'covenant');
    plainLines.push(`Runs the covenant rule "${site.entryLabel}"${at ? ` of ${short(at.address)}` : ''}.`);
  }
  const groupBy = (list, key) => {
    const m = new Map();
    for (const x of list) { const k = key(x); m.set(k, { first: m.get(k)?.first || x, n: (m.get(k)?.n || 0) + 1, sum: (m.get(k)?.sum || 0n) + x.amountSompi }); }
    return [...m.values()];
  };
  const hasWalletChange = fromWallet > 0n && toWallet > 0n && net < 0n;
  if (hasWalletChange) {
    plainLines.push(`Net leaving this wallet: ${formatKas(-net)} (uses ${formatKas(fromWallet)} from this wallet as the source and returns ${formatKas(toWallet)} change).`);
  }
  for (const g of groupBy(inputs, (i) => `${i.kind}:${i.address}`)) {
    const coinsWord = g.n === 1 ? 'a coin' : `${g.n} coins`;
    if (g.first.kind === 'yours') plainLines.push(hasWalletChange ? `Uses ${formatKas(g.sum)} from this wallet (${coinsWord}) as the input coin.` : `Takes ${formatKas(g.sum)} from this wallet (${coinsWord}).`);
    else if (g.first.kind === 'covenant') plainLines.push(`Takes ${formatKas(g.sum)} from the covenant at ${short(g.first.address)} (${coinsWord}).`);
    else plainLines.push(`Takes ${formatKas(g.sum)} from another key's coin at ${short(g.first.address)}.`);
  }
  for (const o of outputs) {
    if (o.createsCovenant) plainLines.push(`Locks ${formatKas(o.amountSompi)} into a new covenant coin at ${short(o.address)}.`);
    else if (o.role === 'continues') plainLines.push(`Keeps ${formatKas(o.amountSompi)} locked under the covenant rules at ${short(o.address)}.`);
    else if (o.role === 'yours') plainLines.push(hasWalletChange ? `Returns ${formatKas(o.amountSompi)} change to this wallet.` : `Pays ${formatKas(o.amountSompi)} to this wallet.`);
    else if (o.role === 'other-key') plainLines.push(`Pays ${formatKas(o.amountSompi)} to ${short(o.address)}, which is not this wallet.`);
    else if (o.role === 'other-script') plainLines.push(`Locks ${formatKas(o.amountSompi)} into another covenant or script at ${short(o.address)}.`);
    else plainLines.push(`Sends ${formatKas(o.amountSompi)} to a script Covex Wallet cannot read.`);
  }
  if (fee >= 0n) plainLines.push(`Pays ${formatKas(fee)} as the network fee.`);
  if (site?.cosign) {
    plainLines.push(`Needs ${site.cosign.needed} signatures in all. ${site.cosign.signed} ${site.cosign.signed === 1 ? 'is' : 'are'} in so far, and this wallet adds its own.`);
  }

  let headline;
  if (net < 0n) headline = { tone: 'out', amountSompi: (-net).toString(), caption: 'Leaves this wallet, fee included' };
  else if (net > 0n) headline = { tone: 'in', amountSompi: net.toString(), caption: 'Comes to this wallet' };
  else headline = { tone: 'none', amountSompi: '0', caption: 'No KAS leaves this wallet' };

  const signsCovenant = inputs.some((i) => i.signing && i.kind === 'covenant');
  const summaryLine = signsCovenant
    ? `This wallet signs ${inputs.filter((i) => i.signing && i.kind === 'covenant').length === 1 ? 'a covenant coin' : 'covenant coins'} it is a key for.`
    : 'This wallet signs its own coins in a transaction the page built.';

  const versionLabel = tx.version >= 1
    ? `Version ${tx.version} (Kaspa covenant transaction)`
    : 'Version 0 (classic Kaspa transaction)';
  return {
    version: tx.version,
    versionLabel,
    game: site?.game || '',
    gameValueSompi: gameValue.toString(),
    covenantFee,
    createsCovenant: outputs.some((o) => o.createsCovenant),
    lockTime: tx.lockTime,
    gas: tx.gas,
    isCovenant: covenantScripts.size > 0 || covenantIds.length > 0,
    signsCovenant,
    summaryLine,
    site,
    covenantIds,
    covenantAddresses: inputs.filter((i) => i.kind === 'covenant').map((i) => i.address).filter(Boolean),
    inputs,
    outputs,
    totals: {
      totalInSompi: totalIn.toString(),
      totalOutSompi: totalOut.toString(),
      fromWalletSompi: fromWallet.toString(),
      toWalletSompi: toWallet.toString(),
      covenantInSompi: covenantIn.toString(),
      continuingSompi: continuing.toString(),
      netSompi: net.toString(),
      feeSompi: fee.toString(),
    },
    headline,
    warnings,
    plainLines,
    signatureKinds,
    sealsAll,
    cosign: site?.cosign || null,
    story: site?.story || [],
  };
}
