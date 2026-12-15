// Witness fields a Kaspa redeem pops, from rusty-kaspa v2.0.1
// crypto/txscript/src/opcodes/mod.rs. A push supplies its own data.
// An opcode with a fixed pop count names the items the satisfier must
// push when the script does not already have them. OpPick and OpRoll are
// fixed only when the index is the small integer just pushed.
// OpIfDup, OpZkPrecompile, and the multisig family stay unfixed:
// their counts sit on the stack. This module does not fund an address
// and does not treat opcode 0xa6 as a proof.

const MAX_PUSH = 1_000_000;

// need = items consumed. net = stack change after those items are present.
// roles are bottom to top, one per consumed item, when the names are known.
const EFFECT = new Map([
  [0x50, { fail: 'OpReserved' }],
  [0x61, { need: 0, net: 0 }],
  [0x62, { fail: 'OpVer' }],
  [0x63, { branch: 'if' }],
  [0x64, { branch: 'notif' }],
  [0x67, { branch: 'else' }],
  [0x68, { branch: 'endif' }],
  [0x69, { need: 1, net: -1, roles: ['value'] }],
  [0x6a, { fail: 'OpReturn' }],
  [0x6b, { need: 1, net: -1, alt: 1 }],
  [0x6c, { fromAlt: true }],
  [0x6d, { need: 2, net: -2 }],
  [0x6e, { need: 2, net: 2 }],
  [0x6f, { need: 3, net: 3 }],
  [0x70, { need: 4, net: 2 }],
  [0x71, { need: 6, net: 0 }],
  [0x72, { need: 4, net: 0 }],
  [0x73, { open: 'OpIfDup' }],
  [0x74, { need: 0, net: 1 }],
  [0x75, { need: 1, net: -1, roles: ['value'] }],
  [0x76, { need: 1, net: 1 }],
  [0x77, { need: 2, net: -1 }],
  [0x78, { need: 2, net: 1 }],
  [0x79, { pick: true }],
  [0x7a, { roll: true }],
  [0x7b, { need: 3, net: 0 }],
  [0x7c, { need: 2, net: 0 }],
  [0x7d, { need: 2, net: 1 }],
  [0x7e, { need: 2, net: -1 }],
  [0x7f, { need: 3, net: -2 }],
  [0x82, { need: 1, net: 1 }],
  [0x83, { need: 1, net: 0 }],
  [0x84, { need: 2, net: -1 }],
  [0x85, { need: 2, net: -1 }],
  [0x86, { need: 2, net: -1 }],
  [0x87, { need: 2, net: -1 }],
  [0x88, { need: 2, net: -2 }],
  [0x89, { fail: 'OpReserved1' }],
  [0x8a, { fail: 'OpReserved2' }],
  [0x8b, { need: 1, net: 0 }],
  [0x8c, { need: 1, net: 0 }],
  [0x8f, { need: 1, net: 0 }],
  [0x90, { need: 1, net: 0 }],
  [0x91, { need: 1, net: 0 }],
  [0x92, { need: 1, net: 0 }],
  [0x93, { need: 2, net: -1 }],
  [0x94, { need: 2, net: -1 }],
  [0x95, { need: 2, net: -1 }],
  [0x96, { need: 2, net: -1 }],
  [0x97, { need: 2, net: -1 }],
  [0x9a, { need: 2, net: -1 }],
  [0x9b, { need: 2, net: -1 }],
  [0x9c, { need: 2, net: -1 }],
  [0x9d, { need: 2, net: -2 }],
  [0x9e, { need: 2, net: -1 }],
  [0x9f, { need: 2, net: -1 }],
  [0xa0, { need: 2, net: -1 }],
  [0xa1, { need: 2, net: -1 }],
  [0xa2, { need: 2, net: -1 }],
  [0xa3, { need: 2, net: -1 }],
  [0xa4, { need: 2, net: -1 }],
  [0xa5, { need: 3, net: -2 }],
  [0xa6, { open: 'OpZkPrecompile' }],
  [0xa7, { need: 2, net: -1, roles: ['data', 'key'] }],
  [0xa8, { need: 1, net: 0, roles: ['preimage'] }],
  [0xa9, { open: 'OpCheckMultiSigECDSA' }],
  [0xaa, { need: 1, net: 0, roles: ['preimage'] }],
  [0xab, { need: 2, net: -1, roles: ['signature', 'public key'] }],
  [0xac, { need: 2, net: -1, roles: ['signature', 'public key'] }],
  [0xad, { need: 2, net: -2, roles: ['signature', 'public key'] }],
  [0xae, { open: 'OpCheckMultiSig' }],
  [0xaf, { open: 'OpCheckMultiSigVerify' }],
  [0xb0, { need: 1, net: -1, roles: ['lock time'] }],
  [0xb1, { need: 1, net: -1, roles: ['sequence'] }],
  [0xb2, { need: 0, net: 1 }],
  [0xb3, { need: 0, net: 1 }],
  [0xb4, { need: 0, net: 1 }],
  [0xb5, { need: 0, net: 1 }],
  [0xb6, { need: 0, net: 1 }],
  [0xb7, { need: 0, net: 1 }],
  [0xb8, { need: 2, net: -1 }],
  [0xb9, { need: 0, net: 1 }],
  [0xba, { need: 1, net: 0, roles: ['input index'] }],
  [0xbb, { need: 1, net: 0, roles: ['input index'] }],
  [0xbc, { need: 3, net: -2 }],
  [0xbd, { need: 1, net: 0, roles: ['input index'] }],
  [0xbe, { need: 1, net: 0, roles: ['input index'] }],
  [0xbf, { need: 1, net: 0, roles: ['input index'] }],
  [0xc0, { need: 1, net: 0, roles: ['input index'] }],
  [0xc1, { need: 1, net: 0, roles: ['input index'] }],
  [0xc2, { need: 1, net: 0, roles: ['output index'] }],
  [0xc3, { need: 1, net: 0, roles: ['output index'] }],
  [0xc4, { need: 0, net: 1 }],
  [0xc5, { need: 1, net: 0, roles: ['input index'] }],
  [0xc6, { need: 3, net: -2 }],
  [0xc7, { need: 1, net: 0, roles: ['output index'] }],
  [0xc8, { need: 3, net: -2 }],
  [0xc9, { need: 1, net: 0, roles: ['input index'] }],
  [0xcb, { need: 1, net: 0, roles: ['input index'] }],
  [0xcc, { need: 2, net: -1 }],
  [0xcd, { need: 2, net: -1, roles: ['number', 'width'] }],
  [0xce, { need: 1, net: 0, roles: ['number'] }],
  [0xcf, { need: 1, net: 0, roles: ['input index'] }],
  [0xd0, { need: 1, net: 0, roles: ['covenant id'] }],
  [0xd1, { need: 2, net: -1, roles: ['covenant id', 'index'] }],
  [0xd2, { need: 1, net: 0, roles: ['covenant id'] }],
  [0xd3, { need: 2, net: -1, roles: ['covenant id', 'index'] }],
  [0xd4, { need: 1, net: 0, roles: ['block id'] }],
  [0xd5, { need: 1, net: 0, roles: ['output index'] }],
  [0xd6, { need: 1, net: 0, roles: ['output index'] }],
  [0xd7, { need: 3, net: -2, roles: ['signature', 'message', 'public key'] }],
  [0xd8, { need: 3, net: -2, roles: ['signature', 'message', 'public key'] }],
  [0xd9, { need: 1, net: 0, roles: ['preimage'] }],
  [0xda, { need: 2, net: -1, roles: ['data', 'key'] }],
]);

const FAIL_REASON = {
  OpReturn: 'OpReturn ends the script as a failure.',
  OpReserved: 'OpReserved is rejected by Kaspa.',
  OpVer: 'OpVer is rejected by Kaspa.',
  OpReserved1: 'OpReserved1 is rejected by Kaspa.',
  OpReserved2: 'OpReserved2 is rejected by Kaspa.',
};

const OPEN_REASON = {
  OpIfDup: 'OpIfDup keeps the value and sometimes copies it. The witness size follows that value.',
  OpZkPrecompile: 'OpZkPrecompile pops a tag, a verifying key, a proof, a count, and that many inputs, then pushes true. This page does not build a proof.',
  OpCheckMultiSigECDSA: 'OpCheckMultiSigECDSA pops the key count and the signature count from the stack.',
  OpCheckMultiSig: 'OpCheckMultiSig pops the key count and the signature count from the stack.',
  OpCheckMultiSigVerify: 'OpCheckMultiSigVerify pops the key count and the signature count from the stack.',
};

export function stackEffect(byte) {
  return EFFECT.get(byte) || null;
}

function bytesOf(hex) {
  const clean = String(hex || '').trim().toLowerCase().replace(/^0x/, '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) return null;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function smallInt(byte) {
  if (byte === 0x00) return 0;
  if (byte >= 0x51 && byte <= 0x60) return byte - 0x50;
  return null;
}

function parseScript(hex) {
  const bytes = bytesOf(hex);
  if (!bytes) return { ok: false, error: 'Script is not even hex.' };
  const ops = [];
  let i = 0;
  while (i < bytes.length) {
    const op = bytes[i];
    if (op >= 1 && op <= 0x4b) {
      if (i + 1 + op > bytes.length) return { ok: false, error: 'A push is cut off.' };
      ops.push({ kind: 'push', byte: op });
      i += 1 + op;
      continue;
    }
    if (op === 0x4c || op === 0x4d || op === 0x4e) {
      const width = op === 0x4c ? 1 : op === 0x4d ? 2 : 4;
      if (i + 1 + width > bytes.length) return { ok: false, error: 'A push is cut off.' };
      let n = 0;
      for (let b = 0; b < width; b += 1) n |= bytes[i + 1 + b] << (8 * b);
      if (n < 0 || i + 1 + width + n > bytes.length) return { ok: false, error: 'A push is cut off.' };
      ops.push({ kind: 'push', byte: op });
      i += 1 + width + n;
      continue;
    }
    const effect = EFFECT.get(op);
    const literal = smallInt(op);
    if (literal !== null) {
      ops.push({ kind: 'push', byte: op, literal });
      i += 1;
      continue;
    }
    if (op === 0x4f) {
      ops.push({ kind: 'push', byte: op, literal: -1 });
      i += 1;
      continue;
    }
    ops.push({ kind: 'op', byte: op, effect });
    i += 1;
  }
  return { ok: true, ops, bytes: bytes.length };
}

function fresh(extra) {
  return {
    depth: 0,
    alt: 0,
    literal: null,
    fields: [],
    modeled: true,
    reason: '',
    notes: [],
    ...extra,
  };
}

function supply(state, need, net, roles, altDelta) {
  const missing = Math.max(0, need - state.depth);
  const labels = roles && roles.length === need
    ? roles.slice(0, missing)
    : Array.from({ length: missing }, () => 'value');
  state.fields.push(...labels);
  state.depth = state.depth + missing + net;
  state.literal = null;
  if (altDelta) state.alt += altDelta;
}

function listFields(fields) {
  if (!fields.length) return 'nothing';
  if (fields.length === 1) return `a ${fields[0]}`;
  return fields.map((field, index) => (index === 0 ? `a ${field}` : `then a ${field}`)).join(', ');
}

function findFrame(ops, from) {
  let depth = 0;
  let elseAt = -1;
  for (let i = from; i < ops.length; i += 1) {
    const effect = ops[i].effect;
    const kind = effect?.branch;
    if (kind === 'if' || kind === 'notif') depth += 1;
    else if (kind === 'else' && depth === 1 && elseAt < 0) elseAt = i;
    else if (kind === 'endif') {
      depth -= 1;
      if (depth === 0) return { endif: i, elseAt };
    }
  }
  return null;
}

function walk(ops, from, to, state) {
  for (let i = from; i < to; i += 1) {
    if (!state.modeled) return state;
    const ins = ops[i];
    if (ins.kind === 'push') {
      state.depth += 1;
      state.literal = Number.isInteger(ins.literal) ? ins.literal : null;
      continue;
    }
    const effect = ins.effect;
    if (!effect) {
      state.modeled = false;
      state.reason = 'An opcode in this script has no fixed stack effect in the model.';
      return state;
    }
    if (effect.fail) {
      state.modeled = false;
      state.reason = FAIL_REASON[effect.fail] || 'Kaspa rejects this opcode.';
      return state;
    }
    if (effect.open) {
      state.modeled = false;
      state.reason = OPEN_REASON[effect.open] || effect.open;
      return state;
    }
    if (effect.branch === 'else' || effect.branch === 'endif') {
      state.modeled = false;
      state.reason = 'This script has an else or endif without its if.';
      return state;
    }
    if (effect.branch === 'if' || effect.branch === 'notif') {
      const frame = findFrame(ops, i);
      if (!frame) {
        state.modeled = false;
        state.reason = 'This script has an if without an endif.';
        return state;
      }
      supply(state, 1, -1, ['branch choice']);
      const shared = state.fields.length;
      const base = {
        depth: state.depth,
        alt: state.alt,
        literal: null,
        fields: state.fields.slice(),
        modeled: true,
        reason: '',
        notes: [],
      };
      const truthy = walk(ops, i + 1, frame.elseAt >= 0 ? frame.elseAt : frame.endif, fresh(base));
      const falsy = frame.elseAt >= 0
        ? walk(ops, frame.elseAt + 1, frame.endif, fresh(base))
        : fresh(base);
      if (!truthy.modeled || !falsy.modeled) {
        state.modeled = false;
        state.reason = truthy.reason || falsy.reason;
        return state;
      }
      if (truthy.depth !== falsy.depth || truthy.alt !== falsy.alt) {
        state.modeled = false;
        state.reason = 'The two branches do not leave the same stack.';
        return state;
      }
      const trueExtra = truthy.fields.slice(shared);
      const falseExtra = falsy.fields.slice(shared);
      state.fields = truthy.fields.slice(0, shared);
      state.depth = truthy.depth;
      state.alt = truthy.alt;
      state.literal = null;
      state.notes.push(
        `The true branch supplies ${listFields(trueExtra)}. The false branch supplies ${listFields(falseExtra)}.`,
      );
      state.notes.push(...truthy.notes, ...falsy.notes);
      i = frame.endif;
      continue;
    }
    if (effect.fromAlt) {
      if (state.alt < 1) {
        state.modeled = false;
        state.reason = 'OpFromAltStack needs a value already moved to the alt stack.';
        return state;
      }
      state.alt -= 1;
      state.depth += 1;
      state.literal = null;
      continue;
    }
    if (effect.pick || effect.roll) {
      if (!Number.isInteger(state.literal) || state.literal < 0) {
        state.modeled = false;
        state.reason = effect.pick
          ? 'OpPick reads its index from the stack. Put a small number immediately before it.'
          : 'OpRoll reads its index from the stack. Put a small number immediately before it.';
        return state;
      }
      const n = state.literal;
      state.depth -= 1;
      state.literal = null;
      const below = n + 1;
      const missing = Math.max(0, below - state.depth);
      for (let k = 0; k < missing; k += 1) state.fields.push('value');
      state.depth += missing;
      if (effect.pick) state.depth += 1;
      continue;
    }
    supply(state, effect.need, effect.net, effect.roles, effect.alt || 0);
  }
  return state;
}

function sentenceFor(state) {
  const closed = '';
  if (!state.modeled) return `${state.reason} Run the satisfier.${closed}`;
  const lead = state.fields.length
    ? `The satisfier supplies ${listFields(state.fields)}.`
    : 'The satisfier supplies nothing before this script.';
  const left = state.depth === 0
    ? ' The script leaves nothing, and Kaspa requires a true value on top.'
    : ` The script leaves ${state.depth} ${state.depth === 1 ? 'value' : 'values'}.`;
  const notes = state.notes.length ? ` ${state.notes.join(' ')}` : '';
  return `${lead}${notes}${left}${closed}`;
}

/** What the satisfier must push, and whether the redeem fits in one element. */
export function witnessReport(scriptHex) {
  const parsed = parseScript(scriptHex);
  if (!parsed.ok) {
    return {
      ok: false,
      modeled: false,
      bytes: 0,
      fitsElement: false,
      fields: [],
      sentence: parsed.error,
    };
  }
  const state = walk(parsed.ops, 0, parsed.ops.length, fresh());
  const fitsElement = parsed.bytes <= MAX_PUSH;
  let sentence = sentenceFor(state);
  if (!fitsElement) sentence += ` This redeem is past the ${MAX_PUSH}-byte element limit. This page does not fund it.`;
  return {
    ok: true,
    modeled: state.modeled,
    bytes: parsed.bytes,
    fitsElement,
    fields: state.modeled ? state.fields.slice() : [],
    sentence,
  };
}
