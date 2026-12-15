# Covex Wallet PRO — licensing service

A tiny Node HTTP service (no framework, no new deps) that **mints PRO licenses** and serves them to
the wallet. It reuses the wallet's own `src/core/entitlement.js` to sign, so a license it mints is a
license the wallet verifies — one implementation, no drift. It **never signs or moves KAS**; it only
signs ed25519 *licenses*, so it is a granter like the existing tier loop, not a spender.

## The two payment rails, one issuer

Both rails converge on `issueLicense(address, rail)` → 30-day license bound to that address:

- **Card (Stripe)** — `POST /api/pro/webhooks/stripe`. The service verifies Stripe's signature and,
  on a paid event carrying the buyer's wallet address, issues a license. This is the whole card
  integration: no custom billing code.
- **On-chain KAS** — `POST /api/pro/internal/grant` (shared-secret). The **Rust backend** confirms a
  treasury payment and resolves the payer with `payer_resolver` (the one approved money-path read —
  see the payer-attribution incident), then calls this endpoint. Payer attribution stays in the
  proven Rust path; only minting lives here.

The wallet polls `GET /api/license?address=…` after paying and stores the token → PRO unlocks.

## Environment

| Var | Meaning |
|---|---|
| `COVEX_PRO_LICENSE_KEY` | ed25519 **private** key (hex). Generate with `node scripts/gen-licensing-key.mjs`; pin the **public** half in `src/core/entitlement.js`. Without this, issuing is disabled (fail-closed). |
| `COVEX_PRO_STORE` | path to the JSON license store (default `/var/lib/covex-pro/licenses.json`). |
| `COVEX_STRIPE_WEBHOOK_SECRET` | Stripe's webhook signing secret (`whsec_…`). Empty ⇒ card rail disabled. |
| `COVEX_PRO_INTERNAL_SECRET` | shared secret the Rust backend sends as `x-covex-internal` to grant on-chain. |
| `PORT` | listen port (default 8790, bound to 127.0.0.1). |

## Run

```bash
COVEX_PRO_LICENSE_KEY=<hex> COVEX_STRIPE_WEBHOOK_SECRET=whsec_… \
COVEX_PRO_INTERNAL_SECRET=<secret> node server/index.js
```

systemd (box), reading secrets from an env file `root:root 0600`:

```ini
[Unit]
Description=Covex Wallet PRO licensing
After=network.target
[Service]
EnvironmentFile=/etc/covex/pro.env
ExecStart=/usr/bin/node /opt/covex-wallet/server/index.js
Restart=on-failure
User=covex-pro
[Install]
WantedBy=multi-user.target
```

nginx (serve the static wallet + proxy the API under one host `wallet.covex.studio`):

```nginx
location /api/ { proxy_pass http://127.0.0.1:8790; }
location /     { root /opt/covex-wallet/web/dist; try_files $uri /index.html; }
```

## Stripe setup (when you're ready to take cards)

1. Create a **$50/month** recurring Product/Price in the Stripe dashboard.
2. Create a **Checkout** (Payment Link or Checkout Session). **Collect the buyer's wallet address**
   and put it in `metadata.covex_address` (or `client_reference_id`) — the license is bound to it,
   so no address means no license, by design.
3. Add a webhook endpoint `https://wallet.covex.studio/api/pro/webhooks/stripe` subscribed to
   `checkout.session.completed`, `invoice.paid`. Put its signing secret in `COVEX_STRIPE_WEBHOOK_SECRET`.

That's the entire integration — the issuer is provider-agnostic, so a different provider is just a
different verified webhook calling the same `issueLicense`.

## On-chain wiring (Rust side, queued)

In the backend's treasury watcher (the tier `payment_verifier.rs` pattern): when a payment ≥ the PRO
price reaches finality and `payer_resolver` returns the sender `A`, `POST` to
`http://127.0.0.1:8790/api/pro/internal/grant` with header `x-covex-internal: $COVEX_PRO_INTERNAL_SECRET`
and body `{"address":"A","reference":"<txid>"}`. Set `proTreasury` + `priceKasSompi` in the wallet so
the on-chain rail shows the address and price.

## Tests

`npx vitest run server` — 14 tests: the issuer mints a license the wallet's own verifier accepts,
fail-closed without a key, time stacks on repeat payment, Stripe signatures reject wrong-secret /
tampered-body / replay, and the full HTTP loop (signed webhook → stored → wallet fetch → verify).
