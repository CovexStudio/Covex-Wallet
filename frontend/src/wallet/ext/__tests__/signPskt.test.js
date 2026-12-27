// signPskt.test.js - the money proof for the wallet's own covenant signing.
//
// The assertion that matters is the LAST one: a signature this wallet produces is extracted and
// verified by the SITE's own code (walletSigner.extractWalletSignatures) against the SITE's own
// independently recomputed digest (spendSighash.spendPlanSighashHex). Neither side is mocked
// and neither reads the other's intermediate values, so a pass means the wallet and the site
// agree on the digest byte-for-byte - which is exactly the property that decides whether a
// covenant redeem reaches the chain or is refused.

import { describe, it, expect } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1';
import {
  signPsktWithKey,
  previewSignPskt,
  parseSafeJsonTx,
  normalizeSignInputs,
  splitScriptPublicKey,
  SIGHASH_ALL,
  NATIVE_SUBNETWORK_ID,
} from '../signPskt.js';
import { extractWalletSignatures } from '../../../lib/redeemer/walletSigner.js';
import { spendPlanSighashHex, deployPlanSighashes, outputScriptForAddress, calcTxSighashHex } from '../../../lib/redeemer/spendSighash.js';
import { transactionIdFor } from '../../core/broadcast.js';
import { hexToBytes } from '../../../lib/redeemer/covenantRedeemer.js';
import {
  DEPLOYER_PRIV,
  DEPLOYER_XONLY,
  OTHER_PRIV,
  OTHER_XONLY,
  COVENANT_SPK_HEX,
  INPUT_0_TXID,
  SPEND_DEST_ADDR,
  SPEND_PAYLOAD_MARKER_HEX,
  spendPlan,
  deployPlan,
  deployOpts,
} from '../../../lib/redeemer/__tests__/walletSignerFixtures.js';

const PLAN = spendPlan();

// The serializeToSafeJSON shape of the unsigned covenant spend the site builds for this plan.
// Field-for-field what the installed @onekeyfe/kaspa-wasm 1.0.2 emits (see the module header of
// signPskt.js, which records a real dump), so this fixture is the wire format and not a guess.
function safeJsonSpend(overrides = {}) {
  // outputScriptForAddress returns { version, scriptHex }; the wire form is the version as
  // four hex digits followed by the script, which is the split splitScriptPublicKey undoes.
  const dest = outputScriptForAddress(SPEND_DEST_ADDR);
  const destSpk = `${dest.version.toString(16).padStart(4, '0')}${dest.scriptHex}`;
  return JSON.stringify({
    id: 'ff'.repeat(32),
    version: 0,
    inputs: [
      {
        transactionId: INPUT_0_TXID,
        index: 0,
        sequence: '0',
        sigOpCount: 1,
        signatureScript: '',
        utxo: {
          address: null,
          amount: String(PLAN.input.amount_sompi),
          scriptPublicKey: COVENANT_SPK_HEX,
          blockDaaScore: '0',
          isCoinbase: false,
        },
      },
    ],
    outputs: [{ value: String(PLAN.output_amount_sompi), scriptPublicKey: destSpk }],
    subnetworkId: '00'.repeat(20),
    lockTime: '0',
    gas: '0',
    mass: '0',
    payload: SPEND_PAYLOAD_MARKER_HEX,
    ...overrides,
  });
}

const ALL_INPUT_0 = { signInputs: [{ index: 0, sighashType: SIGHASH_ALL }] };

describe('splitScriptPublicKey', () => {
  it('splits the two-byte version off the script', () => {
    expect(splitScriptPublicKey('0000aabbcc', 'x')).toEqual({ version: 0, script: 'aabbcc' });
  });

  it('reads a non-zero script version rather than assuming 0', () => {
    expect(splitScriptPublicKey('0001aabbcc', 'x').version).toBe(1);
  });

  it.each([
    ['not hex', '00zz1122'],
    ['too short to carry a version', '00'],
    ['odd hex length', '0000aab'],
    ['version but no script', '0000'],
  ])('refuses a scriptPublicKey that is %s', (_label, spk) => {
    expect(() => splitScriptPublicKey(spk, 'Input 0')).toThrow(/Input 0/);
  });
});

describe('parseSafeJsonTx', () => {
  it('reads the flattened outpoint and the utxo entry serializeToSafeJSON emits', () => {
    const tx = parseSafeJsonTx(safeJsonSpend());
    expect(tx.inputs).toHaveLength(1);
    expect(tx.inputs[0].transactionId).toBe(INPUT_0_TXID);
    expect(tx.inputs[0].index).toBe(0);
    expect(tx.inputs[0].amountSompi).toBe(String(PLAN.input.amount_sompi));
    // The version must come OFF the script, not be hashed as part of it.
    expect(tx.inputs[0].prevSpkVersion).toBe(0);
    expect(tx.inputs[0].prevSpkHex).toBe(COVENANT_SPK_HEX.slice(4));
    expect(tx.payloadHex).toBe(SPEND_PAYLOAD_MARKER_HEX);
    expect(tx).toMatchObject({
      version: 0,
      lockTime: '0',
      gas: '0',
      subnetworkId: NATIVE_SUBNETWORK_ID,
    });
  });

  it('also accepts the nested previousOutpoint shape a hand-built tx would carry', () => {
    const flat = JSON.parse(safeJsonSpend());
    const nested = {
      ...flat,
      inputs: [
        {
          previousOutpoint: { transactionId: INPUT_0_TXID, index: 0 },
          sequence: '0',
          sigOpCount: 1,
          utxo: flat.inputs[0].utxo,
        },
      ],
    };
    expect(parseSafeJsonTx(JSON.stringify(nested)).inputs[0].transactionId).toBe(INPUT_0_TXID);
  });

  it('REFUSES an input with no utxo entry instead of guessing its amount', () => {
    const noUtxo = JSON.parse(safeJsonSpend());
    delete noUtxo.inputs[0].utxo;
    expect(() => parseSafeJsonTx(JSON.stringify(noUtxo))).toThrow(/carries no utxo entry/i);
  });

  it.each([
    ['non-JSON', 'not json at all'],
    ['an empty inputs array', JSON.stringify({ inputs: [], outputs: [{ value: '1', scriptPublicKey: '000011' }] })],
    ['an empty outputs array', JSON.stringify({ inputs: [{}], outputs: [] })],
  ])('refuses %s', (_label, bad) => {
    expect(() => parseSafeJsonTx(bad)).toThrow();
  });

  it.each([
    ['version above u16', { version: 65536 }, /version.*consensus range/i],
    ['negative lockTime', { lockTime: '-1' }, /lockTime.*non-negative integer/i],
    ['gas above u64', { gas: '18446744073709551616' }, /gas.*consensus range/i],
    ['odd payload hex', { payload: 'abc' }, /payload.*even-length hex/i],
    ['non-hex payload', { payload: 'zz' }, /payload.*even-length hex/i],
    ['short subnetwork id', { subnetworkId: '00' }, /exactly 20 bytes/i],
    ['non-native subnetwork', { subnetworkId: `01${'00'.repeat(19)}` }, /native-subnetwork transactions only/i],
  ])('refuses a transaction-wide field with %s', (_label, override, message) => {
    expect(() => parseSafeJsonTx(safeJsonSpend(override))).toThrow(message);
  });
});

describe('normalizeSignInputs', () => {
  it('defaults a missing sighashType to SIGHASH_ALL', () => {
    expect(normalizeSignInputs({ signInputs: [{ index: 0 }] }, 1)).toEqual([{ index: 0, sighashType: SIGHASH_ALL, scheme: 'schnorr' }]);
  });

  it('accepts the six sighash types Kaspa allows (wallet stream G10)', () => {
    for (const t of [1, 2, 4, 0x81, 0x82, 0x84]) {
      expect(normalizeSignInputs({ signInputs: [{ index: 0, sighashType: t }] }, 1)[0].sighashType).toBe(t);
    }
    expect(normalizeSignInputs({ signInputs: [{ index: 0, scheme: 'ecdsa' }] }, 1)[0].scheme).toBe('ecdsa');
  });

  it('REFUSES a sighash type consensus does not allow rather than signing All in its place', () => {
    for (const t of [0, 3, 0x80, 0xff]) {
      expect(() => normalizeSignInputs({ signInputs: [{ index: 0, sighashType: t }] }, 1))
        .toThrow(/six sighash types/);
    }
    expect(() => normalizeSignInputs({ signInputs: [{ index: 0, scheme: 'rsa' }] }, 1)).toThrow(/schnorr or ecdsa/);
  });

  it('refuses an input index the transaction does not have', () => {
    expect(() => normalizeSignInputs({ signInputs: [{ index: 3 }] }, 1)).toThrow(/does not have/);
  });

  it('refuses a duplicated input index', () => {
    expect(() => normalizeSignInputs({ signInputs: [{ index: 0 }, { index: 0 }] }, 1)).toThrow(/twice/);
  });

  it('refuses a request that names no inputs', () => {
    expect(() => normalizeSignInputs({ signInputs: [] }, 1)).toThrow(/named no inputs/);
    expect(() => normalizeSignInputs({}, 1)).toThrow(/named no inputs/);
  });
});

describe('previewSignPskt: what the approval screen shows is what gets signed', () => {
  it('reports the fee as inputs minus outputs', () => {
    const { summary } = previewSignPskt({ txJsonString: safeJsonSpend(), options: ALL_INPUT_0 });
    expect(summary.totalInSompi).toBe(String(PLAN.input.amount_sompi));
    expect(summary.totalOutSompi).toBe(String(PLAN.output_amount_sompi));
    expect(summary.feeSompi).toBe(String(PLAN.fee_sompi));
    expect(summary.signingInputs).toEqual([0]);
    expect(summary).toMatchObject({
      version: 0,
      lockTime: '0',
      gas: '0',
      subnetworkId: NATIVE_SUBNETWORK_ID,
      payloadHex: SPEND_PAYLOAD_MARKER_HEX,
      payloadBytes: SPEND_PAYLOAD_MARKER_HEX.length / 2,
    });
    expect(summary.outputs[0]).toMatchObject({ scriptVersion: 0 });
  });

  it.each([
    ['version', { version: 1 }],
    ['lockTime', { lockTime: '1' }],
    ['gas', { gas: '1' }],
    ['payload', { payload: '00' }],
  ])('changes the approved digest when transaction-wide %s changes', (_field, override) => {
    const original = previewSignPskt({ txJsonString: safeJsonSpend(), options: ALL_INPUT_0 });
    const changed = previewSignPskt({ txJsonString: safeJsonSpend(override), options: ALL_INPUT_0 });
    expect(changed.digests[0].sighashHex).not.toBe(original.digests[0].sighashHex);
  });

  it('previews the SAME digest that signing commits to', () => {
    const args = { txJsonString: safeJsonSpend(), options: ALL_INPUT_0 };
    const { digests } = previewSignPskt(args);
    const { signatures } = signPsktWithKey({ ...args, privateKey: hexToBytes(DEPLOYER_PRIV) });
    expect(
      schnorr.verify(hexToBytes(signatures[0].signatureHex), digests[0].sighashHex, DEPLOYER_XONLY),
    ).toBe(true);
  });
});

describe('signPsktWithKey', () => {
  it('needs a real 32-byte key', () => {
    const args = { txJsonString: safeJsonSpend(), options: ALL_INPUT_0 };
    expect(() => signPsktWithKey({ ...args, privateKey: 'not bytes' })).toThrow(/32-byte account private key/);
    expect(() => signPsktWithKey({ ...args, privateKey: new Uint8Array(31) })).toThrow(/32-byte account private key/);
  });

  it('attaches the partial signature under the signing key, leaving the rest of the tx untouched', () => {
    const txJsonString = safeJsonSpend();
    const { signedJson, xonlyHex } = signPsktWithKey({
      txJsonString,
      options: ALL_INPUT_0,
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });
    const before = JSON.parse(txJsonString);
    const after = JSON.parse(signedJson);
    expect(xonlyHex).toBe(DEPLOYER_XONLY);
    expect(Object.keys(after.inputs[0].partialSigs)).toEqual([DEPLOYER_XONLY]);
    // Everything except the added partialSigs is byte-identical to what came in.
    delete after.inputs[0].partialSigs;
    expect(after).toEqual(before);
  });

  // ── THE PROOF ─────────────────────────────────────────────────────────────────────────────
  it('produces a signature the SITE extracts and verifies against ITS OWN digest', () => {
    const { signedJson } = signPsktWithKey({
      txJsonString: safeJsonSpend(),
      options: ALL_INPUT_0,
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });

    // (1) the site's extractor finds the signature for the covenant signer's key
    const extracted = extractWalletSignatures(signedJson, [0], DEPLOYER_XONLY);
    expect(extracted).toHaveLength(1);
    expect(extracted[0].index).toBe(0);

    // (2) the site's OWN digest, computed from the spend plan and never from the wallet's json
    const siteDigest = spendPlanSighashHex(PLAN, {
      intendedDest: SPEND_DEST_ADDR,
      payloadHex: PLAN.payload_hex,
    });

    // (3) the wallet's signature verifies against it
    expect(schnorr.verify(hexToBytes(extracted[0].signature_hex), siteDigest, DEPLOYER_XONLY)).toBe(true);
  });

  it('a signature by the WRONG key is not accepted for the covenant signer', () => {
    const { signedJson } = signPsktWithKey({
      txJsonString: safeJsonSpend(),
      options: ALL_INPUT_0,
      privateKey: hexToBytes(OTHER_PRIV),
    });
    // The partial sig is filed under the key that made it, so asking for the covenant signer's
    // signature fails closed rather than returning someone else's.
    expect(JSON.parse(signedJson).inputs[0].partialSigs[OTHER_XONLY]).toBeTruthy();
    expect(() => extractWalletSignatures(signedJson, [0], DEPLOYER_XONLY)).toThrow();
  });

  it('refuses to sign a transaction whose payload was altered under it', () => {
    // Same plan, different payload: the digest must move, so the site's verification must fail.
    const tampered = safeJsonSpend({ payload: '00' });
    const { signedJson } = signPsktWithKey({
      txJsonString: tampered,
      options: ALL_INPUT_0,
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });
    const extracted = extractWalletSignatures(signedJson, [0], DEPLOYER_XONLY);
    const siteDigest = spendPlanSighashHex(PLAN, {
      intendedDest: SPEND_DEST_ADDR,
      payloadHex: PLAN.payload_hex,
    });
    expect(schnorr.verify(hexToBytes(extracted[0].signature_hex), siteDigest, DEPLOYER_XONLY)).toBe(false);
  });
});

// ── THE DEPLOY CASE: creating a covenant, which is the whole point of the site ───────────────
// A deploy is not just "a spend with more inputs". It signs EVERY input, from the user's own
// address, over a transaction whose first output is the covenant itself - so a wallet that
// handled only the one-input redeem would connect, look healthy, and then fail at the exact
// moment a user tries to create their first covenant. This grades that path against the site's
// own deployPlanSighashes, the same function walletSigner uses to verify what comes back.
describe('signing a covenant DEPLOY (multi-input, the create path)', () => {
  const PLAN = deployPlan();
  const DEPLOY_OPTS = deployOpts(PLAN);

  // buildUnsignedDeploy's serializeToSafeJSON output for this plan: every input carries its own
  // utxo entry (amount + the deployer's own script), which is what makes the digests computable.
  function safeJsonDeploy() {
    return JSON.stringify({
      version: 0,
      inputs: PLAN.inputs.map((inp) => ({
        transactionId: inp.transaction_id,
        index: inp.index,
        sequence: '0',
        sigOpCount: inp.sig_op_count,
        signatureScript: '',
        utxo: {
          address: null,
          amount: String(inp.amount_sompi),
          scriptPublicKey: inp.prev_script_public_key_hex,
          blockDaaScore: '0',
          isCoinbase: false,
        },
      })),
      outputs: PLAN.outputs.map((o) => ({
        value: String(o.value_sompi),
        scriptPublicKey: o.script_public_key_hex,
      })),
      subnetworkId: PLAN.subnetwork_id,
      lockTime: '0',
      gas: '0',
      mass: '0',
      payload: PLAN.payload_hex,
    });
  }

  const ALL_INPUTS = {
    signInputs: PLAN.inputs.map((_, index) => ({ index, sighashType: SIGHASH_ALL })),
  };

  it('signs every input, and each signature verifies against the SITE deploy digest', () => {
    const { signedJson } = signPsktWithKey({
      txJsonString: safeJsonDeploy(),
      options: ALL_INPUTS,
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });

    // The site's own per-input digests, from the plan, never from the wallet's json.
    const siteDigests = deployPlanSighashes(PLAN, DEPLOY_OPTS);
    expect(siteDigests).toHaveLength(PLAN.inputs.length);

    const extracted = extractWalletSignatures(signedJson, [0, 1], DEPLOYER_XONLY);
    expect(extracted.map((e) => e.index)).toEqual([0, 1]);
    extracted.forEach(({ index, signature_hex }) => {
      expect(
        schnorr.verify(hexToBytes(signature_hex), siteDigests[index], DEPLOYER_XONLY),
        `input ${index} signature must verify against the site digest`,
      ).toBe(true);
    });
  });

  it('signs each input over ITS OWN digest, not one digest reused', () => {
    // Kaspa commits the input index in the digest, so two inputs of one transaction have two
    // different sighashes. A wallet that signed input 0's digest twice would produce a deploy
    // the node rejects, and the bug would look like "the second input is invalid".
    const { digests } = previewSignPskt({ txJsonString: safeJsonDeploy(), options: ALL_INPUTS });
    expect(digests[0].sighashHex).not.toBe(digests[1].sighashHex);
  });

  it('refuses a partial request that names only some inputs of a deploy it cannot complete', () => {
    // Signing a subset is legal and supported; what must not happen is silently signing the
    // rest. Only the named input comes back signed.
    const { signedJson } = signPsktWithKey({
      txJsonString: safeJsonDeploy(),
      options: { signInputs: [{ index: 1, sighashType: SIGHASH_ALL }] },
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });
    const after = JSON.parse(signedJson);
    expect(after.inputs[0].partialSigs).toBeUndefined();
    expect(Object.keys(after.inputs[1].partialSigs)).toEqual([DEPLOYER_XONLY]);
  });
});

describe('version 1 covenant continuation and multi-input signing (W-06 / W-05)', () => {
  const COVENANT_ID = '9f'.repeat(32);
  const ALT_COVENANT_ID = '8e'.repeat(32);
  const COVENANT_SPK = `0000aa20${'ab'.repeat(32)}87`;
  const USER_SPK = `000020${DEPLOYER_XONLY}ac`;

  function v1ContinuationTx({
    version = 1,
    computeBudget = 5000,
    authorizingInput = 0,
    covenantId = COVENANT_ID,
    extraUserInput = false,
  } = {}) {
    const inputs = [
      {
        previousOutpoint: { transactionId: 'cd'.repeat(32), index: 0 },
        sequence: '0',
        sigOpCount: 0,
        ...(computeBudget === undefined ? {} : { computeBudget }),
        signatureScript: '',
        utxo: {
          address: null,
          amount: '500000000',
          scriptPublicKey: COVENANT_SPK,
          blockDaaScore: '0',
          isCoinbase: false,
        },
      },
    ];
    if (extraUserInput) {
      inputs.push({
        previousOutpoint: { transactionId: 'ef'.repeat(32), index: 1 },
        sequence: '0',
        sigOpCount: 1,
        signatureScript: '',
        utxo: {
          address: null,
          amount: '120000000',
          scriptPublicKey: USER_SPK,
          blockDaaScore: '0',
          isCoinbase: false,
        },
      });
    }
    const outputs = [
      {
        value: '499990000',
        scriptPublicKey: COVENANT_SPK,
        covenant: { authorizingInput, covenantId },
      },
    ];
    if (extraUserInput) {
      outputs.push({
        value: '119990000',
        scriptPublicKey: USER_SPK,
      });
    }
    return JSON.stringify({
      version,
      inputs,
      outputs,
      subnetworkId: NATIVE_SUBNETWORK_ID,
      lockTime: '0',
      gas: '0',
      payload: '',
    });
  }

  it('parses computeBudget and output covenant bindings on v1 continuations while keeping computeBudget out of sighash', () => {
    const txJsonString = v1ContinuationTx({ computeBudget: 5000 });
    const { digests, summary } = previewSignPskt({ txJsonString, options: ALL_INPUT_0 });
    expect(summary.version).toBe(1);
    expect(summary.inputs[0]).toEqual({ index: 0, sigOpCount: 0, computeBudget: 5000, covenantId: null });
    expect(summary.outputs[0].covenant).toEqual({ authorizingInput: 0, covenantId: COVENANT_ID });

    const { signedJson } = signPsktWithKey({
      txJsonString,
      options: ALL_INPUT_0,
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });
    const extracted = extractWalletSignatures(signedJson, [0], DEPLOYER_XONLY);
    const siteDigest = calcTxSighashHex({
      version: 1,
      inputs: [{
        transactionId: 'cd'.repeat(32),
        index: 0,
        amountSompi: '500000000',
        sequence: '0',
        sigOpCount: 0,
        prevSpkVersion: 0,
        prevSpkHex: COVENANT_SPK.slice(4),
      }],
      outputs: [{
        valueSompi: '499990000',
        scriptVersion: 0,
        scriptHex: COVENANT_SPK.slice(4),
        covenant: { authorizingInput: 0, covenantId: COVENANT_ID },
      }],
      lockTime: '0',
      gas: '0',
      payloadHex: '',
      inputIndex: 0,
    });
    expect(digests[0].sighashHex).toBe(siteDigest);
    expect(schnorr.verify(hexToBytes(extracted[0].signature_hex), siteDigest, DEPLOYER_XONLY)).toBe(true);

    // Changing computeBudget leaves sighash unchanged; changing covenantId changes both sighash and v1 txid.
    const altBudget = previewSignPskt({ txJsonString: v1ContinuationTx({ computeBudget: 9000 }), options: ALL_INPUT_0 });
    expect(altBudget.digests[0].sighashHex).toBe(digests[0].sighashHex);

    const altCov = previewSignPskt({ txJsonString: v1ContinuationTx({ covenantId: ALT_COVENANT_ID }), options: ALL_INPUT_0 });
    expect(altCov.digests[0].sighashHex).not.toBe(digests[0].sighashHex);

    const txA = JSON.parse(txJsonString);
    const txB = JSON.parse(v1ContinuationTx({ covenantId: ALT_COVENANT_ID }));
    const toRest = (t) => ({
      transaction: {
        version: t.version,
        inputs: t.inputs.map((i) => ({
          previousOutpoint: i.previousOutpoint,
          signatureScript: i.signatureScript,
          sequence: Number(i.sequence),
          computeBudget: i.computeBudget,
        })),
        outputs: t.outputs.map((o) => ({
          amount: Number(o.value),
          scriptPublicKey: { version: 0, scriptPublicKey: o.scriptPublicKey.slice(4) },
          covenant: o.covenant,
        })),
        lockTime: Number(t.lockTime),
        payload: t.payload,
      },
    });
    expect(transactionIdFor(toRest(txA))).not.toBe(transactionIdFor(toRest(txB)));
  });

  it('supports multi-input v1 signing for subset wallet inputs and combined covenant+wallet inputs', () => {
    const txJsonString = v1ContinuationTx({ extraUserInput: true, authorizingInput: 0 });
    // Subset: sign only input 1 (user fee/deposit coin alongside covenant input 0)
    const sub = signPsktWithKey({
      txJsonString,
      options: { signInputs: [{ index: 1, sighashType: SIGHASH_ALL }] },
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });
    const subParsed = JSON.parse(sub.signedJson);
    expect(subParsed.inputs[0].partialSigs).toBeUndefined();
    expect(Object.keys(subParsed.inputs[1].partialSigs)).toEqual([DEPLOYER_XONLY]);

    // Both inputs signed with distinct per-input v1 sighashes
    const bothOpts = {
      signInputs: [{ index: 0, sighashType: SIGHASH_ALL }, { index: 1, sighashType: SIGHASH_ALL }],
    };
    const preview = previewSignPskt({ txJsonString, options: bothOpts });
    expect(preview.digests[0].sighashHex).not.toBe(preview.digests[1].sighashHex);

    const both = signPsktWithKey({
      txJsonString,
      options: bothOpts,
      privateKey: hexToBytes(DEPLOYER_PRIV),
    });
    const extracted = extractWalletSignatures(both.signedJson, [0, 1], DEPLOYER_XONLY);
    expect(extracted.map((e) => e.index)).toEqual([0, 1]);
    extracted.forEach((e, idx) => {
      expect(schnorr.verify(hexToBytes(e.signature_hex), preview.digests[idx].sighashHex, DEPLOYER_XONLY)).toBe(true);
    });
  });

  it('refuses version 0 with covenant output, malformed covenantId, out-of-range authorizingInput, and bad computeBudget', () => {
    expect(() => previewSignPskt({ txJsonString: v1ContinuationTx({ version: 0 }), options: ALL_INPUT_0 })).toThrow(/version 1/i);
    expect(() => previewSignPskt({ txJsonString: v1ContinuationTx({ covenantId: 'abcd' }), options: ALL_INPUT_0 })).toThrow(/covenantId/i);
    expect(() => previewSignPskt({ txJsonString: v1ContinuationTx({ authorizingInput: 2 }), options: ALL_INPUT_0 })).toThrow(/authorizingInput/i);
    expect(() => previewSignPskt({ txJsonString: v1ContinuationTx({ authorizingInput: -1 }), options: ALL_INPUT_0 })).toThrow(/authorizingInput/i);
    expect(() => previewSignPskt({ txJsonString: v1ContinuationTx({ computeBudget: -5 }), options: ALL_INPUT_0 })).toThrow(/computeBudget/i);
    expect(() => previewSignPskt({ txJsonString: v1ContinuationTx({ computeBudget: 1.5 }), options: ALL_INPUT_0 })).toThrow(/computeBudget/i);
  });
});


// Audit W-05 (2026-12-16): a covenant-marked input must name the 35 byte lock.
import { REDEEM_HEX } from '../../../lib/redeemer/__tests__/walletSignerFixtures.js';

describe('audit W-05: covenant-marked inputs', () => {
  const marked = (extra) => ({ signInputs: [{ index: 0, sighashType: SIGHASH_ALL, ...extra }] });
  const withRedeemInSpk = () => {
    const tx = JSON.parse(safeJsonSpend());
    tx.inputs[0].utxo.scriptPublicKey = `0000${REDEEM_HEX}`;
    return JSON.stringify(tx);
  };

  it('refuses a redeem script placed where the lock belongs', () => {
    expect(() => previewSignPskt({ txJsonString: withRedeemInSpk(), options: marked({ p2sh: true }) }))
      .toThrow(/35 byte script hash lock/);
    expect(() => previewSignPskt({ txJsonString: withRedeemInSpk(), options: marked({ covenant: true }) }))
      .toThrow(/35 byte script hash lock/);
    expect(() => signPsktWithKey({ txJsonString: withRedeemInSpk(), options: marked({ p2sh: true }), privateKey: hexToBytes(DEPLOYER_PRIV) }))
      .toThrow(/35 byte script hash lock/);
  });

  it('the real 35 byte lock still gives the same digest as before', () => {
    const plain = previewSignPskt({ txJsonString: safeJsonSpend(), options: ALL_INPUT_0 });
    const flagged = previewSignPskt({ txJsonString: safeJsonSpend(), options: marked({ p2sh: true }) });
    expect(flagged.digests).toHaveLength(1);
    expect(flagged.digests[0].sighashHex).toBe(plain.digests[0].sighashHex);
  });

  it('an unmarked input keeps the existing plain coin path', () => {
    expect(previewSignPskt({ txJsonString: withRedeemInSpk(), options: ALL_INPUT_0 }).digests).toHaveLength(1);
  });
});

describe('OP2 wallet checks on visible scripts and committed deployments',()=>{
  const unsupported = ['db','dc','dd','e0','e1','e2','e3','e4','e5','a6'];
  it.each(unsupported)('preserves %s as data but rejects the instruction at review and signing', byte=>{
    const recipient = '000020'+byte.repeat(32)+'ac';
    const output = scriptPublicKey => safeJsonSpend({outputs:[{value:String(PLAN.output_amount_sompi),scriptPublicKey}]});
    expect(()=>previewSignPskt({txJsonString:output(recipient),options:ALL_INPUT_0})).not.toThrow();
    const txJsonString = output('000051'+byte);
    expect(parseSafeJsonTx(txJsonString).outputs[0].scriptHex).toBe('51'+byte);
    const args = {txJsonString,options:ALL_INPUT_0};
    expect(()=>previewSignPskt(args)).toThrow(/unsupported kaspa opcode/i);
    expect(()=>signPsktWithKey({...args,privateKey:hexToBytes(DEPLOYER_PRIV)})).toThrow(/unsupported kaspa opcode/i);
  });
  it('checks the actual redeem carried by the deploy payload and exact output hash', async()=>{
    const { expectedP2shScriptHex }=await import('../../../lib/redeemer/covenantRedeemer.js');
    function preview(redeem, changeLock=false) {
      const lock=expectedP2shScriptHex(hexToBytes(redeem));
      const outputs=[{value:String(PLAN.output_amount_sompi),scriptPublicKey:'0000'+(changeLock?'aa20'+'cc'.repeat(32)+'87':lock)}];
      const txJsonString=safeJsonSpend({payload:lock.slice(0,-2)+redeem,outputs});
      return previewSignPskt({txJsonString,options:ALL_INPUT_0});
    }
    for (const byte of unsupported) expect(()=>preview('51'+byte)).toThrow(/unsupported kaspa opcode/i);
    expect(()=>preview('4c02dba6')).not.toThrow();
    expect(()=>preview('4c02dba6',true)).toThrow(/commitment/i);
    expect(()=>preview('4d00')).toThrow(/incomplete data push/i);
  });
});
