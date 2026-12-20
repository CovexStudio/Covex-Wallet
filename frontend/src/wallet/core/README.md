# Covex Wallet core

The hosted wallet and extension share JavaScript modules for Kaspa mainnet. Each host manages its own storage, session and approval interface. A site must verify the transaction and returned signatures before assembly.

## Code and evidence

| Area | Implementation | Checks |
| --- | --- | --- |
| Account derivation | [Derivation](derivation.js) | [Address vectors](__tests__/derivation.vectors.test.js) and [SDK comparison](__tests__/derivation.wasm.test.js) |
| Local vault | [Keyring](keyring.js) | [Unlock and tamper cases](__tests__/keyring.test.js) |
| Send preparation | [Transaction](sendTx.js) and [fee estimate](feeMass.js) | [Digest comparison](__tests__/sendTx.wasm.test.js) and [mass fixtures](__tests__/feeMass.test.js) |
| Covenant inputs | [Spend construction](covenantSpend.js) and [PSKT signer](../ext/signPskt.js) | [Spend fixtures](__tests__/covenantSpend.test.js) and [fee input coverage](../ext/__tests__/feeOutputCoverage.test.js) |
| Submission | [Relay](broadcast.js) and [pending inputs](pendingChain.js) | [Endpoint handling](__tests__/broadcast.endpoints.test.js) and [reservation lifecycle](__tests__/pendingChain.test.js) |

Use the [shared tooling](https://github.com/CovexStudio/Covex-Wallet#build-and-test) and run these tests from `Covex/frontend` with synthetic fixtures.

```sh
npm test -- --maxWorkers=4 src/wallet/core/ src/wallet/ext/
```

## Boundaries

- The [review decoder](txReview.js) recognizes supported locks. A readable review cannot establish the behavior of arbitrary code. Verify any custom redeem script and witness independently.
- The [estimator](feeMass.js) uses transaction shape and local policy assumptions. Node acceptance, storage constraints and confirmation require separate checks.
- [Broadcast](broadcast.js) checks the returned transaction ID. An ambiguous response can follow a successful submission. Reconcile the original transaction and inputs before another attempt.
- Local pending records are temporary and can be unavailable. A missing record cannot prove a coin is free to spend. Check the live outpoint and any parent before using it again.

[Signature coverage](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/signing.md) · [Covenant capabilities](https://github.com/CovexStudio/Covex/blob/main/docs/covenant-support.md)
