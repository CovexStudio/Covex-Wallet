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

Follow the [shared tooling guide](https://github.com/CovexStudio/Covex-Wallet#build-and-test). From `Covex/frontend`, with Playwright engines installed, run

```sh
npm run build:webwallet
node scripts/check-wallet-review.mjs chromium firefox webkit
```

The [builder](build.mjs) writes `Covex/wallet/web/dist/`. It generates versioned asset URLs, a service worker cache name and `build-info.json`. Build metadata identifies the wallet source commit, hosted protocol version and shell hash. The [app](app.js) uses the [shared wallet core](../../frontend/src/wallet/core/).

## Release compatibility

The hosted wallet and Covex have separate release versions. Verify the hosted wallet first, then rebuild the site against that wallet revision. Compare the [wallet](https://wallet.covex.studio/build-info.json) and [site](https://covex.studio/build-info.json) protocol versions. Check each commit against the corresponding release record. A local source comparison alone cannot establish what a browser loaded.

[Provider integration](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/index.md)&emsp;[Returning to the app](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/signing.md#returning-to-the-app)
