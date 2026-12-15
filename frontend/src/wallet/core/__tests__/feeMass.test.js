// feeMass.test.js - the JS fee arithmetic, pinned to the node's own numbers.
//
// Three implementations of this formula now exist: the vendored consensus calculator, the
// backend's shape restatement, and this JS copy for the wallet. The backend pins its copy to
// the vendored one on a constructed transaction; THIS file pins the JS copy to the same two
// ground-truth numbers, so all three agree or a test goes red.

import { describe, it, expect } from 'vitest';
import {
  computeMassForShape,
  massAndSizeForShape,
  minStandardFeeSompi,
  minStandardFeeForShape,
  sendFeeSompi,
  covenantClaimFeeSompi,
  P2PK_SIGSCRIPT_BYTES,
  MIN_FEE_SOMPI,
} from '../feeMass.js';

describe('the ground truth: the transaction the node rejected on 2026-08-18', () => {
  it('prices to compute mass 2115, the node own number, EXACTLY', () => {
    // One P2PK input (66-byte schnorr sigscript, 1 sig-op), the P2SH lock output (35-byte
    // script) and P2PK change (34), and the 68-byte deploy payload. The node said 2115.
    const mass = computeMassForShape(
      [{ sigScriptLen: P2PK_SIGSCRIPT_BYTES, sigOps: 1 }],
      [35, 34],
      68,
    );
    expect(mass).toBe(2115n);
  });

  it('and its minimum fee covers the 211500 the node demanded', () => {
    const mass = computeMassForShape(
      [{ sigScriptLen: P2PK_SIGSCRIPT_BYTES, sigOps: 1 }],
      [35, 34],
      68,
    );
    expect(minStandardFeeSompi(mass) >= 211500n).toBe(true);
  });
});

describe('the ground truth: the TIER PAYMENT the node rejected on 2026-08-18', () => {
  // Reported live: paying for a tier on covex.studio died at the node twice with
  // "transaction has 10000 fees which is under the required amount of 203600 for compute
  // mass 2036". That is a plain 1-input send with a payment output and a change output - the
  // exact shape sendFeeSompi prices - and the wallet's SITE-DRIVEN send path was still paying
  // the flat 10000 long after its own send screen had stopped. Both numbers below are the
  // node's, not ours.
  it('prices a one-input send to compute mass 2036, the node own number, EXACTLY', () => {
    const mass = computeMassForShape(
      [{ sigScriptLen: P2PK_SIGSCRIPT_BYTES, sigOps: 1 }],
      [34, 34],
      0,
    );
    expect(mass).toBe(2036n);
  });

  it('and sendFeeSompi(1) covers the 203600 the node demanded', () => {
    expect(sendFeeSompi(1) >= 203600n).toBe(true);
  });

  it('the flat 10000 that was actually sent would NOT have covered it', () => {
    // The regression test in one line: if anyone reintroduces a flat fee here, this is the
    // arithmetic that says why the node will refuse it.
    expect(MIN_FEE_SOMPI < 203600n).toBe(true);
  });
});

describe('minStandardFeeSompi', () => {
  it('keeps the historic floor for tiny masses', () => {
    expect(minStandardFeeSompi(1n)).toBe(MIN_FEE_SOMPI);
  });

  it('carries the 25% margin above the exact rate', () => {
    expect(minStandardFeeSompi(2000n)).toBe(250000n); // 2000*100 = 200000, +25%
  });
});

describe('Toccata normalized transient mass on a large Lucky redeem', () => {
  it('prices a 9717-byte covenant input at or above the node demand of 2040800', () => {
    const inputs = [
      { sigScriptLen: 9717, sigOps: 1 },
      { sigScriptLen: P2PK_SIGSCRIPT_BYTES, sigOps: 1 },
      { sigScriptLen: P2PK_SIGSCRIPT_BYTES, sigOps: 1 },
    ];
    const { mass, size } = massAndSizeForShape(inputs, [35, 34], 0);
    expect(size).toBe(10204n);
    expect(minStandardFeeSompi(mass)).toBeLessThan(2040800n);
    expect(minStandardFeeForShape(inputs, [35, 34], 0)).toBeGreaterThanOrEqual(2040800n);
  });
});

describe('the wallet transaction fees', () => {
  it('a plain send is priced by its mass, not the old flat 10000', () => {
    const fee = sendFeeSompi(1);
    // 1 input send: mass ≈ 2037 -> the flat 10000 was ~25x under the node's demand.
    expect(fee > 200000n).toBe(true);
    expect(fee < 1000000n).toBe(true); // and sane: well under 0.01 KAS
  });

  it('more inputs cost more', () => {
    expect(sendFeeSompi(3) > sendFeeSompi(1)).toBe(true);
  });

  it('prices exact-spend and dust-folded sends as one-output transactions', () => {
    expect(sendFeeSompi(1, 1)).toBeLessThan(sendFeeSompi(1, 2));
    expect(() => sendFeeSompi(1, 0)).toThrow(/one or two outputs/i);
    expect(() => sendFeeSompi(1, 3)).toThrow(/one or two outputs/i);
  });

  it('a covenant claim prices in its redeem and satisfier', () => {
    const single = covenantClaimFeeSompi(34, 1);
    expect(single > 200000n).toBe(true);
    // A bigger redeem costs more; more sig-ops cost much more (1000 grams each).
    expect(covenantClaimFeeSompi(340, 1) > single).toBe(true);
    expect(covenantClaimFeeSompi(34, 3) > covenantClaimFeeSompi(34, 1)).toBe(true);
    expect(covenantClaimFeeSompi(34, 1, 27, 3) > single).toBe(true);
  });
});
