// Pure UI rules shared by the hosted wallet screen and its focused tests.
// These helpers carry no storage, network, signing, or key access.

const COMMON_PASSPHRASES = new Set([
  'password', 'password1', 'passphrase', '12345678', '123456789', 'qwertyui',
  'covex123', 'kaspa123', 'aaaaaaaa', '11111111',
]);

export function assertPassphraseConfirmation(passphrase, confirmation) {
  const value = String(passphrase ?? '');
  if (value.length < 8) throw new Error('Use a passphrase with at least 8 characters.');
  if (/^\s+$/.test(value) || value.trim().length < 8) {
    throw new Error('Use a passphrase with at least 8 characters.');
  }
  if (/^(.)\1+$/.test(value)) {
    throw new Error('Choose a passphrase that is not a repeated character.');
  }
  if (COMMON_PASSPHRASES.has(value.toLowerCase())) {
    throw new Error('Choose a passphrase that is not a common password.');
  }
  if (value !== String(confirmation ?? '')) throw new Error('The passphrases do not match.');
  return value;
}

export function recoveryChallengeIndexes(wordCount, randomBytes) {
  const count = Number(wordCount);
  if (!Number.isInteger(count) || count < 3) throw new Error('A recovery phrase needs at least 3 words.');
  const bytes = randomBytes || globalThis.crypto?.getRandomValues?.(new Uint8Array(count));
  if (!(bytes instanceof Uint8Array) || bytes.length < count) {
    throw new Error('Secure randomness is unavailable for recovery verification.');
  }
  const positions = Array.from({ length: count }, (_, index) => index);
  for (let index = positions.length - 1; index > 0; index -= 1) {
    const other = bytes[index] % (index + 1);
    [positions[index], positions[other]] = [positions[other], positions[index]];
  }
  return positions.slice(0, 3).sort((a, b) => a - b);
}

export function recoveryChallengeMatches(words, indexes, answers) {
  if (!Array.isArray(words) || !Array.isArray(indexes) || !Array.isArray(answers)) return false;
  if (indexes.length !== answers.length || indexes.length === 0) return false;
  return indexes.every((wordIndex, answerIndex) => (
    String(answers[answerIndex] ?? '').trim().toLowerCase()
      === String(words[wordIndex] ?? '').trim().toLowerCase()
  ));
}

export function maximumSpendableSompi(utxos, oneOutputFeeSompi) {
  if (!Array.isArray(utxos) || utxos.length === 0) {
    throw new Error('No spendable coins are available.');
  }
  const total = utxos.reduce((sum, utxo, index) => {
    const raw = String(utxo?.amountSompi ?? '').trim();
    if (!/^[0-9]+$/.test(raw)) throw new Error(`Coin ${index + 1} has an invalid amount.`);
    return sum + BigInt(raw);
  }, 0n);
  const fee = BigInt(oneOutputFeeSompi);
  if (fee <= 0n || total <= fee) throw new Error('The available balance cannot cover the network fee.');
  return total - fee;
}

export function sompiInputValue(sompi) {
  const amount = BigInt(sompi);
  if (amount < 0n) throw new Error('Amount cannot be negative.');
  const whole = amount / 100000000n;
  const fraction = String(amount % 100000000n).padStart(8, '0').replace(/0+$/, '');
  return `${whole}${fraction ? `.${fraction}` : ''}`;
}

// A suspended tab can resume after the timer's scheduled delivery. In that case
// also check the wall-clock deadline before a late value can replace the UI.
export async function boundedWalletAction(task, timeoutMs = 12000) {
  const controller = new AbortController();
  const expiresAt = Date.now() + timeoutMs;
  const error = new Error('The wallet request timed out. Check your connection and try again.');
  error.walletTimeout = true;
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { reject(error); controller.abort(); }, timeoutMs);
    });
    const result = await Promise.race([task(controller.signal, expiresAt), timeout]);
    if (Date.now() >= expiresAt) throw error;
    return result;
  } finally { clearTimeout(timer); }
}
