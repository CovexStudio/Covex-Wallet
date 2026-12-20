# License service

A small Node service that mints a paid-license token and serves it to the wallet. It signs with the same code the wallet uses to check the token, `src/core/entitlement.js`. It does not sign a Kaspa transaction and it does not move KAS.

Both paths call `issueLicense(address, rail)` and bind a 30-day license to that address. Paying again extends the current license instead of resetting it.

- Card. `POST /api/pro/webhooks/stripe`. The service checks Stripe's signature. A paid event that carries the buyer's wallet address gets a license. No address means no license.
- Kaspa. `POST /api/pro/internal/grant`, with the shared secret in `x-covex-internal`. The Rust backend confirms the payment and the payer, then calls this route. This service only mints.

The wallet asks `GET /api/license?address=…` after payment and stores the token.

## Configuration

The [HTTP handler](index.js) reads configuration from its environment. Keep the licensing key, webhook secret and internal service credentials out of source, logs and public reports. The licensing key is independent of every Kaspa wallet key.

| Variable | Purpose |
| --- | --- |
| `COVEX_PRO_LICENSE_KEY` | Ed25519 license signing key. Without it, issuance is disabled. See the [verifier](../src/core/entitlement.js) for the corresponding public key. |
| `COVEX_PRO_STORE` | Location of the private license store |
| `COVEX_STRIPE_WEBHOOK_SECRET` | Verifies webhook requests. An absent secret disables the card path. |
| `COVEX_PRO_INTERNAL_SECRET` | Authenticates internal grants |
| `PORT` | Local listener port |

Keep test checkout disabled outside isolated tests. The test handler can issue a license without evidence of payment.

## Isolated tests

Use [the shared Node.js 22 tooling](../README.md#build-and-test) with sibling checkouts. From the Covex-Wallet root on Linux, copy the modules into a private temporary directory and use the pinned dependencies from Covex.

```sh
scratch="$(mktemp -d)"
cp -R server src "$scratch/"
ln -s "$PWD/../Covex/frontend/node_modules" "$scratch/node_modules"
(cd "$scratch" && node_modules/.bin/vitest run server)
```

[The tests](__tests__/licensing.test.js) create disposable identities and a local listener. They cover issuance, missing configuration, altered webhook data and replay. No production service or transaction is required.
