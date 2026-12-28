import { describe, expect, it, vi } from 'vitest';
import { transactionIdFor } from '../../core/broadcast.js';
import { createPendingChain } from '../../core/pendingChain.js';
import { entropyMnemonic } from '../../core/derivation.js';
import { createSessionKeyring } from '../../ext/sessionKeyring.js';
import {
  HOSTED_SEND_JOURNAL_KEY,
  assertSendPreviewUnchanged,
  createHostedSendJournal,
  hostedInputKey,
} from '../sendJournal.js';

const NOW = 1_000_000;
const SENDER = 'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
const RECIPIENT = 'kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf';
const INTENT = Object.freeze({
  origin: 'https://covex.studio',
  fromAddress: SENDER,
  toAddress: RECIPIENT,
  sompi: '100000000',
});
const REST_TX = Object.freeze({
  transaction: {
    version: 0,
    inputs: [{
      previousOutpoint: { transactionId: '11'.repeat(32), index: 2 },
      signatureScript: `41${'22'.repeat(64)}01`,
      sequence: 0,
      sigOpCount: 1,
    }],
    outputs: [{ amount: '99990000', scriptPublicKey: { version: 0, scriptPublicKey: `20${'33'.repeat(32)}ac` } }],
    lockTime: 0,
    subnetworkId: '00'.repeat(20),
  },
  allowOrphan: false,
});
const TXID = transactionIdFor(REST_TX);
const REST_TX_AB = Object.freeze({
  ...REST_TX,
  transaction: {
    ...REST_TX.transaction,
    inputs: [
      ...REST_TX.transaction.inputs,
      {
        previousOutpoint: { transactionId: '22'.repeat(32), index: 7 },
        signatureScript: `41${'44'.repeat(64)}01`,
        sequence: 0,
        sigOpCount: 1,
      },
    ],
  },
});
const TXID_AB = transactionIdFor(REST_TX_AB);

function memoryLocalStorage() {
  const values = new Map();
  const writes = [];
  let failAt = 0;
  let lockTail = Promise.resolve();
  const lockManager = {
    request: (_name, callback) => {
      const result = lockTail.then(callback, callback);
      lockTail = result.catch(() => {});
      return result;
    },
  };
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      writes.push(JSON.parse(value));
      if (failAt > 0 && writes.length === failAt) throw new Error('storage full');
      values.set(key, value);
    },
    removeItem: (key) => values.delete(key),
    failWrite: (number) => { failAt = number; },
    seed: (value) => values.set(HOSTED_SEND_JOURNAL_KEY, JSON.stringify(value)),
    lockManager,
    writes,
  };
}

function restoredOperation(state = 'broadcasting') {
  return {
    version: 2,
    operations: [{
      id: 'restored-1',
      intent: INTENT,
      txid: TXID,
      state,
      restTransaction: REST_TX,
      createdAt: NOW - 100,
      updatedAt: NOW - 50,
      error: null,
    }],
  };
}

describe('hosted send journal money boundary', () => {
  it.each([
    'different ID', 'same ID', 'copied error', 'unrelated attempt', 'failed write',
  ])('reservation conflict with %s preserves the prior guard across review', async (scenario) => {
    const storage = memoryLocalStorage();
    if (scenario === 'failed write') storage.failWrite(3); // signed, broadcasting, local refusal
    const chain = createPendingChain();
    const prior = scenario === 'same ID' ? TXID : 'aa'.repeat(32);
    const attempted = scenario === 'unrelated attempt' ? 'cc'.repeat(32) : TXID;
    // The first receipt has been cleared. Its spent coin is still in a stale balance.
    chain.accepted(prior, REST_TX.transaction);
    const transport = vi.fn();
    const broadcast = async body => {
      try {
        return await chain.submit(attempted, body.transaction, transport);
      } catch (error) {
        if (scenario === 'copied error') throw Object.assign(new Error(error.message), error);
        throw error;
      }
    };
    const open = () => createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast, newId: () => 'second-review',
    });
    const attempt = open().submit({ intent: INTENT, restTransaction: REST_TX });
    if (scenario === 'different ID') {
      await expect(attempt).rejects.toMatchObject({ beforeDispatch: true, message: expect.stringMatching(/not submitted/i) });
      expect(open().list()).toEqual([]);
    } else {
      await expect(attempt).rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });
      if (scenario === 'failed write') await expect(attempt).rejects.toThrow(/stopped locally/i);
      const reopened = open();
      expect(reopened.list()).toMatchObject([{ state: 'unknown', txid: TXID }]);
      await expect(reopened.dismiss('second-review')).rejects.toThrow(/unresolved payment/i);
    }
    expect(transport).not.toHaveBeenCalled();
    expect(() => chain.assertAvailable(REST_TX.transaction.inputs)).toThrow(prior);
  });

  it('binds the signed transaction to its ID and persists only public input references before network I/O', async () => {
    const storage = memoryLocalStorage();
    const observed = [];
    const broadcast = vi.fn(async (transaction) => {
      observed.push({ transaction, stored: JSON.parse(storage.getItem(HOSTED_SEND_JOURNAL_KEY)) });
      return TXID;
    });
    const journal = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'send-1' });

    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX })).resolves.toBe(TXID);

    expect(storage.writes[0].operations[0]).toMatchObject({ state: 'signed', txid: TXID, inputKey:hostedInputKey(REST_TX.transaction.inputs) });
    expect(storage.writes.every(row => !JSON.stringify(row).includes('signatureScript'))).toBe(true);
    expect(observed[0].transaction).toEqual(REST_TX);
    expect(storage.writes[1].operations[0].state).toBe('broadcasting');
    expect(observed).toHaveLength(1);
    expect(observed[0].transaction).toEqual(REST_TX);
    expect(observed[0].stored.operations[0]).toMatchObject({ state: 'broadcasting', txid: TXID });
  });

  it('fails safely before signing is durable when the first journal write fails', async () => {
    const storage = memoryLocalStorage();
    storage.failWrite(1);
    const broadcast = vi.fn();
    const journal = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'send-first-write' });
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toThrow(/nothing was broadcast/i);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('cannot replay or send when the pre-POST marker fails', async () => {
    const storage = memoryLocalStorage();
    storage.failWrite(2);
    const firstBroadcast = vi.fn();
    const first = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: firstBroadcast,
      now: () => NOW,
      newId: () => 'send-second-write',
    });

    await expect(first.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toThrow(/nothing was broadcast/i);
    expect(firstBroadcast).not.toHaveBeenCalled();
    expect(JSON.parse(storage.getItem(HOSTED_SEND_JOURNAL_KEY)).operations[0])
      .toMatchObject({ state: 'signed', txid: TXID });

    const recoveredBroadcast = vi.fn(async (transaction) => {
      expect(transaction).toEqual(REST_TX);
      return TXID;
    });
    const restarted = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: recoveredBroadcast,
      now: () => NOW,
    });
    await expect(restarted.recover()).resolves.toMatchObject([{state:'interrupted', txid:TXID}]);
    expect(recoveredBroadcast).not.toHaveBeenCalled();
    await expect(restarted.resume(restarted.find(INTENT))).rejects.toThrow(/interrupted/i);
    await expect(restarted.dismiss(restarted.find(INTENT).id)).resolves.toBe(true);
    expect(recoveredBroadcast).not.toHaveBeenCalled();
  });

  it('fails closed instead of dropping a malformed active recovery record', async () => {
    const storage = memoryLocalStorage();
    const corrupted = restoredOperation('broadcasting');
    corrupted.operations[0].txid = 'ff'.repeat(32);
    storage.seed(corrupted);
    const broadcast = vi.fn();
    const journal = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast, now: () => NOW });

    expect(journal.status()).toMatchObject({ available: false, operations: [] });
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toThrow(/cannot safely store transaction recovery data/i);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('fails closed when restored active records overlap by one consumed outpoint', () => {
    const storage = memoryLocalStorage();
    const first = restoredOperation('broadcasting').operations[0];
    const second = {
      ...first,
      id: 'restored-overlap-ab',
      intent: { ...INTENT, sompi: '200000000' },
      txid: TXID_AB,
      restTransaction: REST_TX_AB,
    };
    storage.seed({ version: 2, operations: [first, second] });

    const journal = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: vi.fn(),
      now: () => NOW,
    });

    expect(journal.status()).toMatchObject({ available: false, operations: [] });
  });

  it('fails closed before signing when cross-tab locking is unavailable', async () => {
    const storage = memoryLocalStorage();
    const sign = vi.fn(() => REST_TX);
    const broadcast = vi.fn();
    const journal = createHostedSendJournal({ storage, lockManager: null, broadcast, now: () => NOW });

    expect(journal.status().available).toBe(false);
    await expect(journal.submit({ intent: INTENT, sign }))
      .rejects.toThrow(/cannot safely store transaction recovery data/i);
    expect(sign).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('fails closed when the retained journal exceeds its bounded record cap', async () => {
    const storage = memoryLocalStorage();
    const overCap = restoredOperation('accepted');
    overCap.operations = Array.from({ length: 25 }, (_, index) => ({
      ...overCap.operations[0],
      id: `retained-${index}`,
    }));
    storage.seed(overCap);
    const journal = createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast: vi.fn(), now: () => NOW,
    });

    expect(journal.status()).toMatchObject({ available: false, operations: [] });
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toThrow(/cannot safely store transaction recovery data/i);
  });

  it('restarts from broadcasting as UNKNOWN with no automatic POST', async () => {
    const storage = memoryLocalStorage();
    storage.seed(restoredOperation('broadcasting'));
    const broadcast = vi.fn(async (transaction) => {
      expect(transaction).toEqual(REST_TX);
      throw new Error('already spent or duplicate');
    });
    const journal = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast, now: () => NOW });

    const result = await journal.recover();
    expect(result[0]).toMatchObject({state:'unknown',txid:TXID});
    expect(journal.find(INTENT)).toMatchObject({ state: 'unknown', txid: TXID });
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(broadcast).not.toHaveBeenCalled();

    const afterSecondRestart = vi.fn();
    const reloaded = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast: afterSecondRestart, now: () => NOW });
    expect(reloaded.findRequest(INTENT)).toMatchObject({ state: 'unknown', txid: TXID });
    await expect(reloaded.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(afterSecondRestart).not.toHaveBeenCalled();
  });

  it('turns a response-loss failure into UNKNOWN and blocks a fresh matching payment', async () => {
    const storage = memoryLocalStorage();
    const ambiguous = Object.assign(new Error('connection ended after POST'), { outcomeUnknown: true, txid: TXID });
    const broadcast = vi.fn().mockRejectedValue(ambiguous);
    const journal = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'ambiguous-1' });

    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(journal.find(INTENT).state).toBe('unknown');
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toThrow(/check https:\/\/kaspa\.stream\/transactions\//i);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('blocks an uppercase retry of a lowercase UNKNOWN payment', async () => {
    const storage = memoryLocalStorage();
    const ambiguous = Object.assign(new Error('response lost after POST'), { outcomeUnknown: true });
    const broadcast = vi.fn().mockRejectedValue(ambiguous);
    const journal = createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'unknown-case',
    });
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX }))
      .rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });

    await expect(journal.submit({
      intent: {
        ...INTENT,
        fromAddress: INTENT.fromAddress.toUpperCase(),
        toAddress: INTENT.toAddress.toUpperCase(),
      },
      sign: vi.fn(() => REST_TX),
    })).rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('requires an explicit saved-receipt choice for a matching accepted retry', async () => {
    const storage = memoryLocalStorage();
    const broadcast = vi.fn().mockResolvedValue(TXID);
    let time = NOW;
    const journal = createHostedSendJournal({ storage, lockManager: storage.lockManager, broadcast, now: () => time, newId: () => 'accepted-1' });
    await expect(journal.submit({ intent: INTENT, restTransaction: REST_TX })).resolves.toBe(TXID);

    time += 31 * 24 * 60 * 60 * 1000; // wall-clock time never proves what happened on-chain
    const afterRestartBroadcast = vi.fn();
    const reloaded = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: afterRestartBroadcast,
      now: () => time,
    });
    const differentBody = {
      ...REST_TX,
      transaction: { ...REST_TX.transaction, payload: '01' },
    };
    await expect(reloaded.submit({ intent: INTENT, restTransaction: differentBody }))
      .rejects.toMatchObject({ acceptedReceipt: true, txid: TXID });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(afterRestartBroadcast).not.toHaveBeenCalled();
    const receipt = reloaded.findRequest(INTENT);
    expect(receipt).toMatchObject({ state: 'accepted', txid: TXID });
    await expect(reloaded.resume(receipt)).resolves.toBe(TXID);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('never binds wallet A receipt to the same request after wallet B replaces it', async () => {
    const storage = memoryLocalStorage();
    const journal = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: vi.fn().mockResolvedValue(TXID),
      now: () => NOW,
      newId: () => 'wallet-a-payment',
    });
    await journal.submit({ intent: INTENT, restTransaction: REST_TX });
    const request = {
      origin: INTENT.origin,
      toAddress: INTENT.toAddress,
      sompi: INTENT.sompi,
    };

    // The partial lookup may tell a locked screen that recovery exists, but only the sender-bound
    // lookup may return or replay it after unlock.
    expect(journal.findRequest(request)).toMatchObject({ state: 'accepted', txid: TXID });
    expect(journal.findRequestForSender(request, SENDER)).toMatchObject({ state: 'accepted', txid: TXID });
    expect(journal.findRequestForSender(request, RECIPIENT)).toBeNull();
  });

  it('retains a legacy UNKNOWN record past its old expiry after a restart', async () => {
    const storage = memoryLocalStorage();
    const legacy = restoredOperation('unknown');
    legacy.version = 1;
    legacy.operations[0].expiresAt = NOW - 1;
    storage.seed(legacy);
    const broadcast = vi.fn();
    const journal = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast,
      now: () => NOW + 31 * 24 * 60 * 60 * 1000,
    });

    expect(journal.status()).toMatchObject({
      available: true,
      operations: [expect.objectContaining({ state: 'unknown', txid: TXID })],
    });
    await expect(journal.submit({
      intent: { ...INTENT, fromAddress: SENDER.toUpperCase(), toAddress: RECIPIENT.toUpperCase() },
      sign: vi.fn(() => REST_TX),
    })).rejects.toMatchObject({ outcomeUnknown: true, txid: TXID });
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('requires the saved receipt for an uppercase retry of a lowercase accepted payment', async () => {
    const storage = memoryLocalStorage();
    const broadcast = vi.fn().mockResolvedValue(TXID);
    const journal = createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'accepted-case',
    });
    await journal.submit({ intent: INTENT, restTransaction: REST_TX });

    await expect(journal.submit({
      intent: {
        ...INTENT,
        fromAddress: INTENT.fromAddress.toUpperCase(),
        toAddress: INTENT.toAddress.toUpperCase(),
      },
      sign: vi.fn(() => REST_TX),
    })).rejects.toMatchObject({ acceptedReceipt: true, txid: TXID });
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('clears terminal receipts only after the removal itself is durable', async () => {
    const storage = memoryLocalStorage();
    const journal = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: vi.fn().mockResolvedValue(TXID),
      now: () => NOW,
      newId: () => 'clear-1',
    });
    await journal.submit({ intent: INTENT, restTransaction: REST_TX });
    const operation = journal.find(INTENT);
    storage.failWrite(4); // signed, broadcasting, accepted, then the clear

    await expect(journal.dismiss(operation.id)).rejects.toThrow(/remains active/i);
    expect(journal.find(INTENT)).toMatchObject({ state: 'accepted', txid: TXID });
    expect(journal.status().available).toBe(false);

    const workingStorage = memoryLocalStorage();
    const working = createHostedSendJournal({
      storage: workingStorage,
      lockManager: workingStorage.lockManager,
      broadcast: vi.fn().mockResolvedValue(TXID),
      now: () => NOW,
      newId: () => 'clear-2',
    });
    await working.submit({ intent: INTENT, restTransaction: REST_TX });
    await expect(working.dismiss(working.find(INTENT).id)).resolves.toBe(true);
    expect(working.find(INTENT)).toBeNull();
  });

  it('serializes two wallet tabs so only one signs and no journal snapshot is lost', async () => {
    const storage = memoryLocalStorage();
    let releaseBroadcast;
    const broadcast = vi.fn(() => new Promise((resolve) => { releaseBroadcast = () => resolve(TXID); }));
    const firstSign = vi.fn(() => REST_TX);
    const secondSign = vi.fn(() => ({
      ...REST_TX,
      transaction: { ...REST_TX.transaction, payload: '02' },
    }));
    const first = createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'tab-one',
    });
    const second = createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'tab-two',
    });

    const firstResult = first.submit({ intent: INTENT, sign: firstSign });
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledTimes(1));
    const secondResult = second.submit({ intent: INTENT, sign: secondSign });
    await Promise.resolve();
    expect(firstSign).toHaveBeenCalledTimes(1);
    expect(secondSign).not.toHaveBeenCalled();

    releaseBroadcast();
    await expect(firstResult).resolves.toBe(TXID);
    await expect(secondResult).rejects.toMatchObject({ acceptedReceipt: true, txid: TXID });
    expect(secondSign).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.getItem(HOSTED_SEND_JOURNAL_KEY)).operations)
      .toEqual([expect.objectContaining({ id: 'tab-one', state: 'accepted', txid: TXID })]);
  });

  it('syncs a sibling tab receipt from durable storage under the journal lock', async () => {
    const storage = memoryLocalStorage();
    const onSecondChange = vi.fn();
    const first = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: vi.fn().mockResolvedValue(TXID),
      now: () => NOW,
      newId: () => 'first-tab-receipt',
    });
    const second = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: vi.fn(),
      now: () => NOW,
      onChange: onSecondChange,
    });
    expect(second.status().operations).toEqual([]);

    await first.submit({ intent: INTENT, restTransaction: REST_TX });
    expect(second.status().operations).toEqual([]);
    await expect(second.sync()).resolves.toMatchObject({
      available: true,
      operations: [expect.objectContaining({ state: 'accepted', txid: TXID })],
    });
    expect(second.status().operations).toEqual([
      expect.objectContaining({ state: 'accepted', txid: TXID, restored: true }),
    ]);
    expect(onSecondChange).toHaveBeenCalledTimes(1);
  });

  it('deduplicates covenant recovery by input identity before creating another signature', async () => {
    const storage = memoryLocalStorage();
    const broadcast = vi.fn().mockResolvedValue(TXID);
    const journal = createHostedSendJournal({
      storage, lockManager: storage.lockManager, broadcast, now: () => NOW, newId: () => 'covenant-one',
    });
    const inputKey = hostedInputKey(REST_TX.transaction.inputs);
    await journal.submit({ intent: INTENT, restTransaction: REST_TX, inputKey, operationType: 'covenant' });
    const newSignature = vi.fn(() => ({
      ...REST_TX,
      transaction: { ...REST_TX.transaction, outputs: [{
        amount: '99980000',
        scriptPublicKey: { version: 0, scriptPublicKey: `20${'44'.repeat(32)}ac` },
      }] },
    }));
    const changedIntent = { ...INTENT, toAddress: SENDER };

    await expect(journal.submit({
      intent: changedIntent,
      inputKey,
      operationType: 'covenant',
      sign: newSignature,
    })).rejects.toMatchObject({ acceptedReceipt: true, txid: TXID });
    expect(newSignature).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('blocks {A,B} when a retained receipt already consumes {A}, before and after signing', async () => {
    const storage = memoryLocalStorage();
    const journal = createHostedSendJournal({
      storage,
      lockManager: storage.lockManager,
      broadcast: vi.fn().mockResolvedValue(TXID),
      now: () => NOW,
      newId: () => 'overlap-a',
    });
    await journal.submit({ intent: INTENT, restTransaction: REST_TX });

    const inputKeyAB = hostedInputKey(REST_TX_AB.transaction.inputs);
    const precheckedSign = vi.fn(() => REST_TX_AB);
    await expect(journal.submit({
      intent: { ...INTENT, sompi: '200000000' },
      inputKey: inputKeyAB,
      sign: precheckedSign,
    })).rejects.toMatchObject({ acceptedReceipt: true, txid: TXID });
    expect(precheckedSign).not.toHaveBeenCalled();

    const postcheckedSign = vi.fn(() => REST_TX_AB);
    await expect(journal.submit({
      intent: { ...INTENT, sompi: '300000000' },
      sign: postcheckedSign,
    })).rejects.toMatchObject({ acceptedReceipt: true, txid: TXID });
    expect(postcheckedSign).toHaveBeenCalledTimes(1);
  });
});

const FAST = { t: 1, m: 64, p: 1 };
const MNEMONIC = entropyMnemonic(new Uint8Array(16));
const PASSPHRASE = 'a passphrase long enough';
function keyringStorage() {
  const values = new Map();
  return {
    get: async (key) => values.get(key),
    set: async (key, value) => void values.set(key, value),
    remove: async (key) => void values.delete(key),
  };
}

describe('hosted send preview binding', () => {
  it('contains selected inputs, every output, totals, folded dust, and every signing digest', async () => {
    const keyring = createSessionKeyring(keyringStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASSPHRASE);
    const params = {
      utxos: [
        { txid: '11'.repeat(32), index: 0, amountSompi: '200000000' },
        { txid: '22'.repeat(32), index: 1, amountSompi: '200000000' },
      ],
      toAddress: RECIPIENT,
      amountSompi: '350000000',
      feeSompi: '400000',
    };
    const { preview } = keyring.buildSend(params);

    expect(preview.inputs).toHaveLength(2);
    expect(preview.inputs.map((input) => input.amountSompi)).toEqual(['200000000', '200000000']);
    expect(preview.inputs.every((input) => /^[0-9a-f]{64}$/.test(input.signingDigest))).toBe(true);
    expect(preview.outputs).toHaveLength(2);
    expect(preview.outputs.map((output) => output.amountSompi)).toEqual(['350000000', '49600000']);
    expect(preview).toMatchObject({
      amountSompi: '350000000',
      feeSompi: '400000',
      totalFeeSompi: '400000',
      totalDebitSompi: '350400000',
      totalInSompi: '400000000',
      changeSompi: '49600000',
      foldedDustSompi: '0',
      network: 'mainnet',
    });
    expect(preview.binding).toMatch(/^[0-9a-f]{64}$/);
  });

  it('binds the click-time rebuild to the reviewed input and output set', async () => {
    const keyring = createSessionKeyring(keyringStorage(), { kdfParams: FAST });
    await keyring.importMnemonic(MNEMONIC, PASSPHRASE);
    const base = {
      utxos: [{ txid: '11'.repeat(32), index: 0, amountSompi: '100300005' }],
      toAddress: RECIPIENT,
      amountSompi: '100000000',
      feeSompi: '300000',
    };
    const reviewed = keyring.buildSend(base).preview;
    const same = keyring.buildSend(base).preview;
    const changed = keyring.buildSend({
      ...base,
      utxos: [{ ...base.utxos[0], txid: '44'.repeat(32) }],
    }).preview;

    expect(reviewed).toMatchObject({
      foldedDustSompi: '5',
      totalFeeSompi: '300005',
      totalDebitSompi: '100300005',
      changeSompi: '0',
    });
    expect(assertSendPreviewUnchanged(reviewed, same)).toBe(true);
    expect(() => assertSendPreviewUnchanged(reviewed, changed)).toThrow(/changed after the preview/i);
  });
});

describe('No replay after process loss', () => {
  it.each(['signed','broadcasting','unknown','accepted'])('migrates a legacy %s record without an automatic send or retained payload', async state => {
    const storage = memoryLocalStorage();
    storage.seed(restoredOperation(state));
    const broadcast = vi.fn(async () => TXID);
    const journal = createHostedSendJournal({ storage, broadcast, lockManager: storage.lockManager, now:() => NOW });
    await journal.recover();
    expect(broadcast).not.toHaveBeenCalled();
    const saved = storage.getItem(HOSTED_SEND_JOURNAL_KEY);
    expect(saved).not.toMatch(/signatureScript|restTransaction/);
    const record = JSON.parse(saved).operations[0];
    expect(record.txid).toBe(TXID);
    expect(record.inputKey).toBe(hostedInputKey(REST_TX.transaction.inputs));
    if (state === 'accepted') expect(record.state).toBe('accepted');
    else if (state === 'signed') expect(record.state).toBe('interrupted');
    else expect(record.state).toBe('unknown');
  });

  it('keeps a minimal unresolved intent across restarts, disallows dismissal and requires an exact observed consumer', async () => {
    const storage = memoryLocalStorage();
    const broadcast = vi.fn(async () => { throw Object.assign(new Error('response lost'), {outcomeUnknown:true}); });
    const make = () => createHostedSendJournal({storage,broadcast,lockManager:storage.lockManager,now:()=>NOW});
    const intent = {...INTENT,note:'synthetic purpose'};
    await expect(make().submit({intent,restTransaction:REST_TX})).rejects.toMatchObject({outcomeUnknown:true});
    expect(storage.getItem(HOSTED_SEND_JOURNAL_KEY)).not.toMatch(/synthetic purpose|restTransaction|signatureScript/);
    const journal = make();
    const retained = journal.find(intent);
    expect(retained.state).toBe('unknown');
    await expect(journal.dismiss(retained.id)).rejects.toThrow(/check|unresolved/i);
    const sign = vi.fn(() => REST_TX_AB);
    await expect(journal.submit({intent,sign,inputKey:[{transactionId:'cc'.repeat(32),index:5}]})).rejects.toMatchObject({outcomeUnknown:true,txid:TXID});
    expect(sign).not.toHaveBeenCalled();
    const point = REST_TX.transaction.inputs[0].previousOutpoint;
    const tx = {transaction_id:TXID,is_accepted:true,inputs:[{previous_outpoint_hash:point.transactionId,previous_outpoint_index:point.index}]};
    await expect(journal.reconcile(retained.id,{...tx,inputs:[]})).rejects.toThrow(/check|match/i);
    expect(make().find(intent).state).toBe('unknown');
    await expect(journal.reconcile(retained.id,tx)).resolves.toBe(TXID);
    expect(make().find(intent).state).toBe('accepted');
    await expect(make().dismiss(retained.id)).resolves.toBe(true);
    expect(broadcast).toHaveBeenCalledOnce();
  });
});
