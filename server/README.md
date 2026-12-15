# License service

A small Node service that mints a paid-license token and serves it to the wallet. It signs with the same code the wallet uses to check the token, `src/core/entitlement.js`. It does not sign a Kaspa transaction and it does not move KAS.

Both paths call `issueLicense(address, rail)` and bind a 30-day license to that address. Paying again extends the current license instead of resetting it.

- Card. `POST /api/pro/webhooks/stripe`. The service checks Stripe's signature. A paid event that carries the buyer's wallet address gets a license. No address means no license.
- Kaspa. `POST /api/pro/internal/grant`, with the shared secret in `x-covex-internal`. The Rust backend confirms the payment and the payer, then calls this route. This service only mints.

The wallet asks `GET /api/license?address=…` after payment and stores the token.

## Environment

| Var | Meaning |
|---|---|
| `COVEX_PRO_LICENSE_KEY` | 32-byte ed25519 private key, hex. Pin the matching public half in `src/core/entitlement.js`. Unset means issuing is off. Tests draw one with `@noble/curves`. A production key comes from the environment. |
| `COVEX_PRO_STORE` | JSON license store. Default `/var/lib/covex-pro/licenses.json`. |
| `COVEX_STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret. Empty means the card route is off. |
| `COVEX_PRO_INTERNAL_SECRET` | Shared secret the Rust backend sends as `x-covex-internal`. |
| `PORT` | Listen port. Default 8790, bound to 127.0.0.1. |

Secrets come from the environment. None are in git.

## Run

```bash
node server/index.js
```

Set the variables above before starting. A systemd unit on the host reads them from an env file mode `0600`.

The hosted wallet nginx sends `/api/` to `127.0.0.1:8790`. Address reads under `/api/address/` and `/api/addresses/` go to the public Kaspa API. Everything else is the built wallet.

## Tests

`npx vitest run server`

The issuer mints a token the wallet's own checker accepts. Issuing stays off without a key. Stripe signatures reject a wrong secret, a changed body, and a replay.
