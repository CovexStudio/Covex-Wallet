// Shared by Spend imports and detached Co-sign replies. Keep this parser
// independent of the compiler, wallet and transaction builders.
export const SPEND_PACKAGE_LIMIT = 512 * 1024;
const check = (ok, message) => {
  if (!ok) throw Error(message);
};
const bytes = value => new TextEncoder().encode(value).length;

// JSON.parse alone accepts duplicate keys and can round a non-integer to an
// integer. Validate the token spelling as well as the decoded JS values.
export function readSpendJson(input, limitBytes = SPEND_PACKAGE_LIMIT) {
  return readCheckedJson(input,limitBytes,false);
}

// The indexer may return an unquoted uint64 sequence. Preserve its exact
// spelling as text. This exception is unavailable for spend imports and
// cannot apply to amounts, output indexes, or any other numeric field.
export function readIndexedSpendJson(input) {
  return readCheckedJson(input,2 * 1024 * 1024,true);
}

function readCheckedJson(input, limitBytes, indexed) {
  check(
    typeof input === 'string' && input.length <= limitBytes && bytes(input) <= limitBytes,
    'Choose a JSON file up to ' + limitBytes / 1024 + ' KiB.',
  );
  let value;
  try {
    value = JSON.parse(input);
  } catch {
    throw Error('Choose a valid UTF-8 JSON record.');
  }
  const stack = [];
  const exact = [];
  let cursor = 0;
  let sequence = false;
  for (const match of input.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?[\d.eE+-]+/g)) {
    const token = match[0];
    const isSequence = sequence;
    sequence = false;
    if (token === '{' || token === '[') {
      check(stack.length < 24, 'The record is nested too deeply.');
      stack.push(new Set());
    } else if (token === '}' || token === ']') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      check(!stack.at(-1).has(key), 'Duplicate JSON field. Use one value per field.');
      stack.at(-1).add(key);
      sequence = indexed && key === 'sequence';
    } else if (isSequence && /^[1-9][0-9]{15,19}$/.test(token) && !Number.isSafeInteger(Number(token))) {
      check(BigInt(token) <= 0xffffffffffffffffn, 'Sequence exceeds uint64.');
      exact.push(input.slice(cursor,match.index), JSON.stringify(token));
      cursor = match.index + token.length;
    } else if (/^[-\d]/.test(token)) {
      check(
        /^-?\d+$/.test(token) && Number.isSafeInteger(Number(token)),
        'Use exact integer JSON values. Quote large integers.',
      );
    }
  }
  return exact.length ? JSON.parse(exact.join('') + input.slice(cursor)) : value;
}
