<picture>
  <source media="(max-width: 720px)" srcset="assets/guide/hero-mobile.svg">
  <img src="assets/guide/hero.svg" alt="Covex Wallet. The key stays on the device. Review a transaction before you sign." width="1200">
</picture>

**[Open Covex Wallet](https://wallet.covex.studio)**&emsp;[Build on Covex](https://covex.studio/build)&emsp;[Integration guide](docs/index.md)&emsp;**[Covenant recovery](https://github.com/CovexStudio/covex-recovery)**

# Covex Wallet

A browser wallet for Kaspa mainnet. Create or restore an account, receive KAS, send a payment and review covenant transactions. The [hosted wallet](wallet/web/) and [extension](wallet/extension/) share the signing code. Each stores its own encrypted vault on the device.

<p align="center">
  <a href="assets/guide/setup.jpg"><img src="assets/guide/setup.jpg" width="31%" alt="Blank hosted wallet setup screen"></a>
  <a href="assets/guide/review.jpg"><img src="assets/guide/review.jpg" width="31%" alt="Isolated signing review showing origin, account, network and amounts"></a>
  <a href="assets/guide/consent.jpg"><img src="assets/guide/consent.jpg" width="31%" alt="Explicit acknowledgment of a script output before signing"></a>
</p>

*Setup and two views of a hosted approval. The localhost origin, public account and amounts belong to an isolated test. No funds moved. Select any screen to enlarge it.*

## Read your account on Covex

Open the account button on [Covex](https://covex.studio) to check the selected address before connecting it to a transaction. The compact balance truncates extra digits. For example, 8.799 KAS appears as **8.79 KAS**. On desktop, the button shows both ends of the address. On phones it shows the logo and balance. Open the menu to select the entire address. Use Close or Escape to return to the page. An estimate remains labeled. An unavailable balance gives no evidence that the account is empty.

**Refresh balance** requests a new reading. The hosted connection shows the address total. Pending payments and reserved inputs can reduce spendable funds. Check the wallet review before approving.

**Copy address** includes every character and the network prefix. Compare the full address and network in the signing review.

**Switch account** shows the steps before disconnecting. Choose the new account in the wallet, reconnect and check its address. Disconnecting from the site cannot reverse a submitted payment.

## Funding a covenant

Try the [editable Studio example](https://github.com/CovexStudio/Covex/blob/e3b43320535defb2625fdff662ff4d5352486d26/docs/showcase/README.md) before connecting. You can edit and export the design locally without wallet approval.

Use [Build](https://covex.studio/build) to write or import the covenant and test its spending paths. In **Review & Fund**, compare the script, amount and change with the wallet review. Funding commits KAS to the selected output. A later refund is possible only if its conditions are met.

For supported funding flows, Covex can open Studio when the node accepts the transaction and its ID matches. Confirmation can still be pending. If the screen closes, check the existing transaction and [My Covenants](https://covex.studio/studio/my-covenants) before considering another payment. Publishing the interface is a separate action.

## Spend an existing output

[Build → Spend](https://covex.studio/build?mode=spend) can read a [public spend record](https://github.com/CovexStudio/Covex/blob/main/docs/external-projects.md). Its saved outpoint, script and conditions are references. Compare them with an independent record of the current output before approving a transaction. Importing the file grants no wallet access.

For shared approvals, follow [Co-sign](https://github.com/CovexStudio/Covex/blob/main/docs/cosign.md). Keep signatures and private unlocking data separate from the public record. The [offline recovery ZIP](https://github.com/CovexStudio/covex-recovery/blob/main/docs/offline-kit.md) uses the original supported Logic or Co-sign file and a separate signer.

## Before you approve

| Request | What to check |
| --- | --- |
| Connect | Only share your selected public account with the site you intended to open. |
| Approve terms | Read the entire message. Compare the agreement version, participants and amount with your own copy. A later payment needs a separate review. |
| Sign a transaction | Check the account, network, recipient, lock, change, fee and total wallet cost. A custom output can restrict future access. |
| Return after interruption | [Resume the original review](https://github.com/CovexStudio/Covex/blob/main/docs/wallet-resume.md) if it is still open. If a payment may have been submitted, check its transaction ID and wallet history before trying again. |

1. Open [wallet.covex.studio](https://wallet.covex.studio) directly. Check the domain. Back up your recovery words offline before relying on the wallet. A passphrase unlocks the local vault. It cannot restore a lost vault by itself.
2. Compare the requesting origin with the site you opened. A page can describe a transaction incorrectly. Rely on the wallet's independent review and decline any output you cannot explain.
3. If an event uses a custom interface, [inspect its public files](https://github.com/CovexStudio/Covex/blob/main/docs/event-inspection.md) before signing. An interface change cannot by itself alter an existing lock.

**Keep your recovery words private.** A website asking to connect needs no phrase. If you hold a covenant, save its spending requirements and [verify the tools for your file](https://github.com/CovexStudio/covex-recovery#which-file-do-you-have). A spending kit cannot restore a wallet.

## What gets signed

<picture>
  <source media="(max-width: 720px)" srcset="assets/guide/flow-mobile.svg">
  <img src="assets/guide/flow.svg" alt="Authorize the connection, inspect the request, approve in the wallet and return the signed response to the caller." width="1200">
</picture>

A site sends a transaction and identifies the inputs it wants signed. The [PSKT signer](frontend/src/wallet/ext/signPskt.js) parses that transaction, calculates the signing digest for each requested input and returns partial signatures. A complete transaction can be submitted by whoever has it. Some applications submit immediately after approval.

**Check what the signature covers.** `ALL` commits to every output. `SINGLE` covers only the output at the same position as the input. Someone completing a partially signed transaction may be able to change the others. Covex Wallet refuses to sign a plain key coin when its signature would cover no output. This also applies to coins paying a contract's fee.

For a standard Schnorr input using `SIGHASH_ALL`, the assembled witness pushes 64 signature bytes and the type byte `01`. A script-hash input may also need ordered arguments, additional signatures and the redeem script. See the [signature coverage and compatibility reference](docs/signing.md) and [script support guide](https://github.com/CovexStudio/Covex/blob/main/docs/covenant-support.md).

The [hosted review](wallet/web/requestTrust.js) can ask you to acknowledge that an output may lock funds under rules the wallet cannot verify. Check the contract independently before ticking the box. If the wallet cannot build a readable review, signing stays disabled. After a lock or account change, start a fresh review.

## What a page is allowed to send

The extension exposes `window.covex`. In your application's module, use a read-only check before offering a connection. An empty account list can mean the wallet is locked or the site lacks permission.

```js
async function walletStatus(provider) {
  if (!provider?.isCovex) return 'Covex Wallet unavailable'
  let timer
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout')), 8000)
    })
    const network = await Promise.race([provider.getNetwork(), timeout])
    if (network !== 'mainnet') return 'Check the selected network'
    const accounts = await Promise.race([provider.getAccounts(), timeout])
    return accounts.length ? 'Connected' : 'Unlock or connect'
  } catch {
    return 'Wallet did not respond'
  } finally {
    clearTimeout(timer)
  }
}
```

Call `walletStatus(window.covex)` from your application. This eight-second budget limits a read-only status check. Only call `requestAccounts()` after the user selects Connect. See the [provider and hosted protocol guide](docs/index.md) for permissions, events and error handling.

| User intent | Provider method | Effect |
| --- | --- | --- |
| Connect or revoke | `requestAccounts`, `disconnect` | Changes this origin's access |
| Inspect | `getAccounts`, `getNetwork`, `getBalance` | Reads authorized state |
| Authorize a message | `signMessage` | Signs the displayed message under the requested format |
| Add transaction signatures | `signPskt` | Returns a signed response to the caller |
| Send KAS | `sendKaspa` | Requests a payment that can reach mainnet |
| Send KAS with a public note | `sendKaspaWithNote` | Requires the hosted wallet and a compatible relay |

The hosted wallet uses a top-level window or tab and rejects framed approvals. [Handle a return or lost reply](docs/signing.md#returning-to-the-app) according to the original request type. [Hosted messages](frontend/src/wallet/hosted/protocol.js) and [extension messages](frontend/src/wallet/ext/messages.js) have distinct formats.

## The vault

The [keyring](frontend/src/wallet/core/keyring.js) derives an encryption key from the passphrase with Argon2id and protects vault contents with AES-GCM. The signing device must be trusted while the wallet is open. Keep a separate offline backup before clearing site data, changing profiles or removing the extension.

## Build and test

Wallet source lives here. [Covex](https://github.com/CovexStudio/Covex) supplies the build tools, dependency lockfile and browser harness. The two repositories share wallet code and can advance at different times. Use Node.js 22 and sibling checkouts at the exact revisions listed together in the release record. Stop if either revision is unavailable or the source comparison fails.

### Reproduce a source comparison

This source pair includes the payment recovery fix for overlapping reviews. The comparison covers 102 runtime files, including shared helpers. Use it to verify that the source files match. It does not establish which version is live or authorize a payment.

Run this in a fresh directory. It checks out both revisions without changing an existing workspace or installing packages.

```sh
(
  set -eu
  mkdir covex-wallet-check
  cd covex-wallet-check
  site=0768a620d8c53694210718cb730f1da0542e1a60
  wallet=795c35b019ce256bc5ca83dde284f1c14774e8c7
  git init -q Covex
  git init -q Covex-Wallet
  git -C Covex fetch --depth=1 --no-tags https://github.com/CovexStudio/Covex.git "$site"
  git -C Covex-Wallet fetch --depth=1 --no-tags https://github.com/CovexStudio/Covex-Wallet.git "$wallet"
  git -C Covex checkout --detach "$site"
  git -C Covex-Wallet checkout --detach "$wallet"
  cd Covex/frontend
  node scripts/check-wallet-parity.mjs --candidate
)
```

### Test a candidate

For a new review, use a fresh pair at the proposed revisions. From `Covex/frontend`, compare the tracked files and install the pinned dependencies.

```sh
node scripts/check-wallet-parity.mjs --candidate && npm ci
```

Once setup succeeds, run the tests and preview builds with synthetic data, external network access blocked and no personal wallet attached.

```sh
npm test -- --maxWorkers=1 src/wallet/
npm run build:webwallet -- --preview
npm run build:extension
```

The local hosted preview is in `Covex/wallet/web/dist/`. The extension is in `Covex/wallet/extension/dist/`. A preview can still request real wallet operations. Use the isolated checks below to test approvals. If parity fails, compare the two revisions before interpreting a build as the matching wallet release.

### Compare the built wallets

From the same `Covex/frontend` directory, build each checkout from its own tracked wallet sources and shared helpers in temporary directories. This leaves both checkouts’ `dist` folders untouched.

```sh
node scripts/check-wallet-parity.mjs --candidate --build
```

The check compares the hosted app, Chrome extension and Firefox Android extension byte for byte. It prints each JavaScript file’s SHA-256 and one digest per output directory. Each directory digest covers a sorted list of `sha256  relative/path` lines with LF endings. It does not cover ZIP headers or store signatures.

The comparison uses `SOURCE_DATE_EPOCH=0` unless you supply a different Unix timestamp in seconds. It builds the hosted wallet with `--preview` from temporary copies without Git metadata. A matching digest verifies those builds only. For a release, use `frontend/scripts/generate-release.mjs` from the selected Covex revision. Its identity check requires both clean checkouts and the full revisions in `COVEX_COMMIT_SHA` and `COVEX_WALLET_COMMIT_SHA`.

## Source changes

| Area | Integration impact |
| --- | --- |
| [Payment receipts](frontend/src/wallet/core/broadcast.js) | The returned ID must match the signed transaction. A lost or contradictory response requires reconciliation before another send. |
| [Extension approvals](frontend/src/wallet/ext/workerRouter.js) | Check for interruption after a background restart. An earlier review cannot authorize a different request. |
| [Hosted return](frontend/src/wallet/hosted/hostedProvider.js) | Recheck the request and active account after returning to the app. A successful connection alone gives no authority to spend. |
| [Build comparison](#compare-the-built-wallets) | Align build metadata before comparing hosted, Chrome and Firefox Android files. A matching build does not establish a store release or physical device compatibility. |

## Release verification

Build and verify the site and hosted wallet together from one approved pair of clean revisions. Compare the [hosted wallet metadata](https://wallet.covex.studio/build-info.json) and the [site metadata](https://covex.studio/build-info.json) against that release record. Both must show `release: true`, `dirty: false` and identical values for `commit`, `wallet_commit` and `protocol_version`.

| Field | What to compare |
| --- | --- |
| `commit` | Full revision of the Covex site repository |
| `wallet_commit` | Full revision of Covex-Wallet |
| `protocol_version` | The site and wallet must agree |
| `shell_hash` | Match the hosted wallet's asset versions in the loaded `app.js`, `style.css` and active `sw.js` URLs |

If any value differs, stop before approving a request. A cached tab can still be running an earlier build.

With the preview built and Playwright browsers installed, run the isolated approval check from the same `Covex/frontend` checkout.

```sh
node scripts/check-wallet-review.mjs chromium firefox webkit
```

The harness substitutes a test keyring and exercises review, cancellation, account changes and explicit approval without issuing signatures. If a real submission loses its reply, check wallet history and the transaction ID before taking another action. A browser-local reservation cannot coordinate other devices.

[Integration notes and troubleshooting](docs/index.md)&emsp;[Contributing](CONTRIBUTING.md)&emsp;[MIT license](LICENSE)
