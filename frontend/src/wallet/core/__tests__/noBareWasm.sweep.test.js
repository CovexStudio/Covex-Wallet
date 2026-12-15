// noBareWasm.sweep.test.js - the kasSigner bootstrap rule, grown to cover wallet/
// (COVEX-WALLET-PLAN.md section 4: "bare kaspa-wasm imports stay banned and the sweep
// test grows to cover wallet/").
//
// PRODUCTION wallet code must never import @onekeyfe/kaspa-wasm: every export of that
// package is dead until the binary is instantiated, and the 2026-08-12 outage
// (__wbindgen_add_to_stack_pointer) came from exactly this class of import. Wallet core
// is pure JS with zero wasm need; the wasm appears ONLY in __tests__ parity files, which
// initSync the real module themselves (the sanctioned pattern, per kasSigner.js).
//
// The scan reads every production source under src/wallet/ (tests excluded) and fails on
// any import of the wasm package, static or dynamic. Guard against rule 6 failure shape
// (a): the file set is asserted non-empty, so a moved directory cannot pass by scanning
// nothing.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const WALLET_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function productionSources(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      out.push(...productionSources(p));
    } else if (/\.(js|jsx|ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

describe('wallet/ production code never touches kaspa-wasm', () => {
  it('scans a non-empty file set (a scan of nothing proves nothing)', () => {
    expect(productionSources(WALLET_ROOT).length).toBeGreaterThan(3);
  });

  it('no static or dynamic import of the wasm package anywhere under src/wallet/', () => {
    for (const file of productionSources(WALLET_ROOT)) {
      const src = readFileSync(file, 'utf8');
      expect(src.includes('@onekeyfe/kaspa-wasm'), `${path.relative(WALLET_ROOT, file)} imports the wasm package`).toBe(false);
    }
  });
});
