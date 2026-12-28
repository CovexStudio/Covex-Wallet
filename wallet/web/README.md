# Hosted Covex Wallet

Open [wallet.covex.studio](https://wallet.covex.studio) directly to manage a local wallet or review an application request in a separate tab or window. A connection shares a public account. Each payment, message or transaction signature needs its own review.

## How approval works

1. The application opens a top-level wallet window and requests a connection. Confirm the exact origin and selected account.
2. The [wallet UI](connect.js) presents each request. Inspect the network, inputs, outputs, fees and change. For an unfamiliar script, review its spending conditions independently before acknowledging it.
3. The [router](../../frontend/src/wallet/hosted/hostedRouter.js) rechecks the request and active account. Framed approvals are refused.
4. The response depends on the method. With `signPskt`, the caller receives partial signatures and handles assembly. With `sendKaspa`, the wallet can submit a payment. If a response is lost, [check the original operation](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/signing.md#if-an-answer-is-missing) before requesting another.

The hosted vault uses browser storage on the wallet origin. Back up the recovery words offline. Clearing browser data can remove the encrypted vault and local payment records. The extension has its own storage.

## Explorer links

The hosted wallet and extension use the same local checks for mainnet links to [Kaspa.stream](https://kaspa.stream). Following a link shares the selected public address or transaction ID with the explorer. The wallet constructs the link locally from the identifier, including when a payment outcome is uncertain. Check the original transaction ID and output index before acting. A missing entry or an unknown status does not establish that a payment failed.

## Build and check

Use the [paired source guide](../../README.md#build-and-test) to select compatible site and wallet revisions. Install the pinned dependencies and Playwright engines. From `Covex/frontend`, run these checks in an isolated environment with no personal wallet or external network access.

```sh
node scripts/check-wallet-parity.mjs --candidate
npm run build:webwallet -- --preview
node scripts/check-wallet-review.mjs chromium firefox webkit
```

The [builder](build.mjs) bundles the [app](app.js) and [shared wallet core](../../frontend/src/wallet/core/) in `Covex/wallet/web/dist/`. It generates versioned asset URLs, a service worker cache name and `build-info.json`. The review harness substitutes a test keyring. A preview opened outside the harness can still request real wallet operations.

## Release compatibility

The site and hosted wallet share one release identity. Build both from the same clean checkouts, pinned by full `COVEX_COMMIT_SHA` and `COVEX_WALLET_COMMIT_SHA` values. Verify and promote the two artifacts together.

Compare the [wallet](https://wallet.covex.studio/build-info.json) and [site](https://covex.studio/build-info.json) metadata with the approved release record. Both must show `release: true`, `dirty: false` and identical `commit`, `wallet_commit` and `protocol_version` values. Check the hosted wallet's `shell_hash` against the loaded `app.js`, `style.css` and active `sw.js` versions. If any value differs, stop before approving a request. Reload both applications and verify the pair again.

[Provider integration](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/index.md)&emsp;[Returning to the app](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/signing.md#returning-to-the-app)
