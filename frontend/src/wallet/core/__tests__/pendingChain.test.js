import { describe, expect, it, vi } from 'vitest';
import { encodeKaspaAddress } from '../../../lib/multiparty/kaspaAddress.js';
import { consistentSubmission, reservationBlocked, createPendingChain, matchesIndexedSpend, OUTPOINT_JOURNAL } from '../pendingChain.js';

const id = n => String(n).padStart(64, '0');
const coin = n => ({ txid: id(n), index: 0, scriptHex: '51', amountSompi: '40000000' });
const spend = n => ({
  inputs: [{ previousOutpoint: { transactionId: id(n), index: 0 } }],
  outputs: [{ amount: '40000000', scriptPublicKey: { scriptPublicKey: '51', version: 0 } }],
});

describe('Outpoint ownership and unconfirmed chains', () => {
  it('distinguishes a different submission rejected locally even for another account',async()=>{
    const chain=createPendingChain();
    const account=encodeKaspaAddress(new Uint8Array(32).fill(42));
    const failed=async()=>{throw Error('Connection interrupted');};
    await expect(chain.submit(id(1),spend(7),failed,account)).rejects.toMatchObject({outcomeUnknown:true});
    const send=vi.fn();
    const conflict=await chain.submit(id(2),spend(7),send).catch(error=>error);
    expect(conflict.txid).toBeUndefined();
    expect(reservationBlocked(conflict,id(2))).toBe(true);
    expect(reservationBlocked(conflict,id(1))).toBe(false);
    expect(reservationBlocked({...conflict},id(2))).toBe(false);
    const replay=await chain.submit(id(1),spend(7),send,account).catch(error=>error);
    expect(reservationBlocked(replay,id(1))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(chain.unresolved(account).map(row=>row.id)).toEqual([id(1)]);
  });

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
    await expect(c.submit(id(2), spend(1), () => { throw Object.assign(new Error(), {code: 'coin_moved', nodeVerdict:true}); })).rejects.toMatchObject({code: 'coin_moved'});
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
    expect(make().merge('51', [coin(0)])).toEqual([]); // elapsed time cannot resolve an unknown send
    chain.accepted(id(1), spend(0));
    expect(make().merge('51', [coin(0)])).toEqual([]); // storage can only remove, never create
    expect(storage.value).not.toContain('40000000');
  });

  it('rejects repeated inputs and releases reservations on explicit refusal', async () => {
    const chain = createPendingChain();
    const tx = spend(0);
    tx.inputs.push(tx.inputs[0]);
    const send = vi.fn(async () => { throw Object.assign(new Error('Rejected'), {nodeVerdict:true}); });
    await expect(chain.submit(id(1), tx, send)).rejects.toThrow('Duplicate');
    await expect(chain.submit(id(1), spend(0), send)).rejects.toThrow('Rejected');
    chain.assertAvailable(spend(0).inputs);
    expect(send).toHaveBeenCalledOnce();
  });
});

function localStore() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), values };
}

describe('Durable reservations and stale descendants', () => {
  it('keeps every input while a result is unresolved across refresh, clock changes and another payment', async () => {
    let time = 0;
    const storage = localStore();
    const make = () => createPendingChain({storage, now: () => time});
    const tx = spend(0);
    tx.inputs.push(...spend(7).inputs);
    tx.inputs[0].signatureScript = 'never-copy';
    const send = vi.fn(async () => { throw Object.assign(new Error('lost'), {outcomeUnknown:true}); });
    await expect(make().submit(id(1), tx, send)).rejects.toThrow('lost');
    for (time of [299999, 300000, 300001, 86400000, -20000]) {
      expect(make().merge('51', [coin(0),coin(7),coin(8)])).toEqual([coin(8)]);
    }
    time = 99999999;
    await make().submit(id(3), spend(8), async () => id(3));
    await expect(make().submit(id(2), spend(7), send)).rejects.toMatchObject({txid:id(1),outcomeUnknown:true});
    expect(send).toHaveBeenCalledOnce();
    expect([...storage.values.values()].join('')).not.toMatch(/never-copy|signature|40000000/);
    expect(make().unresolved()).toEqual([{id:id(1),spent:[id(0)+':0',id(7)+':0'],createdAt:0}]);
  });

  it('does not reintroduce a child after out-of-order arrival or after a stale index reply', () => {
    const chain = createPendingChain();
    chain.accepted(id(3), spend(2));
    chain.accepted(id(2), spend(1));
    chain.accepted(id(1), spend(0));
    chain.invalidate(id(1));
    expect(chain.merge('51', [])).toEqual([]);
    expect(chain.merge('51', [coin(3)])).toEqual([]);
    expect(() => chain.assertAvailable(spend(3).inputs)).toThrow(/changed|unavailable/);
  });

  it('discards late pending hints when the parent changed during dispatch', async () => {
    const chain = createPendingChain();
    chain.accepted(id(1), spend(0));
    await chain.submit(id(2), spend(1), async () => { chain.invalidate(id(1)); return id(2); });
    expect(chain.merge('51', [])).toEqual([]);
    expect(() => chain.assertAvailable(spend(2).inputs)).toThrow(/changed|unavailable/);
  });

  it.each(['write','read','drop','malformed','locks','absent'])('does not dispatch without a durable guard (%s)', async failure => {
    const storage = localStore();
    const locks = {request: async (_, options, fn) => fn({})};
    if (failure === 'write') storage.setItem = () => { throw new Error('quota'); };
    if (failure === 'read') storage.getItem = () => { throw new Error('private browsing'); };
    if (failure === 'drop') storage.setItem = () => {};
    if (failure === 'malformed') storage.getItem = () => '[{}]';
    const chain = createPendingChain({storage:failure === 'absent' ? null : storage,
      locks:failure === 'locks' ? null : locks,requireDurable:true});
    const send = vi.fn(async () => id(1));
    await expect(chain.submit(id(1),spend(0),send)).rejects.toThrow(/storage|lock|journal/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('treats missing or inconsistent consumer evidence as inconclusive and cannot restore a hint', async () => {
    let time = 5;
    const storage = localStore();
    const make = () => createPendingChain({storage,now:()=>time});
    const interrupted = () => { throw Object.assign(new Error('lost'), {outcomeUnknown:true}); };
    await expect(make().submit(id(1),spend(0),interrupted)).rejects.toThrow('lost');
    const exact = {transaction_id:id(1),is_accepted:true,inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:0}]};
    for (const diff of [{is_accepted:false}, {network:'testnet'}, {reorged:true}, {txid:id(2)},
        {transaction_id:id(2)}, {inputs:[]}, {inputs:[{...exact.inputs[0],previous_outpoint_index:1}]}]) {
      await expect(make().reconcile(id(1),{...exact,...diff})).rejects.toThrow(/check|match/i);
      expect(make().unresolved()).toHaveLength(1);
    }
    await expect(make().reconcile(id(1),exact)).resolves.toBe(true);
    expect(make().unresolved()).toEqual([]);
    expect(make().merge('51',[coin(0)])).toEqual([]);
    expect(make().merge('51',[])).toEqual([]);
    time += 90001;
    expect(make().unresolved()).toEqual([]);
  });
});

describe('journal consistency under concurrent recovery', () => {
  const locks = {request: async (_, options, fn) => fn({})};
  it('treats a generic transport failure as uncertain until another tab verifies the exact transaction', async () => {
    let time = 0;
    const storage = localStore();
    const make = () => createPendingChain({storage,locks,requireDurable:true,now:()=>time});
    const first = make();
    await expect(first.submit(id(1),spend(0), async () => { throw new Error('dropped'); }))
      .rejects.toMatchObject({outcomeUnknown:true, txid:id(1)});
    expect(make().unresolved()).toHaveLength(1);
    await make().reconcile(id(1),{transaction_id:id(1),is_accepted:true,
      inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:0}]});
    expect(first.unresolved()).toEqual([]);
    time = 100000;
    expect(first.merge('51',[coin(0)])).toEqual([coin(0)]);
  });

  it('never sends a browser payment with no reservable inputs', async () => {
    const chain = createPendingChain({storage:localStore(),locks,requireDurable:true});
    const send = vi.fn();
    await expect(chain.submit(id(1),{inputs:[]},send)).rejects.toThrow(/input/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not leave a phantom guard when a quota failure prevents dispatch', async () => {
    const storage = localStore();
    const set = storage.setItem;
    storage.setItem = (key,value) => {
      if (key.endsWith('.v2')) throw new Error('quota');
      set(key,value);
    };
    const chain = createPendingChain({storage,locks,requireDurable:true});
    const send = vi.fn();
    await expect(chain.submit(id(1),spend(0),send)).rejects.toThrow(/storage/);
    expect(send).not.toHaveBeenCalled();
    expect(chain.unresolved()).toEqual([]);
  });
});

describe('A covenant check cannot promote a payout or unlock a possible relay', () => {
  it('retains contradictory replies across reload and permits only another check of the same ID', async () => {
    const storage = localStore();
    const tab = () => createPendingChain({storage});
    const chain = tab();
    const conflictingSend = vi.fn();
    const tx = spend(0);
    tx.inputs.push(...spend(7).inputs);
    await chain.quarantineCheck(id(1),tx);
    expect(chain.merge('51',[coin(0)])).toEqual([]);
    expect(tab().unresolved()).toEqual([expect.objectContaining({id:id(1),spent:[id(0)+':0',id(7)+':0']})]);
    expect(() => tab().assertReplayAvailable(id(1), tx)).not.toThrow();
    expect(() => tab().assertReplayAvailable(id(2), tx)).toThrow(/already in use/);
    await expect(tab().submit(id(1),tx,conflictingSend)).rejects.toMatchObject({txid:id(1)});
    await expect(tab().submit(id(2),spend(7),conflictingSend)).rejects.toMatchObject({txid:id(1)});
    expect(conflictingSend).not.toHaveBeenCalled();
  });
});

describe('indexed consumer must be unambiguous',()=>{
  it.each([
    {txId:id(2)}, {submitted_tx_id:id(2)}, {tx_id:[id(1)]}, {rejected:true},
    {unknown:true}, {submitted:false}, {ok:false}, {status:'rejected'},
    {reason:'displaced'}, {duplicate:true}, {contention:true}, {check_only:true},
    {inputs:[{previous_outpoint_hash:[id(0)],previous_outpoint_index:0}]},
    {inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:[0]}]},
    {inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:'00'}]},
  ])('retains the original reservation when a positive index reply also carries %o', async diff=>{
    const storage=localStore();
    const make=()=>createPendingChain({storage});
    await expect(make().submit(id(1),spend(0),async()=>{ throw new Error('dropped'); }))
      .rejects.toMatchObject({outcomeUnknown:true});
    const exact={transaction_id:id(1),is_accepted:true,inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:0}]};
    await expect(make().reconcile(id(1),{...exact,...diff})).rejects.toThrow(/match/i);
    expect(make().unresolved()).toHaveLength(1);
    expect(()=>make().assertAvailable(spend(0).inputs)).toThrow(/in use/);
    await expect(make().reconcile(id(1),exact)).resolves.toBe(true);
  });
});

describe('P4 mainnet account scope preserves global reservations',()=>{
  const alice='kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
  const bob='kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf';
  const lost=async()=>{ throw new Error('dropped'); };
  it('only exposes bound receipts to the validated account and leaves older rows unbound',async()=>{
    const storage=localStore();
    const make=()=>createPendingChain({storage});
    await expect(make().submit(id(1),spend(0),lost,alice.toUpperCase())).rejects.toMatchObject({outcomeUnknown:true});
    await expect(make().submit(id(3),spend(2),lost,bob)).rejects.toMatchObject({outcomeUnknown:true});
    await expect(make().submit(id(5),{...spend(4),accountAddress:alice},lost)).rejects.toMatchObject({outcomeUnknown:true});
    await make().quarantineCheck(id(7),spend(6),alice);
    expect(make().unresolved().map(r=>r.id)).toEqual([id(1),id(3),id(5),id(7)]);
    expect(make().unresolved(alice).map(r=>r.id)).toEqual([id(1),id(7)]);
    expect(make().unresolved(bob.toUpperCase()).map(r=>r.id)).toEqual([id(3)]);
    expect(make().unresolved(null).map(r=>r.id)).toEqual([id(5)]);
    expect(make().unresolved(undefined)).toEqual([]);
    expect(make().unresolved('kaspatest:wrong')).toEqual([]);
    expect(JSON.stringify([...storage.values])).not.toContain('kaspa:');
    expect(Object.keys(make().unresolved()[0]).sort()).toEqual(['createdAt','id','spent']);
    const send=vi.fn();
    const error=await make().submit(id(9),spend(0),send,bob).catch(e=>e);
    expect(error.outcomeUnknown).toBe(true);
    expect(error.message).not.toContain(id(1));
    expect(error.txid).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(make().unresolved(alice)).toHaveLength(2);
  });
  it('restores the same account’s transaction ID on review without disclosing it to a different wallet',async()=>{
    for (const submit of [lost,async()=>true]) {
      const storage=localStore();
      const make=()=>createPendingChain({storage});
      const original=make();
      await original.submit(id(1),spend(0),submit,alice).catch(e=>{expect(e.outcomeUnknown).toBe(true);});
      for (const chain of [original,make()]) {
        const conflict=options=>{
          try { chain.assertAvailable(spend(0).inputs,options); }
          catch (e) { return e; }
          throw new Error('Expected the reserved outpoint to stay unavailable.');
        };
        for (const scope of [undefined,{accountAddress:bob},{owner:alice}]) {
          const err=conflict(scope);
          expect(err.outcomeUnknown).toBe(true);
          expect(err.txid).toBeUndefined();
          expect(err.message).not.toContain(id(1));
        }
        const mine=conflict({accountAddress:alice.toUpperCase()});
        expect(mine).toMatchObject({outcomeUnknown:true,txid:id(1)});
        expect(mine.message).toContain(id(1));
        expect(conflict({accountAddress:'kaspatest:bad'}).message).not.toContain(id(1));
      }
    }
  });
  it('blocks malformed caller scope before dispatch and never trusts an owner supplied by the transaction',async()=>{
    const chain=createPendingChain({storage:localStore()});
    const send=vi.fn();
    for(const input of [false,[alice],alice.slice(0,-1),'kaspatest:wrong']) {
      await expect(chain.submit(id(1),spend(0),send,input)).rejects.toMatchObject({beforeDispatch:true});
    }
    expect(send).not.toHaveBeenCalled();
    const tx={...spend(0),owner:alice};
    await expect(chain.submit(id(1),tx,lost,null)).rejects.toMatchObject({outcomeUnknown:true});
    expect(chain.unresolved(alice)).toEqual([]);
    expect(chain.unresolved(null)).toHaveLength(1);
  });
});

describe('Initial covenant funding intent', () => {
  const account = encodeKaspaAddress(new Uint8Array(32).fill(42));
  const other = encodeKaspaAddress(new Uint8Array(32).fill(45));
  const lock = 'aa20' + '8a'.repeat(32) + '87';
  const sender = '20' + '2a'.repeat(32) + 'ac';
  const deploy = (n, amount='201234567') => ({
    version:1,
    inputs:[{previousOutpoint:{transactionId:id(n),index:0}, signatureScript:'41' + 'ee'.repeat(64) + '01'}],
    outputs:[{amount, scriptPublicKey:{version:0,scriptPublicKey:lock}, covenant:{authorizingInput:0,covenantId:id(n+100)}},
      {amount:String(200000000 + n),scriptPublicKey:{version:0,scriptPublicKey:sender}}],
    payload:'abcd',
  });
  const denied = async () => { throw new Error('lost receipt'); };

  it('keeps only a fingerprint for an uncertain funding when another tab reselects wallet coins', async () => {
    let now = 100;
    const rows = new Map();
    const storage = { getItem:key=>rows.get(key), setItem:(key,value)=>rows.set(key,value) };
    const tab = () => createPendingChain({storage, now:()=>now});
    const dispatch = vi.fn(denied);
    await expect(tab().submit(id(101),deploy(1),dispatch,account)).rejects.toMatchObject({outcomeUnknown:true});
    now += 86400000;
    const retry = deploy(2);
    retry.outputs.pop(); // exact amount, no change returned
    await expect(tab().submit(id(102),retry,dispatch,account.toUpperCase()))
      .rejects.toMatchObject({outcomeUnknown:true, txid:id(101)});
    expect(dispatch).toHaveBeenCalledOnce();
    expect(() => tab().assertReplayAvailable(id(102), retry, account)).toThrow(/funding/);
    const saved = Array.from(rows.values()).join(' ');
    for (const secret of [lock,account,sender,'201234567','ee'.repeat(64)]) expect(saved).not.toContain(secret);
    const journal = JSON.parse(rows.get(OUTPOINT_JOURNAL));
    expect(journal[0].intent).toMatch(/^[a-f0-9]{64}$/);
    journal[0].intent = 'damaged';
    rows.set(OUTPOINT_JOURNAL,JSON.stringify(journal));
    await expect(tab().submit(id(103),deploy(3),dispatch,account)).rejects.toThrow(/journal/);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('allows independent deploys after a definite refusal, acceptance or reconciliation', async () => {
    const chain = createPendingChain();
    const send = vi.fn(async () => true);
    const refused = async () => { throw Object.assign(new Error('refused'), {nodeVerdict:true}); };
    await expect(chain.submit(id(101),deploy(1),refused,account)).rejects.toThrow('refused');
    await chain.submit(id(101),deploy(1),send,account);
    await chain.submit(id(102),deploy(2),send,account);
    await expect(chain.submit(id(103),deploy(3),denied,account)).rejects.toMatchObject({outcomeUnknown:true});
    await expect(chain.reconcile(id(103), { transaction_id:id(103), is_accepted:true,
      inputs:[{previous_outpoint_hash:id(3), previous_outpoint_index:0}] })).resolves.toBe(true);
    await chain.submit(id(104),deploy(4),send,account);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('keeps independent amounts, payloads, accounts and successor spends separate while enforcing shared outpoints', async () => {
    const chain = createPendingChain();
    const send = vi.fn(async () => true);
    await expect(chain.submit(id(101),deploy(1),denied,account)).rejects.toMatchObject({outcomeUnknown:true});
    const different = deploy(2);
    different.outputs.pop();
    await chain.submit(id(102),different,send,other);
    await chain.submit(id(103),deploy(3,'201234568'),send,account);
    await chain.submit(id(104),{...deploy(4),payload:'abce'},send,account);
    const successor = deploy(5);
    successor.inputs[0].signatureScript = '5151';
    await chain.submit(id(105),successor,send,account);
    const testnet = account.replace('kaspa:', 'kaspatest:');
    await expect(chain.submit(id(106),deploy(6),send,testnet)).rejects.toThrow(/mainnet/);
    await expect(chain.submit(id(107),deploy(1),send,other)).rejects.toThrow(/original wallet/);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('quarantines a contradictory check response across a change in funding coin', async () => {
    const chain = createPendingChain();
    await chain.quarantineCheck(id(101),deploy(1),account);
    expect(() => chain.assertReplayAvailable(id(101),deploy(1),account)).not.toThrow();
    const dispatch = vi.fn(async () => true);
    await expect(chain.submit(id(102),deploy(2),dispatch,account)).rejects.toMatchObject({txid:id(101),outcomeUnknown:true});
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('D2b displacement across cooperating tabs', () => {
  const alice='kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
  const bob='kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf';
  const locks={request:(_,options,work)=>work({})};
  function context() {
    const storage=localStore();
    let time=0;
    const tab=()=>createPendingChain({storage,locks,requireDurable:true,now:()=>time});
    return {storage,tab,tick:n=>{time+=n;}};
  }
  it('refuses stale hints, indexed balances and relay in the original tab and after a reload', async () => {
    const {storage,tab,tick}=context();
    const first=tab(), send=vi.fn(async()=>true);
    for(const n of [1,2,3]) await first.submit(id(n),spend(n-1),send,alice);
    await first.submit(id(8),spend(7),send,bob);
    expect(first.merge('51',[]).map(c=>c.txid)).toEqual([id(3),id(8)]);
    tab().invalidate(id(1));
    expect(first.merge('51',[]).map(c=>c.txid)).toEqual([id(8)]);
    for (const t of [first,tab()]) {
      expect(t.merge('51',[coin(3),coin(8)])).toEqual([coin(8)]);
      expect(()=>t.assertAvailable(spend(3).inputs)).toThrow(/changed/);
      await expect(t.submit(id(4),spend(3),send,bob)).rejects.toMatchObject({beforeDispatch:true});
    }
    expect(send).toHaveBeenCalledTimes(4);
    expect(JSON.stringify([...storage.values])).not.toMatch(/kaspa:|40000000|signature/);
    await tab().submit(id(9),spend(8),send,bob);
    expect(send).toHaveBeenCalledTimes(5);
    tick(90001);
    expect(first.merge('51',[])).toEqual([]);
    expect(first.merge('51',[coin(3)])).toEqual([coin(3)]);
  });

  it.each(['parent','self','second input','partial write','sibling output','unrelated'])(
    'keeps reconciliation consistent with a displaced %s during a lost response', async conflict=>{
      const {tab,tick,storage}=context();
      const first=tab(), send=vi.fn(async()=>true);
      await first.submit(id(1),spend(0),send,alice);
      await first.submit(id(2),spend(1),send,alice);
      expect(first.merge('51',[]).map(c=>c.txid)).toEqual([id(2)]);
      await first.submit(id(8),spend(6),send,bob);
      const tx=spend(2);
      tx.inputs.push(...spend(7).inputs);
      let failedWrite;
      const lost=vi.fn(async()=>{
        const other=tab();
        if (conflict==='parent') other.invalidate(id(1));
        if (conflict==='self') other.invalidate(id(3));
        if (conflict==='second input') other.invalidate(id(7),0);
        if (conflict==='sibling output') other.invalidate(id(2),1);
        if (conflict==='unrelated') other.invalidate(id(8));
        if (conflict==='partial write') {
          // A storage failure can preserve the input stop but lose the
          // descendant marker. A new tab has to check both.
          const persist=storage.setItem;
          storage.setItem=(key,value)=>{ if (!key.endsWith(id(3))) persist(key,value); };
          try { other.invalidate(id(2),0); } catch (error) { failedWrite=error; }
          finally { storage.setItem=persist; }
        }
        throw new Error('Interrupted after dispatch');
      });
      await expect(first.submit(id(3),tx,lost,alice)).rejects.toMatchObject({outcomeUnknown:true});
      if (conflict==='partial write') {
        expect(failedWrite?.message).toMatch(/storage/);
        expect(tab().isInvalid(id(2),0)).toBe(true);
        expect(tab().isInvalid(id(3))).toBe(false);
      }
      if (conflict==='unrelated') expect(tab().isInvalid(id(8))).toBe(true);
      if (conflict==='sibling output') expect(tab().isInvalid(id(2),1)).toBe(true);
      const observed={transaction_id:id(3),is_accepted:true,inputs:[2,7].map(n=>({
        previous_outpoint_hash:id(n),previous_outpoint_index:0,
      }))};
      const next=vi.fn(async()=>true);
      if (!['sibling output','unrelated'].includes(conflict)) {
        await expect(first.reconcile(id(3),observed)).rejects.toThrow(/changed/);
        tick(89999);
        await expect(tab().reconcile(id(3),observed)).rejects.toThrow(/changed/);
        expect(tab().merge('51',[coin(3),coin(8)])).toEqual([coin(8)]);
        await expect(tab().submit(id(4),spend(3),next,bob)).rejects.toMatchObject({beforeDispatch:true});
        tick(1);
        expect(tab().unresolved(alice)).toHaveLength(1);
        expect(tab().merge('51',[coin(3)])).toEqual([]);
        await expect(tab().reconcile(id(3),{...observed,is_accepted:false})).rejects.toThrow(/match/);
        expect(tab().unresolved(alice)).toHaveLength(1);
      }
      await expect(tab().reconcile(id(3),observed)).resolves.toBe(true);
      expect(tab().unresolved(alice)).toEqual([]);
      expect(tab().merge('51',[coin(3)])).toEqual([coin(3)]);
      expect(next).not.toHaveBeenCalled();
      expect(lost).toHaveBeenCalledOnce();
    });

  it('keeps an unresolved parent reserved even when a stale index entry suggests an output', async () => {
    const {tab,tick}=context();
    const send=vi.fn(async()=>true);
    await expect(tab().submit(id(1),spend(0),async()=>{throw new Error('dropped');},alice))
      .rejects.toMatchObject({outcomeUnknown:true});
    tick(86400000);
    expect(tab().merge('51',[coin(1)])).toEqual([]);
    await expect(tab().submit(id(2),spend(1),send,bob)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await tab().reconcile(id(1),{transaction_id:id(1),is_accepted:true,
      inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:0}]});
    expect(tab().merge('51',[coin(1)])).toEqual([coin(1)]);
  });

  it('checks a displacement after reserving but before invoking the transport',async()=>{
    const {storage,tab}=context();
    const send=vi.fn(async()=>true);
    const setup=tab();
    await setup.submit(id(1),spend(0),async()=>true);
    let competed=false;
    const locks={request:async(_,options,work)=>{
      const result=work({});
      if (!competed) { competed=true; tab().invalidate(id(1)); }
      return result;
    }};
    const one=createPendingChain({storage,locks,requireDurable:true,now:()=>0});
    await expect(one.submit(id(2),spend(1),send,alice)).rejects.toMatchObject({beforeDispatch:true});
    expect(send).not.toHaveBeenCalled();
    expect(tab().unresolved()).toEqual([]);
  });

  it('retains the local stop when the browser drops the displacement write',async()=>{
    const {storage,tab}=context();
    const a=tab();
    await a.submit(id(1),spend(0),async()=>true);
    storage.setItem=()=>{};
    expect(()=>a.invalidate(id(1))).toThrow(/storage/);
    expect(a.merge('51',[coin(1)])).toEqual([]);
  });

  it('suppresses an acknowledgement that arrives after another tab displaced the parent',async()=>{
    const {tab}=context();
    const a=tab();
    await a.submit(id(1),spend(0),async()=>true);
    await a.submit(id(2),spend(1),async()=>{tab().invalidate(id(1));return true;});
    expect(a.merge('51',[])).toEqual([]);
    expect(tab().merge('51',[coin(2)])).toEqual([]);
  });
});

describe('A5 consistent relay and indexed verdicts',()=>{
  const txid='af'.repeat(32);
  const spendReply={success:true,spend_tx_id:txid,submittedTxId:txid,network:'mainnet'};
  const observed={transaction_id:txid,is_accepted:true,inputs:[{previous_outpoint_hash:id(0),previous_outpoint_index:0}]};
  const held=[id(0)+':0'];
  it('retains the endpoint shapes and requires an ID and exact inputs for index evidence',()=>{
    expect(consistentSubmission(spendReply,txid)).toBe(true);
    expect(consistentSubmission({success:true,deploy_tx_id:txid,outpoint:txid+':0'},txid)).toBe(true);
    expect(matchesIndexedSpend(txid,held,{...observed,submittedTxId:txid.toUpperCase()})).toBe(true);
    expect(matchesIndexedSpend(txid,held,{...observed,transaction_id:undefined,submittedTxId:txid})).toBe(false);
    expect(matchesIndexedSpend(txid,held,{...observed,inputs:[]})).toBe(false);
  });
  it.each([{submitted_tx_id:id(7)},{submittedTxId:id(7)},{submittedTxId:null},{unavailable:true},
    {network:'testnet-12'},{network:null},{checked:false},{may_submit:false},{maySubmit:false},
    {checked:'true'},{pending:true},{outcome_unknown:true},{accepted:false}])('keeps contradictory %j unresolved',async patch=>{
    expect(consistentSubmission({...spendReply,...patch},txid)).toBe(false);
    expect(matchesIndexedSpend(txid,held,{...observed,...patch})).toBe(false);
    const storage=localStore();
    const tab=()=>createPendingChain({storage});
    const marker=vi.fn(async()=>{throw new Error('dropped');});
    await expect(tab().submit(txid,spend(0),marker)).rejects.toMatchObject({outcomeUnknown:true});
    await expect(tab().reconcile(txid,{...observed,...patch})).rejects.toThrow('match');
    await expect(tab().submit(id(2),spend(0),marker)).rejects.toMatchObject({outcomeUnknown:true});
    expect(marker).toHaveBeenCalledOnce();
    expect(tab().unresolved()).toHaveLength(1);
    await expect(tab().reconcile(txid,observed)).resolves.toBe(true);
    expect(tab().unresolved()).toEqual([]);
  });
});
