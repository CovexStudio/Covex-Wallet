const MAX_U64 = (1n << 64n) - 1n;

/** Read protocol integers without coercing booleans, rounding, or accepting a numeric prefix. */
export function uint64(value) {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) return null;
  if (typeof value === 'string') {
    value = value.trim();
    if (!/^[0-9]{1,20}$/.test(value)) return null;
  } else if (typeof value !== 'number' && typeof value !== 'bigint') return null;
  const n = BigInt(value);
  return n >= 0n && n <= MAX_U64 ? n : null;
}

/** For existing JSON fields whose protocol requires a JavaScript-safe number. */
export function safeUint(value) {
  const n = uint64(value);
  return n !== null && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}
