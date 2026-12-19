<picture>
  <source media="(max-width: 720px)" srcset="assets/guide/hero-mobile.svg">
  <img src="assets/guide/hero.svg" alt="Covex Wallet. The key stays on the device. Review a transaction before you sign." width="1200">
</picture>

**[Open Covex Wallet](https://wallet.covex.studio)** · [Build on Covex](https://covex.studio/sandbox) · [Integration guide](docs/index.md) · **[Covenant recovery](https://github.com/CovexStudio/covex-recovery)**

# Covex Wallet

A browser wallet for Kaspa mainnet. Create or restore an account, receive KAS, send a payment and review covenant transactions. The [hosted wallet](wallet/web/) and [extension](wallet/extension/) share the signing code. Each stores its own encrypted vault on the device.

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

<p align="center">
  <a href="assets/guide/setup.jpg"><img src="assets/guide/setup.jpg" width="31%" alt="Blank hosted wallet setup screen"></a>
  <a href="assets/guide/review.jpg"><img src="assets/guide/review.jpg" width="31%" alt="Isolated signing review showing origin, account, network and amounts"></a>
  <a href="assets/guide/consent.jpg"><img src="assets/guide/consent.jpg" width="31%" alt="Explicit acknowledgment of a script output before signing"></a>
</p>

*Setup and two views of a hosted approval. The localhost origin, public account and amounts belong to an isolated test. No funds moved. Select any screen to enlarge it.*

**Keep your recovery words private.** A website asking to connect needs no phrase. If you hold a covenant, save its separate recovery kit and [verify both recovery files](https://github.com/CovexStudio/covex-recovery#save-and-verify). The kit describes a contract and cannot restore a wallet.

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
| Send KAS | `sendKaspa`, `sendKaspaWithNote` | Requests a payment that can reach mainnet |

The hosted wallet uses a top-level window or tab and rejects framed approvals. [Handle a return or lost reply](docs/signing.md#returning-to-the-app) according to the original request type. [Hosted messages](frontend/src/wallet/hosted/protocol.js) and [extension messages](frontend/src/wallet/ext/messages.js) have distinct formats.

## The vault

The [keyring](frontend/src/wallet/core/keyring.js) derives an encryption key from the passphrase with Argon2id and protects vault contents with AES-GCM. The signing device must be trusted while the wallet is open. Keep a separate offline backup before clearing site data, changing profiles or removing the extension.

## Build and test

This repository publishes the wallet source tree. Its build tooling, pinned dependencies and browser harness live in [Covex](https://github.com/CovexStudio/Covex). Use sibling checkouts on `main`, Node.js 22 and npm. The parity check compares tracked wallet runtime files before building from the Covex checkout.

```sh
git clone https://github.com/CovexStudio/Covex-Wallet.git
git clone https://github.com/CovexStudio/Covex.git
cd Covex/frontend
npm ci
node scripts/check-wallet-parity.mjs
npm test -- --maxWorkers=4 src/wallet/
npm run build:webwallet
npm run build:extension
```

The outputs are `Covex/wallet/web/dist/` and `Covex/wallet/extension/dist/`. If parity fails, compare the two revisions before interpreting a build as the matching wallet release.

## Release verification

Read the [hosted build metadata](https://wallet.covex.studio/build-info.json). Compare its commit with the wallet source revision, its protocol version with the site's [build metadata](https://covex.studio/build-info.json), and its shell hash with the asset URLs loaded by your browser.

With Playwright browsers installed, run the [isolated approval check](https://github.com/CovexStudio/Covex/blob/main/frontend/scripts/check-wallet-review.mjs) from `Covex/frontend`.

```sh
node scripts/check-wallet-review.mjs chromium firefox webkit
```

The harness substitutes a test keyring and exercises review, cancellation, account changes and explicit approval without issuing signatures. If a real submission loses its reply, check wallet history and the transaction ID before taking another action. A browser-local reservation cannot coordinate other devices.

[Integration notes and troubleshooting](docs/index.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
