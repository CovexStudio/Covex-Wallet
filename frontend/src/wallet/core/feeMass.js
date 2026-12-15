// feeMass.js - mass-based minimum fees for the wallet's OWN transactions, in pure JS.
//
// WHY, dated: on 2026-08-18 the node rejected a covenant deploy carrying the flat 10000-sompi
// fee as "not standard: transaction has 20000 fees which is under the required amount of
// 211500 for compute mass 2115". The wallet's sends and native covenant claims priced
// themselves with the same flat constant, so every one of them would have died the same
// death on its first real broadcast. The node prices transactions by COMPUTE MASS; so does
// this module now.
//
// THE ARITHMETIC IS THE CONSENSUS CALCULATOR'S, restated over a transaction's SHAPE (byte
// lengths and sig-op counts) so a fee exists before any signature does. The backend carries
// the same restatement (covenant_builder.rs compute_mass_for_shape), pinned there against the
// vendored consensus MassCalculator on a constructed transaction AND against the node's own
// number for the rejected deploy (mass 2115, exactly). The vitest beside this file pins THIS
// copy to those same two numbers, so the three implementations cannot drift apart silently.
//
// PURE JS, NO WASM: this module ships in the wallet bundle, whose build refuses the wasm
// outright, and the noBareWasm sweep covers this file.

// Consensus mass parameters (vendored kaspa-consensus-core params.rs, mainnet).
export const MASS_PER_TX_BYTE = 1n;
export const MASS_PER_SCRIPT_PUB_KEY_BYTE = 10n;
export const MASS_PER_SIG_OP = 1000n;

/** Schnorr signature script: one push of 65 bytes (64-byte signature + sighash type). */
export const P2PK_SIGSCRIPT_BYTES = 66n;
/** KIP-22 P2SH spend: push65 plus push of the 34-byte `<P> OP_CHECKSIG` redeem. */
export const KIP22_SIGSCRIPT_BYTES = 101n;

/** Sompi this node demands per gram of compute mass: 211500 / 2115 = 100, read straight off
 *  the 2026-08-18 rejection. A constant rather than a discovery because the wallet must be
 *  able to price a transaction offline; the 25% margin below absorbs small policy drift. */
export const FEE_SOMPI_PER_GRAM = 100n;

/** Toccata normalized transient mass is 2 grams per serialized byte. The mempool fee floor is
 *  100 sompi * max(compute grams, 2 * bytes). A 9646-byte Lucky redeem died at
 *  "1741750 fees ... under the required amount of 2040800 for normalized transient mass 20408". */
export const NORMALIZED_TRANSIENT_PER_BYTE = 2n;

/** The historic flat floor. No fee is ever below what every earlier transaction paid. */
export const MIN_FEE_SOMPI = 10000n;

const big = (v, what) => {
  const b = typeof v === 'bigint' ? v : BigInt(v);
  if (b < 0n) throw new Error(`${what} cannot be negative`);
  return b;
};

/**
 * Compute mass of a transaction SHAPE, term for term the consensus formula.
 *
 * @param {Array<{sigScriptLen: number|bigint, sigOps: number|bigint}>} inputs
 * @param {Array<number|bigint>} outputScriptLens - script (not spk-envelope) length per output
 * @param {number|bigint} payloadLen
 * @returns {bigint}
 */
export function massAndSizeForShape(inputs, outputScriptLens, payloadLen) {
  // transaction_estimated_serialized_size: version(2) + input count(8) + output count(8)
  // + lock time(8) + subnetwork(20) + gas(8) + payload hash(32) + payload len(8) + payload.
  let size = 2n + 8n + 8n + 8n + 20n + 8n + 32n + 8n + big(payloadLen, 'payloadLen');
  let sigops = 0n;
  for (const inp of inputs) {
    size += 32n + 4n + 8n + big(inp.sigScriptLen, 'sigScriptLen') + 8n;
    sigops += big(inp.sigOps, 'sigOps');
  }
  let spkMass = 0n;
  for (const len of outputScriptLens) {
    const l = big(len, 'outputScriptLen');
    size += 8n + 2n + 8n + l;
    spkMass += (2n + l) * MASS_PER_SCRIPT_PUB_KEY_BYTE;
  }
  return {
    size,
    mass: size * MASS_PER_TX_BYTE + spkMass + sigops * MASS_PER_SIG_OP,
  };
}

export function computeMassForShape(inputs, outputScriptLens, payloadLen) {
  return massAndSizeForShape(inputs, outputScriptLens, payloadLen).mass;
}

/** Minimum relayable fee for a mass, with the same 25% margin and floor the backend applies:
 *  too HIGH becomes a slightly smaller change output, too LOW is a transaction that dies at
 *  the node with an error blaming the signature. After Toccata the node also charges
 *  normalized transient mass (2 grams per serialized byte). Pass that size so a large
 *  redeem is not underpriced against compute mass alone. */
export function minStandardFeeSompi(mass, serializedBytes = 0n) {
  const compute = big(mass, 'mass');
  const transient = big(serializedBytes, 'serializedBytes') * NORMALIZED_TRANSIENT_PER_BYTE;
  const used = compute > transient ? compute : transient;
  const exact = used * FEE_SOMPI_PER_GRAM;
  const withMargin = exact + exact / 4n;
  return withMargin > MIN_FEE_SOMPI ? withMargin : MIN_FEE_SOMPI;
}

export function minStandardFeeForShape(inputs, outputScriptLens, payloadLen) {
  const { mass, size } = massAndSizeForShape(inputs, outputScriptLens, payloadLen);
  return minStandardFeeSompi(mass, size);
}

/**
 * Fee for a plain wallet send: N schnorr inputs (P2PK or KIP-22 P2SH), a payment output
 * and optional change output, no payload. P2PK outputs are 34 bytes; P2SH change is 35.
 */
export function sendFeeSompi(inputCount, outputCount = 2, inputKinds = null, payloadLen = 0) {
  const n = Math.max(1, Number(inputCount) || 1);
  const outputs = Number(outputCount);
  if (!Number.isInteger(outputs) || outputs < 1 || outputs > 2) {
    throw new Error('A plain send must have one or two outputs.');
  }
  const kinds = Array.isArray(inputKinds) && inputKinds.length > 0
    ? inputKinds
    : Array.from({ length: n }, () => 'p2pk');
  while (kinds.length < n) kinds.push(kinds[kinds.length - 1] || 'p2pk');
  const inputs = Array.from({ length: n }, (_, i) => ({
    sigScriptLen: kinds[i] === 'kip22' ? KIP22_SIGSCRIPT_BYTES : P2PK_SIGSCRIPT_BYTES,
    sigOps: 1,
  }));
  const hasP2shChange = kinds.includes('kip22') && outputs === 2;
  const outputLens = Array.from({ length: outputs }, (_, i) => (
    i === 1 && hasP2shChange ? 35 : 34
  ));
  // payloadLen is 0 for a plain send (unchanged fee); a payment note adds its bytes (owner t184u).
  return minStandardFeeForShape(inputs, outputLens, payloadLen);
}

/**
 * Fee for a native covenant claim: each P2SH input carries the satisfier (bounded per sig-op,
 * plus preimage headroom) and the pushed redeem, followed by one destination output and the
 * wallet's covenant-spend marker payload.
 *
 * @param {number} redeemLen - redeem script bytes
 * @param {number} [sigOps=1]
 * @param {number} [payloadLen=27] - length of COVENANT_SPEND_PAYLOAD
 * @param {number} [inputCount=1]
 */
export function covenantClaimFeeSompi(redeemLen, sigOps = 1, payloadLen = 27, inputCount = 1) {
  const ops = Math.max(1, Number(sigOps) || 1);
  const count = Math.max(1, Number(inputCount) || 1);
  const sigScriptLen = BigInt(ops) * P2PK_SIGSCRIPT_BYTES + 96n + BigInt(Math.max(0, Number(redeemLen) || 0)) + 3n;
  const inputs = Array.from({ length: count }, () => ({ sigScriptLen, sigOps: ops }));
  return minStandardFeeForShape(inputs, [34], payloadLen);
}
