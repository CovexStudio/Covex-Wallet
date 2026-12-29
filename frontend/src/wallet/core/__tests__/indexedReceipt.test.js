import { describe,it,expect,vi } from 'vitest';
import { readIndexedTransaction } from '../indexedReceipt.js';
import { readIndexedSpendJson,readSpendJson } from '../../../lib/spendJson.js';
import { matchesIndexedSpend } from '../pendingChain.js';

const txid='01'.repeat(32);
const input='ff'.repeat(32);
const prefix='{"transaction_id":"'+txid+'","is_accepted":true,';
const point='{"previous_outpoint_hash":"'+input+'","previous_outpoint_index":0';
const exact=prefix+'"inputs":['+point+',"sequence":18446744073709551615}]}';
const response=body=>({status:200,ok:true,redirected:false,text:async()=>body});

describe('user-initiated index evidence',()=>{
  it('sends only the public ID and keeps a uint64 sequence exact without relaxing spend imports',async()=>{
    const fetchImpl=vi.fn(async()=>response(exact));
    const signal=new AbortController().signal;
    const observed=await readIndexedTransaction(txid,signal,fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('https://api.kaspa.org/transactions/'+txid+'?inputs=true&outputs=true',{
      signal,cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',credentials:'omit',
    });
    expect(observed.inputs[0].sequence).toBe('18446744073709551615');
    expect(matchesIndexedSpend(txid,[input+':0'],observed)).toBe(true);
    expect(()=>readSpendJson(exact)).toThrow(/integer/);
  });
  it.each([
    prefix+'"is_accepted":false}',prefix+'"is_\\u0061ccepted":true}',prefix+'"txId":"bad","txId":"ok"}',
    exact.replace('"sequence"', '"amount"'),exact.replace('51615','51616'),
    exact.replace(':0,',':0.00000000001,'),exact.replace(':0,',':1e0,'),
    exact.replace(':0,',':9007199254740993,'),exact.replace(':0,',':1,"previous_outpoint_index":0,'),
    '{"sequence":[18446744073709551615]}','{"sequence":true,"amount":18446744073709551615}',
  ])('rejects duplicate or imprecise reply %# before any indexed decision',async body=>{
    expect(()=>readIndexedSpendJson(body)).toThrow();
    await expect(readIndexedTransaction(txid,null,async()=>response(body))).rejects.toThrow();
  });
  it('refuses redirects, incomplete bodies, invalid IDs and reads that outlive their caller',async()=>{
    const fetchImpl=vi.fn(async()=>response(exact));
    await expect(readIndexedTransaction('bad',null,fetchImpl)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    for(const override of [{status:206},{redirected:true},{status:404,ok:false}]) {
      await expect(readIndexedTransaction(txid,null,async()=>({...response(exact),...override}))).rejects.toThrow();
    }
    const controller=new AbortController();
    await expect(readIndexedTransaction(txid,controller.signal,async()=>{
      controller.abort();
      return response(exact);
    })).rejects.toThrow();
  });
});
