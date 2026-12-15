// Wallet stream G2/G10: Covex Wallet's review says in plain words what each spend does (the
// rule, from where, to where, how much), what a non-ALL signature type leaves open, and how
// many co-signatures are in. The Purpose line from the Covex page stays.
import { describe, it, expect } from 'vitest';
import { reviewSignRequest } from '../../../../../wallet/web/requestReview.js';
import { encodeKaspaAddress, ADDRESS_VERSION } from '../../../lib/multiparty/kaspaAddress.js';

const XONLY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const OTHER = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const COV = 'ab'.repeat(32);
const bytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
const ME = encodeKaspaAddress(bytes(XONLY), { version: ADDRESS_VERSION.PUBKEY });

function req(signInputs, covexReview, outputs) {
  const tx = {
    version: 1, lockTime: '0', gas: '0', payload: '', subnetworkId: '00'.repeat(20),
    inputs: [{ previousOutpoint: { transactionId: 'cd'.repeat(32), index: 0 }, sequence: '0', sigOpCount: 0, computeBudget: 40, utxo: { amount: '1000000000', scriptPublicKey: `0000aa20${COV}87` } }],
    outputs: outputs || [{ value: '600000000', scriptPublicKey: `000020${OTHER}ac` }, { value: '399000000', scriptPublicKey: `000020${XONLY}ac` }],
  };
  return reviewSignRequest({ txJsonString: JSON.stringify(tx), options: { signInputs, covexReview }, walletAddresses: [ME], walletXonly: XONLY });
}

describe('wallet review in plain words (wallet stream)', () => {
  const r = req([{ index: 0, sighashType: 1 }], {
    entry: 'release', game: 'Escrow',
    args: [{ name: 'Purpose', type: 'text', value: 'Release the escrow to the seller' }],
    cosign: { needed: 2, signed: 1, waiting: ['c6047f94…9ee5'] },
    story: ['This spend runs the release rule of Escrow.'],
  });

  it('says the rule, where the coins come from, where they go and the fee', () => {
    const text = r.plainLines.join('\n');
    expect(text).toMatch(/^Runs the covenant rule "Release" of kaspa:/m);
    expect(text).toMatch(/Takes 10 KAS from the covenant at kaspa:/);
    expect(text).toMatch(/Pays 6 KAS to kaspa:.*which is not this wallet\./);
    expect(text).toMatch(/Pays 3\.99 KAS to this wallet\./);
    expect(text).toMatch(/Pays 0\.01 KAS as the network fee\./);
    expect(text).toMatch(/Needs 2 signatures in all\. 1 is in so far/);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it('keeps the Purpose line and the site story, labelled as the site description', () => {
    expect(r.site.args).toEqual([{ name: 'Purpose', type: 'text', value: 'Release the escrow to the seller' }]);
    expect(r.story).toEqual(['This spend runs the release rule of Escrow.']);
    expect(r.cosign).toEqual({ needed: 2, signed: 1, waiting: ['c6047f94…9ee5'] });
    expect(r.sealsAll).toBe(true);
    expect(r.signatureKinds).toEqual([]);
  });

  it('explains a signature type that leaves outputs open, and warns', () => {
    const n = req([{ index: 0, sighashType: 0x82 }], {});
    expect(n.sealsAll).toBe(false);
    expect(n.signatureKinds[0].title).toBe('Signs only your coin');
    expect(n.warnings.join(' ')).toMatch(/whoever completes the transaction decides where/);
    const single = req([{ index: 0, sighashType: 0x84 }], {});
    expect(single.signatureKinds[0].text).toMatch(/other people can still add their own coins.*only output 1/);
  });

  it('names an ECDSA signature and refuses a type Kaspa does not allow', () => {
    const e = req([{ index: 0, sighashType: 1, scheme: 'ecdsa' }], {});
    expect(e.signatureKinds[0].scheme).toBe('ecdsa');
    const bad = req([{ index: 0, sighashType: 3 }], {});
    expect(bad.warnings.join(' ')).toMatch(/signature type Kaspa does not allow/);
  });

  it('ignores a co-sign count that does not add up', () => {
    expect(req([{ index: 0, sighashType: 1 }], { cosign: { needed: 2, signed: 5 } }).cosign).toBeNull();
  });
});
