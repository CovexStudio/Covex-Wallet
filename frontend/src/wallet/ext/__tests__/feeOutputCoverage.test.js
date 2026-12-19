// The same review is used by the hosted wallet and the extension. These
// fixtures exercise only preview and the provider wire, with no keys or RPC.
import { describe, expect, it } from 'vitest';
import { createCovexProvider } from '../providerShape.js';
import { PAGE_MESSAGES } from '../messages.js';
import { previewSignPskt } from '../signPskt.js';
import { addressFromScriptHex } from '../../core/txReview.js';
import { outputScriptForAddress } from '../../../lib/redeemer/spendSighash.js';

const keyCoin = '000020' + '66'.repeat(32) + 'ac';
const compressedCoin = '00002102' + '66'.repeat(32) + 'ab';
const contract = '0000aa20' + '77'.repeat(32) + '87';

function request(coin, signInputs, outputCount = 1) {
  return {
    txJsonString: JSON.stringify({
      version: 1,
      inputs: [contract, coin].map((scriptPublicKey, index) => ({
        transactionId: '44'.repeat(32), index, computeBudget: 10, sequence: '0',
        utxo: { amount: '1000000', scriptPublicKey },
      })),
      outputs: Array.from({ length: outputCount }, () => ({ value: '990000', scriptPublicKey: keyCoin })),
    }),
    options: { signInputs },
  };
}

describe('output coverage for plain fee inputs', () => {
  it('round-trips an ECDSA recipient using the standard script and refuses the wrong opcode', () => {
    const script = compressedCoin.slice(4);
    const address = addressFromScriptHex(script);
    expect(address).toMatch(/^kaspa:/);
    expect(outputScriptForAddress(address).scriptHex).toBe(script);
    expect(addressFromScriptHex(script.slice(0, -2) + 'ac')).toBe('');
    expect(addressFromScriptHex('2104' + script.slice(4))).toBe('');
  });

  it.each([2, 0x82, 4, 0x84])('refuses commitment %i without a covered output on either plain key format', sighashType => {
    for (const [coin, scheme] of [[keyCoin, 'schnorr'], [compressedCoin, 'ecdsa']]) {
      const mixed = request(coin, [{ index: 0, p2sh: true }, { index: 1, sighashType, scheme }]);
      expect(() => previewSignPskt(mixed)).toThrow(/without its outputs/);
    }
  });

  it.each([1, 0x81, 4, 0x84])('keeps the original mode %i when it covers an output', sighashType => {
    for (const [coin, scheme] of [[keyCoin, 'schnorr'], [compressedCoin, 'ecdsa']]) {
      const mixed = request(coin, [{ index: 1, sighashType, scheme }], 2);
      expect(previewSignPskt(mixed).digests).toMatchObject([{ index: 1, scheme, sighashType }]);
    }
  });

  it.each([1, 2, 4, 0x81, 0x82, 0x84])('preserves script-controlled input mode %i', sighashType => {
    const spend = request(contract, [{ index: 1, p2sh: true, sighashType }]);
    expect(previewSignPskt(spend).digests).toMatchObject([{ index: 1, sighashType }]);
  });

  it('accepts existing numeric and object requests through the unchanged provider wire', async () => {
    const provider = createCovexProvider(async (type, payload) => {
      expect(type).toBe(PAGE_MESSAGES.SIGN_PSKT);
      return previewSignPskt(payload).digests;
    });
    const expected = previewSignPskt(request(keyCoin, [{ index: 1, scheme: 'schnorr', sighashType: 1 }])).digests;
    await expect(provider.signPskt(request(keyCoin, [1]))).resolves.toEqual(expected);
    await expect(provider.signPskt(request(keyCoin, [{ index: 1 }]))).resolves.toEqual(expected);
    await expect(provider.signPskt(request(keyCoin, [{ index: 1, sighashType: 0x84 }]))).rejects.toThrow(/without its outputs/);
  });
});
