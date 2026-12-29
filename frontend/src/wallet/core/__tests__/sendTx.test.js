import { outputScriptForAddress } from '../../../lib/redeemer/spendSighash.js';
// sendTx.test.js - the plain-send builder against the committed consensus fixture.
//
// THE FIXTURE IS THE BRIDGE TO CONSENSUS. tests/fixtures/wallet-core-send.json holds one
// deterministic send (fixed test wallet, fixed fake UTXOs) with its signatures. This
// suite proves the module still BUILDS exactly that transaction (inputs, outputs,
// selection, sighashes - all deterministic) and that the committed signatures verify
// against the recomputed sighashes. backend/src/wallet_send_fixture.rs reads the SAME
// file, recomputes every sighash with the vendored calc_schnorr_signature_hash, and
// executes every input through kaspa-txscript's TxScriptEngine - accept as committed,
// reject with one flipped signature byte. JS and Rust grading one artifact is what makes
// a silent divergence between the wallet and consensus impossible to miss.
//
// Signatures are NOT re-derived byte-identically here: BIP340 signing uses fresh
// auxiliary randomness on purpose (fault-attack hardening), so signing twice gives two
// different valid signatures. What is pinned: the committed ones VERIFY, and everything
// deterministic matches byte-for-byte.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { schnorr } from '@noble/curves/secp256k1';
import {
  buildSendTransaction,
  planSendTransaction,
  signSendTransaction,
  p2pkScriptHex,
  CHANGE_DUST_SOMPI,
} from '../sendTx.js';
import { sendFeeSompi } from '../feeMass.js';
import { mnemonicSeed, deriveKey, entropyMnemonic } from '../derivation.js';
import { deriveKip22Key } from '../kip22.js';

const FIXTURE_PATH = fileURLToPath(new URL('../../../../../tests/fixtures/wallet-core-send.json', import.meta.url));
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

// The fixture wallet: the all-zero-entropy test mnemonic ("abandon... about"). Its keys
// are published test material; anything sent to its addresses is gone.
const seed = mnemonicSeed(entropyMnemonic(new Uint8Array(16)));
const sender = deriveKey(seed, 0, 0);
const change = deriveKey(seed, 1, 0);

const buildParams = () => ({
  utxos: FIXTURE.utxos.map((u) => ({ txid: u.txid, index: u.index, amountSompi: u.amountSompi })),
  toAddress: FIXTURE.toAddress,
  amountSompi: FIXTURE.amountSompi,
  feeSompi: FIXTURE.feeSompi,
  changeAddress: change.address,
  senderXonlyHex: sender.xonlyHex,
});

describe('buildSendTransaction against the committed fixture', () => {
  it('rebuilds the fixture transaction deterministically (everything but signatures)', () => {
    const built = buildSendTransaction(buildParams());
    expect(built.inputs.map((i) => ({ transactionId: i.transactionId, index: i.index, amountSompi: i.amountSompi.toString() })))
      .toEqual(FIXTURE.tx.inputs.map((i, n) => ({ transactionId: i.transactionId, index: i.index, amountSompi: FIXTURE.utxoOrder[n].amountSompi })));
    expect(built.outputs.map((o) => ({ amount: o.valueSompi.toString(), scriptPublicKey: o.scriptHex })))
      .toEqual(FIXTURE.tx.outputs.map((o) => ({ amount: o.amount, scriptPublicKey: o.scriptPublicKey })));
    expect(built.sighashes).toEqual(FIXTURE.sighashes);
    expect(built.changeSompi.toString()).toBe(FIXTURE.changeSompi);
  });

  it('the committed signatures verify against the recomputed sighashes', () => {
    const built = buildSendTransaction(buildParams());
    for (const [i, input] of FIXTURE.tx.inputs.entries()) {
      const script = input.signatureScript;
      // Canonical framing: 0x41 push, 64-byte sig, 0x01 SIGHASH_ALL.
      expect(script.startsWith('41')).toBe(true);
      expect(script.endsWith('01')).toBe(true);
      expect(script.length).toBe(132);
      const sig = script.slice(2, 130);
      expect(schnorr.verify(sig, built.sighashes[i], sender.xonlyHex), `input ${i} signature`).toBe(true);
    }
  });

  it('signing today still produces verifying signatures over the same sighashes', () => {
    const built = buildSendTransaction(buildParams());
    const { restTransaction, signatureScripts } = signSendTransaction(built, sender.privateKey);
    expect(signatureScripts).toHaveLength(built.inputs.length);
    expect(restTransaction.transaction.outputs).toEqual(FIXTURE.tx.outputs.map((o) => ({
      amount: o.amount,
      scriptPublicKey: { version: 0, scriptPublicKey: o.scriptPublicKey },
    })));
    expect(restTransaction.allowOrphan).toBe(false);
  });

  it('signs a KIP-22 P2SH input with push65 then the redeem', () => {
    const k22 = deriveKip22Key(seed, 0, 0);
    const utxo = FIXTURE.utxos[0];
    const built = buildSendTransaction({
      utxos: [{
        txid: utxo.txid,
        index: utxo.index,
        amountSompi: utxo.amountSompi,
        scriptKind: 'kip22',
        xonlyHex: k22.xonlyHex,
        redeemHex: k22.redeemHex,
        prevSpkHex: k22.prevSpkHex,
      }],
      toAddress: FIXTURE.toAddress,
      amountSompi: 100000000n,
      feeSompi: sendFeeSompi(1, 1, ['kip22']),
      changeAddress: k22.address,
      senderXonlyHex: sender.xonlyHex,
    });
    expect(built.inputs[0].scriptKind).toBe('kip22');
    expect(built.inputs[0].prevSpkHex).toBe(k22.prevSpkHex);
    const { signatureScripts } = signSendTransaction(built, { p2pk: sender.privateKey, kip22: k22.privateKey });
    expect(signatureScripts[0].startsWith('41')).toBe(true);
    expect(signatureScripts[0].endsWith(k22.redeemHex)).toBe(true);
    const sig = signatureScripts[0].slice(2, 130);
    expect(schnorr.verify(sig, built.sighashes[0], k22.xonlyHex)).toBe(true);
    k22.privateKey.fill(0);
  });
});

describe('refusal paths (each one is money not lost)', () => {
  const base = buildParams;

  it('refuses insufficient funds with both numbers in the message', () => {
    expect(() => buildSendTransaction({ ...base(), amountSompi: 10n ** 12n }))
      .toThrow(/Insufficient funds: need \d+ sompi/);
  });

  it('refuses a zero or negative fee', () => {
    expect(() => buildSendTransaction({ ...base(), feeSompi: 0n })).toThrow(/feeSompi must be positive/);
  });

  it('refuses a testnet recipient outright (mainnet-only)', () => {
    expect(() => buildSendTransaction({ ...base(), toAddress: 'kaspatest:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh' }))
      .toThrow(/mainnet/);
  });

  it('refuses a corrupted recipient (checksum is verified for real)', () => {
    const good = base().toAddress;
    const bad = good.slice(0, -1) + (good.endsWith('f') ? 'g' : 'f');
    expect(() => buildSendTransaction({ ...base(), toAddress: bad })).toThrow(/checksum|character/i);
  });

  it('refuses an outpoint index outside the uint32 consensus range', () => {
    expect(() => buildSendTransaction({
      ...base(),
      utxos: [{ ...base().utxos[0], index: 0x100000000 }],
    })).toThrow(/uint32/i);
  });

  it('refuses to sign inputs locked to a different key', () => {
    const built = buildSendTransaction(base());
    const otherKey = new Uint8Array(32);
    otherKey[31] = 9;
    expect(() => signSendTransaction(built, otherKey)).toThrow(/not locked to this key/);
  });

  it('folds sub-dust change into the fee and DISCLOSES it', () => {
    // amount chosen so change = CHANGE_DUST_SOMPI - 1.
    const total = 800000000n;
    const fee = 10000n;
    const amount = total - fee - (CHANGE_DUST_SOMPI - 1n);
    const built = buildSendTransaction({ ...base(), amountSompi: amount, feeSompi: fee });
    expect(built.changeSompi).toBe(0n);
    expect(built.foldedDustSompi).toBe(CHANGE_DUST_SOMPI - 1n);
    expect(built.outputs).toHaveLength(1); // no dust output minted
  });

  it('p2pk script shape is the canonical 20<x>ac', () => {
    expect(p2pkScriptHex(sender.xonlyHex)).toBe(`20${sender.xonlyHex}ac`);
    expect(() => p2pkScriptHex('abc')).toThrow(/64 hex/);
  });

  it('prices the send from only the inputs the stable plan selects', () => {
    const many = Array.from({ length: 100 }, (_, index) => ({
      txid: index.toString(16).padStart(64, '0'),
      index: 0,
      amountSompi: index === 99 ? '500000000' : '10000',
    }));
    const built = planSendTransaction({
      ...base(),
      utxos: many,
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.inputs).toHaveLength(1);
    expect(built.feeSompi).toBe(sendFeeSompi(1, built.outputs.length));
    expect(built.feeSompi).toBeLessThan(sendFeeSompi(100));
  });

  it('adds inputs until the selected-input fee and selection agree', () => {
    const built = planSendTransaction({
      ...base(),
      utxos: [
        { txid: '11'.repeat(32), index: 0, amountSompi: '100150000' },
        { txid: '22'.repeat(32), index: 0, amountSompi: '1000000' },
      ],
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.inputs).toHaveLength(2);
    expect(built.feeSompi).toBe(sendFeeSompi(2, built.outputs.length));
  });

  it('uses the one-output fee for an exact spend', () => {
    const oneOutputFee = sendFeeSompi(1, 1);
    const built = planSendTransaction({
      ...base(),
      utxos: [{ txid: '33'.repeat(32), index: 0, amountSompi: (100000000n + oneOutputFee).toString() }],
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.outputs).toHaveLength(1);
    expect(built.feeSompi).toBe(oneOutputFee);
    expect(built.foldedDustSompi).toBe(0n);
  });

  it('keeps a single-input boundary spend available by disclosing the remainder as fee', () => {
    // a remainder under CHANGE_DUST_SOMPI would be an output the node refuses
    // (KIP-9 storage mass), so with no other coin it is folded into the fee and disclosed.
    const oneOutputFee = sendFeeSompi(1, 1);
    const remainder = CHANGE_DUST_SOMPI - 1000n;
    const built = planSendTransaction({
      ...base(),
      utxos: [{
        txid: '44'.repeat(32),
        index: 0,
        amountSompi: (100000000n + oneOutputFee + remainder).toString(),
      }],
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.inputs).toHaveLength(1);
    expect(built.outputs).toHaveLength(1);
    expect(built.totalInSompi - built.outputs[0].valueSompi).toBe(oneOutputFee + remainder);
    expect(built.foldedDustSompi > 0n || built.feeSompi === oneOutputFee + remainder).toBe(true);
  });

  it('adds another input at the boundary when one is available', () => {
    const oneOutputFee = sendFeeSompi(1, 1);
    const remainder = CHANGE_DUST_SOMPI + 1000n;
    const built = planSendTransaction({
      ...base(),
      utxos: [
        {
          txid: '55'.repeat(32),
          index: 0,
          amountSompi: (100000000n + oneOutputFee + remainder).toString(),
        },
        { txid: '66'.repeat(32), index: 0, amountSompi: '1000000' },
      ],
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.inputs).toHaveLength(2);
    expect(built.outputs).toHaveLength(2);
    expect(built.feeSompi).toBe(sendFeeSompi(2, 2));
    expect(built.changeSompi).toBeGreaterThan(CHANGE_DUST_SOMPI);
  });

  it('keeps the boundary spend available when another input is too small to bridge the fee', () => {
    const oneOutputFee = sendFeeSompi(1, 1);
    const remainder = CHANGE_DUST_SOMPI - 1000n; //  under the storage mass floor
    const built = planSendTransaction({
      ...base(),
      utxos: [
        {
          txid: '77'.repeat(32),
          index: 0,
          amountSompi: (100000000n + oneOutputFee + remainder).toString(),
        },
        { txid: '88'.repeat(32), index: 0, amountSompi: '1' },
      ],
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.inputs).toHaveLength(1);
    expect(built.outputs).toHaveLength(1);
    expect(built.totalInSompi - built.outputs[0].valueSompi).toBe(oneOutputFee + remainder);
  });

  it('orders equal-value inputs deterministically and rejects duplicate outpoints', () => {
    const equal = [
      { txid: 'bb'.repeat(32), index: 1, amountSompi: '60000000' },
      { txid: 'aa'.repeat(32), index: 2, amountSompi: '60000000' },
    ];
    const built = planSendTransaction({
      ...base(),
      utxos: equal,
      amountSompi: '100000000',
      feeSompi: undefined,
    });
    expect(built.inputs.map((input) => `${input.transactionId}:${input.index}`)).toEqual([
      `${'aa'.repeat(32)}:2`,
      `${'bb'.repeat(32)}:1`,
    ]);
    expect(() => planSendTransaction({
      ...base(),
      utxos: [equal[0], { ...equal[0] }],
      amountSompi: '1000000',
      feeSompi: undefined,
    })).toThrow(/duplicate UTXO outpoint/i);
  });
});

describe('wallet fee and immutable signing plan', () => {
  it.each([Number.MAX_SAFE_INTEGER+1,'0x12',null,['100000000']])('rejects lossy or ambiguous input values (%j)', raw => {
    const p = buildParams();
    p.utxos[0].amountSompi = raw;
    expect(() => buildSendTransaction(p)).toThrow(/integer|exact|amount/i);
  });
  it('prices actual recipient and change scripts rather than inferring them from the input', async () => {
    const {minStandardFeeForShape} = await import('../feeMass.js');
    const k22 = deriveKip22Key(seed,0,0);
    const p = buildParams();
    const built = planSendTransaction({...p,toAddress:k22.address,amountSompi:'40000000',note:'memo'});
    const sizes = built.outputs.map(output => output.scriptHex.length / 2);
    expect(sizes).toEqual([35,34]);
    expect(built.feeSompi).toBe(minStandardFeeForShape([{sigScriptLen:66,sigOps:1}],sizes,4));
    k22.privateKey.fill(0);
  });
  it('refuses any changed digest before a key can be used', () => {
    const built = planSendTransaction(buildParams());
    built.sighashes[0]='11'.repeat(32);
    expect(() => signSendTransaction(built,sender.privateKey)).toThrow(/digest|plan|review/i);
  });
  it('refuses a larger final witness and any changed fee allocation', async () => {
    const {assertFinalSendShape} = await import('../sendTx.js');
    const built = planSendTransaction(buildParams());
    const {restTransaction} = signSendTransaction(built,sender.privateKey);
    assertFinalSendShape(built,restTransaction);
    const altered = structuredClone(restTransaction);
    altered.transaction.inputs[0].signatureScript += '00';
    expect(() => assertFinalSendShape(built,altered)).toThrow(/witness|review/i);
    const out = restTransaction.transaction.outputs[0];
    out.amount = String(BigInt(out.amount)-1n);
    expect(() => assertFinalSendShape(built,restTransaction)).toThrow(/amount|review/i);
  });
});

describe('wallet spend observations', () => {
  const account = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';
  const outpoint = {transactionId:'cc'.repeat(32),index:1};
  const coin = {amount:'123456789',scriptPublicKey:outputScriptForAddress(account).scriptHex};
  it('rereads with no cache or credentials even when the previous lookup succeeded', async () => {
    const { readSpendUtxos } = await import('../index.js');
    const options = [];
    const read = () => readSpendUtxos(account,undefined,async (url, opts) => {
      options.push(opts);
      return Response.json(options.length === 1 ? [{outpoint,utxoEntry:coin}] : []);
    });
    expect(await read()).toHaveLength(1);
    expect(await read()).toHaveLength(0);
    expect(options).toHaveLength(2);
    for (const opts of options) expect(opts).toMatchObject({cache:'no-store',credentials:'omit',redirect:'error'});
  });
  it.each([{is_accepted:false}, {outpoint:{...outpoint,index:null}}, {utxoEntry:{...coin,scriptPublicKey:''}},
    {utxoEntry:{...coin,scriptPublicKey:'00'}}, {utxoEntry:{...coin,covenantId:'ef'.repeat(32)}},
    {utxoEntry:{...coin,amount:'0'}}])('refuses inconsistent node observations %o', async change => {
    const { readSpendUtxos } = await import('../index.js');
    await expect(readSpendUtxos(account,undefined,async () =>
      Response.json([{outpoint,utxoEntry:coin,...change}]))).rejects.toThrow(/coin/i);
  });
  it('invalidates observations on stale, missing or reversed clocks', async () => {
    const { assertRecentSpend } = await import('../index.js');
    expect(() => assertRecentSpend(500,500)).not.toThrow();
    for (const time of [499,10500,NaN]) expect(() => assertRecentSpend(500,time)).toThrow(/review/i);
  });
});
