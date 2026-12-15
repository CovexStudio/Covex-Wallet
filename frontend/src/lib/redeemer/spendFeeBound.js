export const FEE_RATE_SOMPI_PER_GRAM = 100n;
export const FEE_HARD_LIMIT_SOMPI = 500_000n;
export const FEE_CEILING_SOMPI = 400_000n;
export const FEE_FLOOR_SOMPI = 100_000n;
export const STORAGE_MASS_PARAMETER = 1_000_000_000_000n;

const SIGSCRIPT_PER_SIG = 66n;
const OUTPUT_SCRIPT_BYTES = 35n;

function big(v, fallback = 0n) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^[0-9]+$/.test(v.trim())) return BigInt(v.trim());
  return fallback;
}

export function computeMassForShape(inputs, outputScriptLens, payloadLen) {
  let size = 2n + 8n + 8n + 8n + 20n + 8n + 32n + 8n + big(payloadLen);
  let sigops = 0n;
  for (const [sigLen, ops] of inputs) {
    size += 32n + 4n + 8n + big(sigLen) + 8n;
    sigops += big(ops) * 1000n;
  }
  let spk = 0n;
  for (const l of outputScriptLens) {
    size += 8n + 2n + 8n + big(l);
    spk += (2n + big(l)) * 10n;
  }
  return size + spk + sigops;
}

export function storageMass(inputAmounts, outputs) {
  const C = STORAGE_MASS_PARAMETER;
  let outSum = 0n;
  for (const o of outputs) {
    const v = big(o.amount);
    if (v <= 0n) return C;
    const w = o.covenant ? 2n : 1n;
    outSum += (w * C) / v;
  }
  let inSum = 0n;
  for (const a of inputAmounts) {
    const v = big(a);
    if (v > 0n) inSum += C / v;
  }
  return outSum > inSum ? outSum - inSum : 0n;
}

export function spendFeeCeiling(plan, sigOps = 1) {
  const redeemLen = BigInt(Math.ceil(String(plan?.redeem_hex || '').length / 2));
  const ops = big(sigOps, 1n) || 1n;
  const sigscript = ops * SIGSCRIPT_PER_SIG + 96n + redeemLen + 3n;
  const payloadLen = BigInt(Math.ceil(String(plan?.payload_hex || '').length / 2)) || 16n;
  const compute = computeMassForShape([[sigscript, ops]], [OUTPUT_SCRIPT_BYTES, OUTPUT_SCRIPT_BYTES], payloadLen);
  const inAmt = big(plan?.input?.amount_sompi);
  const outAmt = big(plan?.output_amount_sompi);
  const covenantOut = !!(plan?.output_is_covenant || plan?.covenant_output);
  const storage = inAmt > 0n && outAmt > 0n ? storageMass([inAmt], [{ amount: outAmt, covenant: covenantOut }]) : 0n;
  const mass = compute > storage ? compute : storage;
  const exact = mass * FEE_RATE_SOMPI_PER_GRAM;
  const withMargin = exact + exact / 4n + exact / 10n;
  const bounded = withMargin < FEE_FLOOR_SOMPI ? FEE_FLOOR_SOMPI : withMargin;
  return bounded > FEE_CEILING_SOMPI ? FEE_CEILING_SOMPI : bounded;
}

export function spendFeeWithinBound(plan, sigOps = 1) {
  const fee = big(plan?.fee_sompi, -1n);
  const ceiling = spendFeeCeiling(plan, sigOps);
  return { ok: fee > 0n && fee <= ceiling && fee < FEE_HARD_LIMIT_SOMPI, fee, ceiling };
}
