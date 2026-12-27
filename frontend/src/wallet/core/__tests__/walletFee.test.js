import { describe, it, expect } from 'vitest';
import { quoteWalletFee, enforceWalletFee, feeBasis, massAndSizeForShape } from '../feeMass.js';
import { createSessionKeyring } from '../../ext/sessionKeyring.js';
import { entropyMnemonic } from '../derivation.js';
import { assertFinalSendShape, planSendTransaction, signSendTransaction } from '../sendTx.js';
import { reviewLines } from '../txReview.js';

const claim = budget => ({
  version:1, payloadLen:110,
  inputs:[{value:'12500000', scriptLen:35, covenant:true, sigScriptLen:5809, sigOps:0, computeBudget:budget}],
  outputs:[{value:'7200000',scriptLen:35,covenant:true},{value:'3800000',scriptLen:34}],
});

describe('B5 mainnet fee quote pinning', () => {
  it.each([[78,'14736','1473600'],[30,'9936','1241200']])('matches the backend v1_claim budget %i', (budget,computeMass,relayFloorSompi) => {
    const quote = quoteWalletFee(claim(budget));
    expect(quote).toMatchObject({ version:1, computeMass, relayFloorSompi,
      serializedBytes:'6206', normalizedTransientMass:'12412', paidFeeSompi:'1500000',
      sompiPerGram:'100', localMarginPercent:25, boundOutputs:1, payloadBytes:'110' });
    expect(() => JSON.stringify(quote)).not.toThrow();
    expect(() => enforceWalletFee(quote)).not.toThrow();
  });
  it('distinguishes the relay estimate from the wallet target and detached estimate', () => {
    const quote = quoteWalletFee(claim(30));
    expect(feeBasis(quote)).toMatch(/v1.*1241200 sompi.*100 sompi.*25%/);
    expect(feeBasis({...quote,partial:true})).toMatch(/final witness/i);
  });
  it.each([null, false, [ [] ], Number.MAX_SAFE_INTEGER+1, 1.1])('rejects invalid serialized shape quantities %j', size => {
    expect(() => massAndSizeForShape([{sigScriptLen:size,sigOps:1}],[34],0)).toThrow(/sigScriptLen/);
  });
  it('counts binding plurality separately from relay mass and refuses excessive storage', () => {
    const quote = quoteWalletFee({version:1,payloadLen:0,
      inputs:[{value:'1966624000',scriptLen:34,sigScriptLen:66,sigOps:0,computeBudget:11},
        {value:'20000000',scriptLen:35,covenant:true,sigScriptLen:220,sigOps:0,computeBudget:50}],
      outputs:[{value:'10000000',scriptLen:35,covenant:true},{value:'20000000',scriptLen:35,covenant:true},
        {value:'1954124000',scriptLen:34}],
    });
    expect(quote.storageMass).toBe('595981');
    expect(() => enforceWalletFee(quote)).toThrow(/storage mass/i);
  });
  it.each([null, -1, 65536, 1.1, [ [] ], '0x10', Number.MAX_SAFE_INTEGER+1])('refuses malformed compute budget %j', budget => {
    expect(() => quoteWalletFee(claim(budget))).toThrow(/budget/i);
  });
  it.each(['zero','negative','overflow','unsafe','future','binding'])('refuses %s amounts or unsupported version transitions', mode => {
    const tx = claim(30);
    if (mode === 'zero') tx.outputs[0].value = '0';
    if (mode === 'negative') tx.outputs[0].value = '13000000';
    if (mode === 'overflow') tx.inputs.push({...tx.inputs[0],value:'18446744073709551615'});
    if (mode === 'unsafe') tx.inputs[0].value = Number.MAX_SAFE_INTEGER+1;
    if (mode === 'future') tx.version = 2;
    if (mode === 'binding') tx.version = 0;
    expect(() => quoteWalletFee(tx)).toThrow(/version|binding|amount|total|budget/);
  });
});

const recipient = 'kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf';
const send = {utxos:[{txid:'aa'.repeat(32),index:0,amountSompi:'500000000'}],toAddress:recipient,amountSompi:'100000000'};
async function ring() {
  const values = new Map();
  const keyring = createSessionKeyring({get: k=>values.get(k),set:(k,v)=>values.set(k,v),remove:k=>values.delete(k)},
    {kdfParams:{t:1,m:64,p:1}});
  await keyring.importMnemonic(entropyMnemonic(new Uint8Array(16)),'a long synthetic passphrase');
  return keyring;
}
describe('Wallet review before signature', () => {
  it('prices no-change and change sends and reconciles every sompi through the final shape', async () => {
    const wallet = await ring();
    const exact = {...send,amountSompi:'499797000'};
    for (const [request,count] of [[exact,1],[send,2]]) {
      const {preview} = wallet.buildSend(request);
      expect(preview.feeQuote.outputCount).toBe(count);
      expect(preview.feeQuote.paidFeeSompi).toBe(preview.totalFeeSompi);
      expect(BigInt(preview.totalInSompi)).toBe(BigInt(preview.totalFeeSompi) + BigInt(preview.amountSompi) + BigInt(preview.changeSompi));
      const {restTransaction} = wallet.confirmSend(request);
      expect(restTransaction.transaction.outputs).toHaveLength(count);
      expect(() => { restTransaction.transaction.inputs[0].signatureScript += '00'; }).toThrow();
      expect(() => { restTransaction.transaction.outputs[0].amount = '0'; }).toThrow();
    }
    expect(wallet.buildSend(exact).preview.feeQuote.relayFloorSompi).toBe('162400');
    expect(wallet.buildSend(send).preview.feeQuote.relayFloorSompi).toBe('203600');
  });
  it('distinguishes the applied base fee from the final one-output target at the change boundary', async () => {
    const wallet = await ring();
    const request = {...send,amountSompi:'496745501'};
    const {preview} = wallet.buildSend(request);
    expect(preview).toMatchObject({feeSompi:'254500',foldedDustSompi:'2999999',totalFeeSompi:'3254499',
      feeQuote:{relayFloorSompi:'162400',recommendedSompi:'203000',paidFeeSompi:'3254499',outputCount:1}});
    const explanation = feeBasis(preview.feeQuote,preview);
    expect(explanation).toContain('Wallet target is 203000 sompi (+25%).');
    expect(explanation).toContain('The wallet kept a base fee of 254500 sompi to avoid tiny change.');
    const {restTransaction} = wallet.confirmSend(request);
    expect(restTransaction.transaction.outputs.map(output=>output.amount)).toEqual([request.amountSompi]);
    // At exactly the minimum change value the whole second output is preserved.
    const exact = wallet.buildSend({...request,amountSompi:'496745500'}).preview;
    expect(exact).toMatchObject({changeSompi:'3000000',foldedDustSompi:'0',totalFeeSompi:'254500',
      feeQuote:{recommendedSompi:'254500',outputCount:2}});
    expect(feeBasis(exact.feeQuote,exact)).toBe(feeBasis(exact.feeQuote));
  });
  it('does not describe an explicit fee or a detached estimate as automatic change handling', async () => {
    const wallet = await ring();
    const {preview} = wallet.buildSend({...send,feeSompi:'350000',amountSompi:'499649999'});
    expect(preview).toMatchObject({feePolicy:'explicit',feeSompi:'350000',foldedDustSompi:'1'});
    const explanation = feeBasis(preview.feeQuote,preview);
    expect(explanation).toContain('Selected base fee is 350000 sompi.');
    expect(explanation).not.toContain('tiny change');
    const detached = {...preview.feeQuote,partial:true};
    expect(feeBasis(detached,preview)).toBe(feeBasis(detached));
    expect(feeBasis(detached,preview)).toMatch(/final witness/);
  });
  it.each([{feeSompi:'10000'},{feeSompi:'399900000'},{amountSompi:'1'},{amountSompi:'3000000',utxos:[{...send.utxos[0],amountSompi:'6254500'}]}])(
    'blocks an uneconomic or unrelayable send %j before preview and signature', async change => {
      const wallet = await ring();
      expect(() => wallet.buildSend({...send,...change})).toThrow(/fee|storage/i);
      expect(() => wallet.confirmSend({...send,...change})).toThrow(/fee|storage/i);
    });
  it.each(['gas','budget','sighash','payload','alias','outpoint alias','body alias'])('requires a new review after signed %s drift', async field => {
    const { deriveReceiveKey, mnemonicSeed } = await import('../derivation.js');
    const k = deriveReceiveKey(mnemonicSeed(entropyMnemonic(new Uint8Array(16))),0);
    const plan = planSendTransaction({...send,changeAddress:k.address,senderXonlyHex:k.xonlyHex});
    const {restTransaction} = signSendTransaction(plan,k.privateKey);
    k.privateKey.fill(0);
    const tx = restTransaction.transaction;
    if (field === 'gas') tx.gas = '1';
    if (field === 'budget') tx.inputs[0].computeBudget = 44;
    if (field === 'sighash') tx.inputs[0].signatureScript = tx.inputs[0].signatureScript.slice(0,-2)+'02';
    if (field === 'payload') tx.payload = false;
    if (field === 'alias') tx.outputs[0].value = '0';
    if (field === 'outpoint alias') tx.inputs[0].previousOutpoint.txid = '11'.repeat(32);
    if (field === 'body alias') restTransaction.tx = tx;
    expect(() => assertFinalSendShape(plan,restTransaction)).toThrow(/review|witness|quote/i);
  });
  it('formats a large exact sompi amount without rounding to a whole coin', () => {
    const n = 10000000000000001n;
    const lines = reviewLines({version:0,network:'mainnet',inputs:[],outputs:[],recipientSompi:n,changeSompi:0n,
      feeSompi:0n,totalInSompi:n,totalOutSompi:n,lockTime:0n,unknownScripts:[]});
    expect(lines.join(' ')).toContain('100000000.00000001 KAS');
  });
});

describe('B5 detached signing request', () => {
  const scriptPublicKey = '000020' + '22'.repeat(32) + 'ac';
  const base = () => ({
    version:1,
    inputs:[{transactionId:'cc'.repeat(32),index:0,sequence:'0',sigOpCount:0,computeBudget:11,
      utxo:{scriptPublicKey,amount:'100000000'}}],
    outputs:[{value:'99000000',scriptPublicKey}],
    payload:'abcd',
  });
  const request = tx => ({txJsonString:JSON.stringify(tx),options:{signInputs:[0]}});
  it.each(['budget','witness'])('expires review on %s drift even when the signature digest stays identical', async mode => {
    const wallet = await ring();
    const tx = base();
    const before = wallet.signPsktSummary(request(tx));
    if (mode === 'budget') tx.inputs[0].computeBudget += 1;
    if (mode === 'witness') tx.inputs[0].signatureScript = '51'.repeat(67);
    const after = wallet.signPsktSummary(request(tx));
    expect(before.digests[0].sighashHex).toBe(after.digests[0].sighashHex);
    expect(() => wallet.signPskt(request(tx), before.digests)).toThrow(/review|preview/);
    expect(after.digests[0].reviewBinding).toMatch(/^[a-f0-9]{64}$/);
    expect(after.digests[0].reviewBinding).not.toBe(before.digests[0].reviewBinding);
  });
  it('pins two budgets and the actual contract witness into the detached estimate', async () => {
    const wallet = await ring();
    const tx = base();
    const contract = '0000aa20' + 'bb'.repeat(32) + '87';
    tx.inputs.push({...tx.inputs[0],index:1,signatureScript:'51'.repeat(250),computeBudget:33,
      utxo:{amount:'100000000',scriptPublicKey:contract,covenantId:'77'.repeat(32)}});
    tx.outputs.push({value:'100000000',scriptPublicKey:contract,covenant:{authorizingInput:1,covenantId:'77'.repeat(32)}});
    const {summary} = wallet.signPsktSummary(request(tx));
    expect(summary.feeQuote).toMatchObject({partial:true,version:1,witnessBytes:['66','250'],
      paidFeeSompi:'1000000',boundOutputs:1,payloadBytes:'2'});
    tx.inputs[1].signatureScript += '51'.repeat(6000);
    expect(() => wallet.signPsktSummary(request(tx))).toThrow(/fee/i);
    expect(() => wallet.signPskt(request(tx))).toThrow(/fee/i);
  });
  it.each(['oversized budget','missing budget','zero value','low fee','excessive fee','tiny output','repeated input','duplicate key','non-native gas','unsafe amount','omitted index','outpoint conflict','wrapper conflict','amount conflict'])(
    'does not approve or sign %s', async mode => {
      const wallet = await ring();
      const tx = base();
      if (mode === 'oversized budget') tx.inputs[0].computeBudget = 65536;
      if (mode === 'missing budget') delete tx.inputs[0].computeBudget;
      if (mode === 'zero value') tx.outputs[0].value = '0';
      if (mode === 'low fee') tx.outputs[0].value = '99990000';
      if (mode === 'excessive fee') tx.outputs[0].value = '50000000';
      if (mode === 'tiny output') tx.outputs.push({value:'10',scriptPublicKey});
      if (mode === 'non-native gas') tx.gas = '1';
      if (mode === 'repeated input') { tx.inputs.push(tx.inputs[0]); tx.outputs[0].value = '199000000'; }
      if (mode === 'omitted index') delete tx.inputs[0].index;
      if (mode === 'outpoint conflict') tx.inputs[0].previousOutpoint = {transactionId:'ee'.repeat(32),index:0};
      if (mode === 'wrapper conflict') tx.tx = structuredClone(tx);
      if (mode === 'amount conflict') tx.inputs[0].utxo.value = '99999999';
      const payload = request(tx);
      if (mode === 'duplicate key') payload.txJsonString = payload.txJsonString.replace('"value":','"value":"50000000","value":');
      if (mode === 'unsafe amount') payload.txJsonString = payload.txJsonString.replace('"100000000"', '100000000.000000001');
      expect(() => wallet.signPsktSummary(payload)).toThrow();
      expect(() => wallet.signPskt(payload)).toThrow();
    });
});
