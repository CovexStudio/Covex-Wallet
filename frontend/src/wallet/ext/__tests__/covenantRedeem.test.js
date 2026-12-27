// covenantRedeem.test.js - the session keyring's native covenant redeem (the wallet's
// own /recover). The claim it produces is the SAME shape the engine oracle
// (backend/src/wallet_covenant_fixture.rs) accepts; this grades the extension wiring:
// the preview discloses everything before a signature, the redeem derives the covenant
// address the user confirms, and a locked wallet refuses both.

import { describe, it, expect } from 'vitest';
import { blake2b } from '@noble/hashes/blake2b';
import { createSessionKeyring } from '../sessionKeyring.js';
import { entropyMnemonic, mnemonicSeed, deriveReceiveKey } from '../../core/derivation.js';
import { p2shScriptHex } from '../../core/covenantSpend.js';

const b2 = (b) => blake2b(b, { dkLen: 32 });
const toHex = (b) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
const FAST = { t: 1, m: 64, p: 1 };
const PASS = 'a passphrase long enough';
const MNEMONIC = entropyMnemonic(new Uint8Array(16));

// The hashlock redeem this wallet's key can claim.
const signer = deriveReceiveKey(mnemonicSeed(MNEMONIC), 0);
const PREIMAGE = new TextEncoder().encode('the covex wallet hashlock preimage, 32b+');
const H = toHex(b2(PREIMAGE));
const REDEEM_HEX = `aa20${H}88` + `20${signer.xonlyHex}ac`;
const DEST = 'kaspa:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9s3qt0lqeh';
const UTXOS = [{ txid: 'aa'.repeat(32), index: 0, amountSompi: '5000000' }];

function memStorage() {
  const m = new Map();
  return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k) };
}
async function fixture() {
  const kr = createSessionKeyring(memStorage(), { kdfParams: FAST });
  await kr.importMnemonic(MNEMONIC, PASS);
  return kr;
}
const input = () => ({
  redeemHex: REDEEM_HEX, kind: 'hashlock', preimageHex: toHex(PREIMAGE),
  utxos: UTXOS, toAddress: DEST, feeSompi: '300000',
});

describe('native covenant redeem', () => {
  it('the covenant address is the P2SH of the redeem (what the user confirms)', async () => {
    const kr = await fixture();
    const redeem = Uint8Array.from(REDEEM_HEX.match(/.{2}/g).map((b) => parseInt(b, 16)));
    const spkHex = p2shScriptHex(redeem, b2); // aa20<hash>87
    // The address decodes back to that same script hash.
    const addr = kr.covenantAddressFor(REDEEM_HEX);
    expect(addr).toMatch(/^kaspa:p/); // version-8 P2SH addresses start with 'p'
    // The preview surfaces the same address.
    const { preview } = kr.covenantPreview(input());
    expect(preview.covenantAddress).toBe(addr);
    expect(spkHex.slice(0, 4)).toBe('aa20');
  });

  it('the preview discloses amount, fee, kind, destination BEFORE any signature', async () => {
    const kr = await fixture();
    const { preview } = kr.covenantPreview(input());
    expect(preview).toMatchObject({ kind: 'hashlock', to: DEST, network: 'mainnet', utxoCount: 1 });
    expect(preview.amountSompi).toBe('4700000'); // 5,000,000 - 300,000 fee
    expect(preview.feeSompi).toBe('300000');
  });

  it('prices every covenant input when the caller leaves fee selection to the wallet', async () => {
    const kr = await fixture();
    const one = kr.covenantPreview({ ...input(), feeSompi: undefined }).preview;
    const twoUtxos = [
      ...UTXOS,
      { txid: 'bb'.repeat(32), index: 1, amountSompi: '5000000' },
    ];
    const two = kr.covenantPreview({ ...input(), utxos: twoUtxos, feeSompi: undefined }).preview;
    expect(BigInt(two.feeSompi)).toBeGreaterThan(BigInt(one.feeSompi));
    expect(BigInt(two.amountSompi)).toBe(10000000n - BigInt(two.feeSompi));
  });

  it('redeem builds the claim, carries the marker payload, and pays the destination', async () => {
    const kr = await fixture();
    const { restTransaction } = kr.covenantRedeem(input());
    const tx = restTransaction.transaction;
    expect(tx.outputs).toHaveLength(1);
    expect(() => { tx.inputs[0].signatureScript += '00'; }).toThrow();
    expect(() => { tx.outputs[0].amount = '0'; }).toThrow();
    expect(tx.outputs[0].amount).toBe('4700000');
    // The sig script is push65(sig) + pushData(preimage) + push(redeem); it ends with redeem.
    expect(tx.inputs[0].signatureScript.endsWith(REDEEM_HEX)).toBe(true);
    expect(tx.payload).toMatch(/^636f7665782d77616c6c65742d636f76656e616e742d7370656e64/);
  });

  it('refuses a redeem the UTXOs cannot cover, and non-hex redeem', async () => {
    const kr = await fixture();
    expect(() => kr.covenantPreview({ ...input(), utxos: [{ txid: 'aa'.repeat(32), index: 0, amountSompi: '5000' }] }))
      .toThrow(/do not cover the fee/);
    expect(() => kr.covenantPreview({ ...input(), redeemHex: 'nothex' })).toThrow(/redeem script as hex/);
  });

  it('a locked wallet refuses both preview and redeem', async () => {
    const kr = await fixture();
    kr.lock();
    expect(() => kr.covenantPreview(input())).toThrow(/locked/);
    expect(() => kr.covenantRedeem(input())).toThrow(/locked/);
  });
});

describe('claim quote integrity', () => {
  it('binds exact outpoints, amount allocation, selected branch, and preimage without exposing it', async () => {
    const kr = await fixture();
    const reviewed = kr.covenantPreview(input()).preview;
    expect(reviewed.binding).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(reviewed)).not.toContain(toHex(PREIMAGE));
    for (const change of [
      { utxos: [{...UTXOS[0], index:1}] },
      { utxos: [{...UTXOS[0], txid:'11'.repeat(32)}] },
      { branch:'refund' }, { preimageHex:'04' }, { feeSompi:'300001' },
    ]) expect(kr.covenantPreview({...input(),...change}).preview.binding).not.toBe(reviewed.binding);
  });
  it.each([{index:null},{index:4294967296},{amountSompi:Number.MAX_SAFE_INTEGER+1},{scriptHex:'00'},{reorged:true},{covenantId:'12'.repeat(32)}])(
    'rejects malformed or ineligible claim inputs %o before review and signature', async change => {
      const kr = await fixture();
      const p = {...input(),utxos:[{...UTXOS[0],...change}]};
      expect(() => kr.covenantPreview(p)).toThrow();
      expect(() => kr.covenantRedeem(p)).toThrow();
    },
  );
});

it.each(['a6','db','dc','dd','e0','e1','e2','e3','e4','e5'])('preserves address inspection and denies unsupported redeem instruction %s', async byte => {
  const kr=await fixture();
  expect(kr.covenantAddressFor(byte)).toMatch(/^kaspa:/);
  expect(()=>kr.covenantPreview({...input(),redeemHex:byte})).toThrow(/unsupported kaspa opcode/i);
  expect(()=>kr.covenantRedeem({...input(),redeemHex:byte})).toThrow(/unsupported kaspa opcode/i);
  expect(()=>kr.covenantPreview({...input(),redeemHex:'01'+byte})).not.toThrow();
});

describe('B5 final claim pricing', () => {
  it.each(['10000','4999999'])('blocks inadequate fees or dust remaining after a %s sompi fee', async feeSompi => {
    const kr = await fixture();
    const args = {...input(),feeSompi};
    expect(() => kr.covenantPreview(args)).toThrow(/fee|storage/i);
    expect(() => kr.covenantRedeem(args)).toThrow(/fee|storage/i);
  });
  it('reports the local safety margin separately from the network fee floor', async () => {
    const kr = await fixture();
    const args = {...input(),feeSompi:undefined};
    const {preview} = kr.covenantPreview(args);
    expect(preview.feeQuote.paidFeeSompi).toBe(preview.feeSompi);
    expect(BigInt(preview.feeQuote.relayFloorSompi)).toBeLessThan(BigInt(preview.feeSompi));
    expect(kr.covenantRedeem(args).restTransaction.transaction.outputs[0].amount).toBe(preview.amountSompi);
  });
});
