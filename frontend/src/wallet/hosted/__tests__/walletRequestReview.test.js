import { describe, it, expect } from 'vitest';
import { reviewSignRequest, entryLabel } from '../../../../../wallet/web/requestReview.js';
import { encodeKaspaAddress, ADDRESS_VERSION } from '../../../lib/multiparty/kaspaAddress.js';

const XONLY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const OTHER_XONLY = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const COV = 'ab'.repeat(32);
const COV_ID = '9f'.repeat(32);
const bytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
const ME = encodeKaspaAddress(bytes(XONLY), { version: ADDRESS_VERSION.PUBKEY });

function request({ outputs, inputs, options = {} }) {
  const tx = {
    version: 1, lockTime: '0', gas: '0', payload: '', subnetworkId: '00'.repeat(20),
    inputs: inputs || [
      { previousOutpoint: { transactionId: 'cd'.repeat(32), index: 0 }, sequence: '0', sigOpCount: 0, computeBudget: 10, utxo: { amount: '500000000', scriptPublicKey: `0000aa20${COV}87` } },
      { previousOutpoint: { transactionId: 'ef'.repeat(32), index: 1 }, sequence: '0', sigOpCount: 1, utxo: { amount: '120000000', scriptPublicKey: `000020${XONLY}ac` } },
    ],
    outputs,
  };
  return { txJsonString: JSON.stringify(tx), options: { signInputs: [{ index: 0, sighashType: 1 }], ...options }, walletAddresses: [ME], walletXonly: XONLY };
}

describe('covenant request review (R6-T6)', () => {
  const base = request({
    outputs: [
      { value: '400000000', scriptPublicKey: `0000aa20${COV}87`, covenant: { authorizingInput: 0, covenantId: COV_ID } },
      { value: '150000000', scriptPublicKey: `000020${XONLY}ac` },
      { value: '69000000', scriptPublicKey: `000020${OTHER_XONLY}ac` },
    ],
    options: { covexReview: { entry: '__leader_transfer', covenantId: COV_ID, args: [{ name: 'recipient', type: 'pubkey', value: XONLY }] } },
  });
  const review = reviewSignRequest(base);

  it('names every output in plain words from the transaction itself', () => {
    expect(review.outputs.map((o) => o.role)).toEqual(['continues', 'yours', 'other-key']);
    expect(review.outputs[0].covenantId).toBe(COV_ID);
    expect(review.outputs[1].plain).toBe('Arrives in this wallet.');
    expect(review.outputs[2].title).toBe('Pays another key');
  });
  it('marks which coins are this wallet, which are covenant coins, and which are signed', () => {
    expect(review.inputs.map((i) => [i.kind, i.signing])).toEqual([['covenant', true], ['yours', false]]);
    expect(review.signsCovenant).toBe(true);
    expect(review.covenantIds).toEqual([COV_ID]);
  });
  it('shows the net effect on this wallet instead of the total of all outputs', () => {
    expect(review.totals).toMatchObject({ fromWalletSompi: '120000000', toWalletSompi: '150000000', netSompi: '30000000', feeSompi: '1000000', covenantInSompi: '500000000' });
    expect(review.headline).toEqual({ tone: 'in', amountSompi: '30000000', caption: 'Comes to this wallet' });
  });
  it('reads the entry name as words and flags the wallet key among the arguments', () => {
    expect(review.site.entryLabel).toBe('Leader transfer');
    expect(review.site.args[0].note).toBe('This is your key.');
    expect(entryLabel('payOutWinnerSide')).toBe('Pay out winner side');
    expect(entryLabel('')).toBe('');
    expect(review.warnings).toEqual([]);
  });
  it('warns when the site names a different covenant than the transaction binds', () => {
    const r = reviewSignRequest({ ...base, options: { ...base.options, covexReview: { entry: 'x', covenantId: '11'.repeat(32) } } });
    expect(r.warnings.some((w) => w.includes('the transaction binds'))).toBe(true);
  });
  it('warns on unknown scripts, a high fee, and a signed coin that is neither yours nor a covenant coin', () => {
    const r = reviewSignRequest(request({
      inputs: [{ previousOutpoint: { transactionId: 'cd'.repeat(32), index: 0 }, sequence: '0', sigOpCount: 1, utxo: { amount: '900000000', scriptPublicKey: `000020${OTHER_XONLY}ac` } }],
      outputs: [{ value: '100000000', scriptPublicKey: '00006a' }],
    }));
    expect(r.outputs[0].role).toBe('unknown');
    expect(r.warnings.length).toBe(3);
    expect(r.headline.tone).toBe('none');
  });
  it('counts a P2SH output equal to the spent covenant script as continuing it', () => {
    const r = reviewSignRequest(request({ outputs: [{ value: '610000000', scriptPublicKey: `0000aa20${COV}87` }] }));
    expect(r.outputs[0].role).toBe('continues');
    expect(r.headline).toMatchObject({ tone: 'out', amountSompi: '120000000' });
  });
  it('treats another P2SH as a different covenant or script and works without a site description', () => {
    const r = reviewSignRequest(request({ outputs: [{ value: '610000000', scriptPublicKey: `0000aa20${'cc'.repeat(32)}87` }] }));
    expect(r.outputs[0].role).toBe('other-script');
    expect(r.site).toBe(null);
  });
  it('refuses a transaction the signer could not read either', () => {
    expect(() => reviewSignRequest({ txJsonString: '{}', options: {}, walletAddresses: [ME] })).toThrow();
  });
  it('surfaces v1 version, computeBudget, authorizingInput, and warns when a budgeted v1 covenant input has non-zero sigOpCount', () => {
    const clean = reviewSignRequest(request({
      inputs: [
        { previousOutpoint: { transactionId: 'cd'.repeat(32), index: 0 }, sequence: '0', sigOpCount: 0, computeBudget: 5000, utxo: { amount: '500000000', scriptPublicKey: `0000aa20${COV}87` } },
        { previousOutpoint: { transactionId: 'ef'.repeat(32), index: 1 }, sequence: '0', sigOpCount: 1, utxo: { amount: '120000000', scriptPublicKey: `000020${XONLY}ac` } },
      ],
      outputs: [
        { value: '400000000', scriptPublicKey: `0000aa20${COV}87`, covenant: { authorizingInput: 0, covenantId: COV_ID } },
        { value: '219000000', scriptPublicKey: `000020${XONLY}ac` },
      ],
    }));
    expect(clean.version).toBe(1);
    expect(clean.inputs[0].computeBudget).toBe(5000);
    expect(clean.inputs[0].sigOpCount).toBe(0);
    expect(clean.outputs[0].authorizingInput).toBe(0);
    expect(clean.warnings).toEqual([]);

    const badSigop = reviewSignRequest(request({
      inputs: [
        { previousOutpoint: { transactionId: 'cd'.repeat(32), index: 0 }, sequence: '0', sigOpCount: 1, computeBudget: 5000, utxo: { amount: '500000000', scriptPublicKey: `0000aa20${COV}87` } },
      ],
      outputs: [
        { value: '499000000', scriptPublicKey: `0000aa20${COV}87`, covenant: { authorizingInput: 0, covenantId: COV_ID } },
      ],
    }));
    expect(badSigop.warnings.some((w) => w.includes('non-zero sigOpCount'))).toBe(true);
  });
});
