import { describe, expect, it, vi } from 'vitest';
import { createPendingChain } from '../pendingChain.js';

const id = n => String(n).padStart(64, '0');
const coin = n => ({ txid: id(n), index: 0, scriptHex: '51', amountSompi: '40000000' });
const spend = n => ({
  inputs: [{ previousOutpoint: { transactionId: id(n), index: 0 } }],
  outputs: [{ amount: '40000000', scriptPublicKey: { scriptPublicKey: '51', version: 0 } }],
});

describe('Outpoint ownership and unconfirmed chains', () => {
  it('can spend accepted parent and child without showing either as confirmed', async () => {
    const chain = createPendingChain();
    const send = vi.fn(async () => true);
    for (let n = 1; n <= 3; n++) {
      await chain.submit(id(n), spend(n - 1), send);
      expect(chain.merge('51', [coin(0)])).toEqual([{ ...coin(n), daaScore: null, pending: true }]);
      expect(chain.merge('52', [])).toEqual([]);
      expect(chain.merge('51', [], { includePending: false })).toEqual([]);
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect(chain.merge('51', [coin(3)])).toEqual([coin(3)]);
    expect(chain.merge('51', [])).toEqual([]); // a coin lost after indexing cannot reappear as pending
  });

  it('evicts both a moved parent and its descendants while holding the spent coins', async () => {
    const chain = createPendingChain();
    chain.accepted(id(1), spend(0));
    chain.accepted(id(2), spend(1));
    chain.invalidate(id(1));
    expect(chain.merge('51', [coin(0), coin(1)])).toEqual([]);
    const c = createPendingChain();
    c.accepted(id(1), spend(0));
    await expect(c.submit(id(2), spend(1), () => { throw Object.assign(new Error(), {code: 'coin_moved'}); })).rejects.toMatchObject({code: 'coin_moved'});
    expect(c.merge('51', [coin(0)])).toEqual([]);
  });

  it('blocks competing sends during submission, across tabs, and through ambiguous responses', async () => {
    let now = 0;
    const storage = { getItem() { return this.value; }, setItem(k, v) { this.value = v; } };
    const make = () => createPendingChain({ now: () => now, storage });
    const chain = make();
    let fail;
    const send = vi.fn(() => new Promise((resolve, reject) => { fail = reject; }));
    const first = chain.submit(id(1), spend(0), send);
    const rejected = {txid: id(1), outcomeUnknown: true};
    await expect(chain.submit(id(2), spend(0), send)).rejects.toMatchObject(rejected);
    await expect(make().submit(id(2), spend(0), send)).rejects.toMatchObject(rejected);
    fail(Object.assign(new Error(), rejected));
    await expect(first).rejects.toMatchObject(rejected);
    expect(make().merge('51', [coin(0)])).toEqual([]);
    expect(send).toHaveBeenCalledOnce();
    now += 300001;
    expect(make().merge('51', [coin(0)])).toEqual([coin(0)]);
    chain.accepted(id(1), spend(0));
    expect(make().merge('51', [coin(0)])).toEqual([]); // storage can only remove, never create
    expect(storage.value).not.toContain('40000000');
  });

  it('rejects repeated inputs and releases reservations on explicit refusal', async () => {
    const chain = createPendingChain();
    const tx = spend(0);
    tx.inputs.push(tx.inputs[0]);
    const send = vi.fn(async () => { throw new Error('Rejected'); });
    await expect(chain.submit(id(1), tx, send)).rejects.toThrow('Duplicate');
    await expect(chain.submit(id(1), spend(0), send)).rejects.toThrow('Rejected');
    chain.assertAvailable(spend(0).inputs);
    expect(send).toHaveBeenCalledOnce();
  });
});
