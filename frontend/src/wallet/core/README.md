# wallet/core - Covex Wallet phase 1

The wallet core library: mnemonic + official Kaspa derivation (`m/44'/111111'/0'`),
argon2id + AES-GCM encrypted keyring, plain-send transaction build/sign, broadcast.
Pure JS, zero wasm imports in production code.

## Two deliberate deviations from the plan's architecture sketch, with reasons

The plan (`COVEX-WALLET-PLAN.md` section 4) sketches `covex/wallet/core/` as a TS library.
This lands at `frontend/src/wallet/core/` in JS instead. Written reasons, per the plan's own
"change only with a reason written down" rule:

1. **No second implementation of money-path code.** The sighash calculator
   (`lib/redeemer/spendSighash.js`, pinned byte-for-byte to the vendored Rust golden and the
   real wasm signer) and the address codec (`lib/multiparty/kaspaAddress.js`, pinned to
   wasm-generated vectors) already exist and are proven. A separate `covex/wallet/` package
   could not import them without cross-package path surgery, and copying them is exactly the
   drift-on-the-money-path this repo bans. Sitting beside them keeps ONE implementation of
   each under the oracles that already grade them.
2. **One gate, already armed.** Everything under `frontend/src` is inside the existing vitest
   suite, the import-integrity sweep, the eager-graph rules, and the full local gate - zero
   new gate wiring that could silently stop running (AGENTS.md rule 6's failure shape).
   JS over TS for the same reason: the repo has no type-check gate, so TS here would add a
   build step to the money path that nothing grades.

The extension (phase 2) gets its own build entry that imports this module; if the tree moves
to `covex/wallet/` then, it moves with its oracles, not before them.

## Oracles (each watched failing before being trusted)

| What | Oracle |
|---|---|
| Derivation | `__tests__/derivation.wasm.test.js`: byte-identical keys + addresses vs the REAL wasm SDK's own `Mnemonic`/`XPrv`/`PrivateKeyGenerator` (an independent implementation, compiled from the official Rust). Plus `derivation.vectors.test.js`: the same addresses as committed literals, so a regression in EITHER stack goes red. |
| Address encode | Roundtrip through the proven decoder (checksum verified for real) + wasm `Address` parity + the repo's three committed mainnet addresses decode->encode to themselves. |
| Keyring | Roundtrip; wrong passphrase refused; ciphertext AND header tamper refused (AAD covers every stored field); serialized vault contains no secret material. |
| Send tx (digest) | `__tests__/sendTx.wasm.test.js`: the REAL wasm signer (official consensus build) signs the fixture transaction and the recovered digest is byte-identical to `sendTx.js`'s sighash for every input. The digest proof lives on the wasm side BECAUSE of the vendored payload divergence (below). |
| Send tx (structure) | `backend/src/wallet_send_fixture.rs`: `kaspa-txscript`'s `TxScriptEngine` executes every input of the committed fixture - accept with engine-native signatures, reject a flipped byte, reject swapped signatures - plus canonical `[0x41, sig64, 0x01]` framing checks. |

**The vendored payload divergence, discovered landing this phase:** the vendored consensus copy
(`backend/vendor/kaspa-consensus-core/src/hashing/sighash.rs`, `payload_hash`) deliberately
departs from the official rule for a native tx with an EMPTY payload (official -> ZERO_HASH;
vendored -> hash of `write_var_bytes(&[])`), guarded by a debug_assert that declares the case
unreachable because every covenant tx carries a marker. A plain wallet send is the first Covex
tx shape with an empty payload, so the vendored calc cannot grade its digest - the wasm parity
test carries that proof instead, and `vendored_payload_divergence_is_real_and_detected` in the
Rust suite pins the divergence so it cannot rot into silent confusion.

## What this module refuses to do

- Touch a testnet network id (mainnet-only, fail closed).
- Import `@onekeyfe/kaspa-wasm` in production code (the kasSigner bootstrap rule; pinned by
  `__tests__/noBareWasm.sweep.test.js`, which scans this directory).
- Add any output beyond recipient + change to a plain send. Plain sends carry no fee output,
  ever (plan section 3).
- Log, serialize, or embed a key, seed, or mnemonic in an error message.

## Honest gaps, named

- `broadcast.js` has never spoken to a live node from this code path; its request shape is
  unit-pinned only. The live proof is the phase 3 owner-run box TUI round.
- Fee estimation does not exist: the caller supplies `feeSompi`. Mass-based estimation is
  wallet-UI work (phase 2), not core arithmetic.
- BIP39 passphrase (25th word) is deliberately out of v1.
