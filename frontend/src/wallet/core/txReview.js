import { decodeKaspaAddress, encodeKaspaAddress, ADDRESS_VERSION } from '../../lib/multiparty/kaspaAddress.js';

const P2PK = /^20([0-9a-f]{64})ac$/i;
// OpData33 <compressed public key> OpCheckSigECDSA (0xab).
const P2PK_ECDSA = /^21(0[23][0-9a-f]{64})ab$/i;
const P2SH = /^aa20([0-9a-f]{64})87$/i;

function hexToBytes(hex) {
  const h = String(hex || '').toLowerCase();
  if (!/^[0-9a-f]*$/.test(h) || h.length % 2 !== 0) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Recover a mainnet address from a classified script so review can name the recipient. */
export function addressFromScriptHex(scriptHex) {
  const hex = String(scriptHex || '').toLowerCase();
  const bytes = hexToBytes(hex);
  if (!bytes) return '';
  try {
    if (P2SH.test(hex)) {
      return encodeKaspaAddress(bytes.slice(2, 34), { version: ADDRESS_VERSION.SCRIPT_HASH });
    }
    if (P2PK.test(hex)) {
      return encodeKaspaAddress(bytes.slice(1, 33), { version: ADDRESS_VERSION.PUBKEY });
    }
    if (P2PK_ECDSA.test(hex)) {
      return encodeKaspaAddress(bytes.slice(1, 34), { version: ADDRESS_VERSION.PUBKEY_ECDSA });
    }
  } catch {
    return '';
  }
  return '';
}

function toSompi(value, field) {
  let v;
  try {
    v = typeof value === 'bigint' ? value : BigInt(String(value ?? '').trim());
  } catch {
    throw new Error(`${field} is not an integer sompi amount.`);
  }
  if (v < 0n) throw new Error(`${field} is negative.`);
  return v;
}

function classifyScript(scriptHex) {
  const hex = String(scriptHex || '').toLowerCase();
  if (P2PK.test(hex)) return { kind: 'p2pk', verified: true, summary: 'Pay to one schnorr key' };
  if (P2PK_ECDSA.test(hex)) return { kind: 'p2pk-ecdsa', verified: true, summary: 'Pay to one ECDSA key' };
  if (P2SH.test(hex)) return { kind: 'p2sh', verified: true, summary: 'Pay to script hash' };
  return { kind: 'unknown', verified: false, summary: 'Unknown script. It is not summarized.' };
}

function networkOfAddress(address) {
  const text = String(address || '');
  if (text.startsWith('kaspa:')) return 'mainnet';
  if (text.startsWith('kaspatest:')) return 'testnet';
  if (text.startsWith('kaspasim:')) return 'simnet';
  return '';
}

export function decodeBuiltTransaction(built) {
  const inputs = Array.isArray(built?.inputs) ? built.inputs : [];
  const outputs = Array.isArray(built?.outputs) ? built.outputs : [];
  const decodedInputs = inputs.map((input, index) => ({
    index,
    txid: String(input.transactionId || ''),
    outpointIndex: Number(input.index),
    amountSompi: toSompi(input.amountSompi, `input ${index}`),
    scriptHex: String(input.prevSpkHex || ''),
    script: classifyScript(input.prevSpkHex),
  }));
  const decodedOutputs = outputs.map((output, index) => {
    const address = output.address || addressFromScriptHex(output.scriptHex) || '';
    if (address) decodeKaspaAddress(address);
    return {
      index,
      address,
      amountSompi: toSompi(output.valueSompi, `output ${index}`),
      scriptHex: String(output.scriptHex || ''),
      script: classifyScript(output.scriptHex),
      role: index === 0 ? 'recipient' : 'change',
      covenant: output.covenant || null,
    };
  });
  const totalIn = decodedInputs.reduce((sum, row) => sum + row.amountSompi, 0n);
  const totalOut = decodedOutputs.reduce((sum, row) => sum + row.amountSompi, 0n);
  if (totalOut > totalIn) throw new Error('Decoded outputs exceed decoded inputs.');
  const feeSompi = totalIn - totalOut;
  const networks = [...new Set(decodedOutputs.map((row) => networkOfAddress(row.address)).filter(Boolean))];
  const lockTime = built?.lockTime == null ? 0n : toSompi(built.lockTime, 'lockTime');
  const unknownScripts = [...decodedInputs, ...decodedOutputs].filter((row) => !row.script.verified);
  let network = 'unknown';
  if (networks.length === 1) network = networks[0];
  else if (networks.length > 1) network = 'mixed';
  else if (decodedOutputs.length > 0 && unknownScripts.length === 0) network = 'mainnet';
  return {
    version: Number(built?.version ?? 0),
    network,
    inputs: decodedInputs,
    outputs: decodedOutputs,
    recipientSompi: decodedOutputs[0] ? decodedOutputs[0].amountSompi : 0n,
    changeSompi: decodedOutputs[1] ? decodedOutputs[1].amountSompi : 0n,
    totalInSompi: totalIn,
    totalOutSompi: totalOut,
    feeSompi,
    lockTime,
    unknownScripts,
  };
}

function sompiLine(value) {
  const n = BigInt(value);
  const fraction = String(n % 100000000n).padStart(8,'0').replace(/0+$/, '');
  const kas = String(n / 100000000n) + (fraction ? '.' + fraction : '');
  return `${value.toString()} sompi (${kas} KAS)`;
}

export function reviewLines(decoded, action = 'Sign this send') {
  const lines = [
    `Network: ${decoded.network}`,
    `Action requested: ${action}`,
    `Inputs: ${decoded.inputs.length}`,
    ...decoded.inputs.map((row) => `  in ${row.txid}:${row.outpointIndex} ${sompiLine(row.amountSompi)} ${row.script.summary}`),
    `Recipient output: ${decoded.outputs[0] ? `${decoded.outputs[0].address} ${sompiLine(decoded.outputs[0].amountSompi)}` : 'none'}`,
    `Change output: ${decoded.outputs[1] ? `${decoded.outputs[1].address} ${sompiLine(decoded.outputs[1].amountSompi)}` : 'none'}`,
    `Amount: ${sompiLine(decoded.recipientSompi)}`,
    `Fee: ${sompiLine(decoded.feeSompi)}`,
    `Lock time: ${decoded.lockTime.toString()}`,
  ];
  if (decoded.unknownScripts.length) {
    lines.push('Unknown scripts are present and are not treated as verified covenants.');
    decoded.unknownScripts.forEach((row) => {
      lines.push(`  unknown ${row.scriptHex || '(empty)'}`);
    });
  }
  return lines;
}

export function reviewBuiltTransaction(built, intended = {}, action = 'Sign this send') {
  const decoded = decodeBuiltTransaction(built);
  const issues = [];
  const builtFee = built?.feeSompi == null ? null : toSompi(built.feeSompi, 'feeSompi');
  const foldedDust = built?.foldedDustSompi == null ? 0n : toSompi(built.foldedDustSompi, 'foldedDustSompi');
  const disclosedFee = builtFee == null ? null : builtFee + foldedDust;
  if (intended.network && intended.network !== decoded.network) {
    issues.push(`Wrong network: review is ${decoded.network}, request was ${intended.network}.`);
  }
  if (intended.amountSompi != null && toSompi(intended.amountSompi, 'intended amount') !== decoded.recipientSompi) {
    issues.push('Recipient amount does not match the amount used to build this transaction.');
  }
  if (intended.feeSompi != null) {
    const intendedFee = toSompi(intended.feeSompi, 'intended fee');
    if (intendedFee !== decoded.feeSompi && intendedFee + foldedDust !== decoded.feeSompi) {
      issues.push('Fee does not match the fee used to build this transaction.');
    }
  }
  if (disclosedFee != null && disclosedFee !== decoded.feeSompi) {
    issues.push('Decoded fee does not match the fee used to build this transaction.');
  }
  if (intended.toAddress && decoded.outputs[0] && intended.toAddress !== decoded.outputs[0].address) {
    issues.push('Recipient address does not match the address used to build this transaction.');
  }
  if (intended.changeAddress && decoded.outputs[1] && intended.changeAddress !== decoded.outputs[1].address) {
    issues.push('Change address does not match the address used to build this transaction.');
  }
  if (decoded.unknownScripts.length) {
    issues.push('Unknown script data is present. Signing is refused until the script is verified.');
  }
  if (decoded.version === 0 && decoded.outputs.some((o) => o.covenant)) {
    issues.push('Version 0 transactions cannot carry covenant bindings.');
  }
  for (const out of decoded.outputs) {
    if (!out.covenant) continue;
    const cov = out.covenant;
    const id = String(cov.covenantId || '').trim().toLowerCase();
    const auth = cov.authorizingInput;
    if (!/^[0-9a-f]{64}$/.test(id)) {
      issues.push(`Output ${out.index} carries an invalid covenantId.`);
    }
    if (!Number.isInteger(auth) || auth < 0 || auth >= decoded.inputs.length) {
      issues.push(`Output ${out.index} authorizingInput is outside the transaction inputs.`);
    }
  }
  if (decoded.network !== 'mainnet') {
    issues.push('This wallet signs mainnet transactions only.');
  }
  return {
    ok: issues.length === 0,
    issues,
    decoded,
    lines: reviewLines(decoded, action),
    error: issues[0] || '',
  };
}

export function assertReviewAllowsSign(review) {
  if (!review || review.ok !== true) {
    throw new Error(review?.error || 'Transaction review refused signing.');
  }
  return review;
}
