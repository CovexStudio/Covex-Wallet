import { afterEach, expect, it, vi } from 'vitest';
import { makeError, makeResponse } from '../messages.js';

const txid = 'ab'.repeat(32);
const origin = 'https://review.invalid';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function bridge() {
  const page = Object.assign(new EventTarget(), {
    location:{ origin, href:origin + '/review' }, document:new EventTarget(), crypto:globalThis.crypto,
    postMessage:vi.fn(),
  });
  vi.stubGlobal('window',page);
  vi.stubGlobal('self',page);
  await import('../../../../../wallet/extension/src/inject.js');
  const reply = build => {
    const id = page.postMessage.mock.calls.at(-1)[0].msg.id;
    page.dispatchEvent(Object.assign(new Event('message'), {
      source:page,origin,data:{channel:'covex-relay:ext->page',response:build(id)},
    }));
  };
  return { provider:page.covex, reply };
}

it.each([
  {error:'rejected'}, {success:false}, {network:'testnet'}, {cancelled:true}, {accepted:false},
  {outcomeUnknown:true}, {txid:'cd'.repeat(32)}, {account:'elsewhere'},
])('classifies a contradictory extension transport as uncertain %j', async patch => {
  const {provider,reply}=await bridge();
  const response=id=>({...makeResponse(id,txid),...patch});
  const send=provider.sendKaspa('fictional',101);
  reply(response);
  await expect(send).rejects.toMatchObject({outcomeUnknown:true});
  const sign=provider.signMessage('synthetic');
  reply(response);
  await expect(sign).rejects.toMatchObject({outcomeUnknown:true,signatureOutcomeUnknown:true});
});

it('requires a single transaction id for note and plain sends and retains real refusals', async () => {
  const {provider,reply}=await bridge();
  for (const request of [()=>provider.sendKaspa('fictional',101),()=>provider.sendKaspaWithNote('fictional',101,'example')]) {
    const good=request();
    reply(id=>makeResponse(id,txid));
    await expect(good).resolves.toBe(txid);
    const bad=request();
    reply(id=>makeResponse(id,{txid,network:'testnet'}));
    await expect(bad).rejects.toMatchObject({outcomeUnknown:true});
    const rejected=request();
    reply(id=>makeError(id,new Error('Declined')));
    await expect(rejected).rejects.toThrow('Declined');
    const conflict=request();
    reply(id=>({...makeError(id,new Error('Declined')),result:txid}));
    await expect(conflict).rejects.toMatchObject({outcomeUnknown:true});
  }
});

it('keeps bounded recovery fields when the worker reports an existing accepted receipt', async () => {
  const {provider,reply}=await bridge();
  const retry=provider.sendKaspa('fictional',101);
  reply(id=>makeError(id,Object.assign(new Error('Check history'),{acceptedReceipt:true,txid})));
  await expect(retry).rejects.toMatchObject({acceptedReceipt:true,txid});
});

it('withdraws a contradictory worker account refresh instead of publishing it', async () => {
  const page=Object.assign(new EventTarget(),{location:{origin},postMessage:vi.fn()});
  let notify;
  vi.stubGlobal('window',page);
  vi.stubGlobal('chrome',{runtime:{
    onMessage:{addListener:listener=>{notify=listener;}},
    sendMessage:async request=>({...makeResponse(request.id,['fixture']),error:'not permitted'}),
  }});
  await import('../../../../../wallet/extension/src/content.js');
  notify({covexAccountsRefresh:true});
  await vi.waitFor(()=>expect(page.postMessage).toHaveBeenCalledOnce());
  expect(page.postMessage.mock.calls[0][0].payload).toEqual([]);
});
