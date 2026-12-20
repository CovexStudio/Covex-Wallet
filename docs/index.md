# Integrating Covex Wallet

[Wallet overview](../README.md)&emsp;[Signing and sending](signing.md)&emsp;[Resume a review](https://github.com/CovexStudio/Covex/blob/main/docs/wallet-resume.md)&emsp;[Build and test](../README.md#build-and-test)

<picture>
  <source media="(max-width: 720px)" srcset="../assets/guide/ecosystem-mobile.svg">
  <img src="../assets/guide/ecosystem.svg" alt="Covex publishes the interface. Covex Wallet signs after approval. Kaspa verifies the spend. Offline recovery provides a separate path for supported contracts." width="1200">
</picture>

## Choose the right interface

In a supported ticket purchase, the site and wallet provide separate reviews. Covex presents the ticket price, change, fee and total cost in the page. A separate **Request signature** action hands the reviewed inputs to the connected provider. The provider can still refuse. An injected provider can keep the initiating page open. The hosted wallet uses its own top-level origin for approval.

For integration tests, see the [ticket planner and consent fixture](https://github.com/CovexStudio/Covex/blob/main/frontend/src/lib/ticketApproval.test.js) and [browser interruption test](https://github.com/CovexStudio/Covex/blob/main/frontend/scripts/check-phase1-mobile.mjs). Both use synthetic inputs. Each additional ticket requires a new review. A cancelled request must never trigger a second transport.

| Environment | Interface | Source |
| --- | --- | --- |
| Page with the extension installed | `window.covex` | [Injected provider](../frontend/src/wallet/ext/providerShape.js) |
| Browser using the hosted wallet | Separate top-level wallet window and origin-bound messages | [Provider](../frontend/src/wallet/hosted/hostedProvider.js)&emsp;[Protocol](../frontend/src/wallet/hosted/protocol.js) |
| A creator interface running in the Covex host | The host's `Covex.wallet` API | [Creator SDK](https://github.com/CovexStudio/Covex/blob/main/frontend/public/site-sdk/v1.js) |

The extension provider and the Studio SDK have different names, return types and permission boundaries. Check the [extension message definitions](../frontend/src/wallet/ext/messages.js) before adding an integration. Vault creation, unlock and recovery controls belong to the wallet UI.

### Extension connections

Call `getAccounts()` for an existing connection. Request new access with `requestAccounts()` from a user action. A request can be declined or expire. Clear any unsigned preview when the current identity changes, and use `removeListener` when leaving the screen.

```js
function observeWallet(provider, invalidatePreview) {
  const events = ['accountsChanged', 'networkChanged']
  for (const event of events) provider.on(event, invalidatePreview)
  return () => {
    for (const event of events) provider.removeListener(event, invalidatePreview)
  }
}
```

The returned function releases both listeners. Invalidate the current request as well as the preview. Read the network and account again before requesting approval and before using a reply. Do not sign automatically after reconnecting.

### Hosted requests

The wallet and application run on separate origins. The [router](../frontend/src/wallet/hosted/hostedRouter.js) checks the requesting origin. The [approval UI](../wallet/web/connect.js) presents the site, account, network and transaction and rejects framed approvals. A URL handoff has different origin evidence from a browser-stamped message. Verify the origin shown on screen.

A hosted connection allows up to ten minutes for setup. The signature approval window is two minutes. A remembered public address can be visible after a reload while the wallet is locked. The wallet still checks permission for the active account. Follow the [return and recovery rules](signing.md#returning-to-the-app) for same-tab connection, signing in a separate tab and compatible payment links.

## Before assembling a transaction

1. Preserve the input order, outpoints, previous amounts, locks and the complete output list. Represent sompi as exact integers.
2. Select the intended input indexes and [check signature coverage](signing.md#which-outputs-are-covered) separately for each contract and fee coin. The [PSKT parser](../frontend/src/wallet/ext/signPskt.js) calculates input digests. A custom script can require additional arguments or signatures.
3. Display the recipient locks, amount, fee, change and any contractual restrictions. For a script the wallet cannot fully explain, verify the rule independently or decline.
4. Verify each returned signature for its intended public key and digest. Check the [lock encoding and response fields](signing.md#lock-encoding-and-compatibility). Reject any rewrite of the reviewed transaction. Inspect the [Covex verifier](https://github.com/CovexStudio/Covex/blob/main/frontend/src/lib/verifyPlanSignatures.js).
5. Track submission by transaction ID. An accepted relay response and on-chain confirmation are separate observations. See [pending inputs](../frontend/src/wallet/core/pendingChain.js) and the [hosted send journal](../frontend/src/wallet/hosted/sendJournal.js).

### If a payment response goes missing

```mermaid
flowchart TD
    P["Review interrupted"] --> Q{"Could submission have started?"}
    Q -->|No| S["Discard the request and verify the current account"]
    Q -->|Yes or uncertain| J["Keep inputs reserved and inspect the payment journal"]
    J --> T{"Receipt or transaction found?"}
    T -->|Yes| U["Track the original transaction and confirmation"]
    T -->|Unknown| V["Reconcile the outpoints and mempool before retrying"]
```

A connection or a page reload can restore a public address. Neither grants authority to sign again. An explicit rejection ends the request. See [returning to the app](signing.md#returning-to-the-app) for response handling and the distinction between signing and payment.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| No injected provider | Check installation and site permissions, or use the application's hosted option. |
| No accounts returned | Check the active vault and origin. Allow the user to request a connection explicitly. |
| Request changed or expired | Retire the pending request. Recheck the state and offer a fresh review from a user action. |
| Submission outcome unknown | [Recover the transaction ID](signing.md#if-an-answer-is-missing) and reconcile the original inputs. Do not submit a replacement while the first result is unknown. |
| Shell and application disagree | Compare [wallet](https://wallet.covex.studio/build-info.json) and [site](https://covex.studio/build-info.json) protocol versions. Preserve local vault data when diagnosing cached assets. |

## Glossary

**Origin** combines scheme, hostname and port. **Vault** is the encrypted local record for a wallet. **PSKT** refers to a partially signed Kaspa transaction. This provider expects its documented JSON shape. **Sighash** identifies what an input signature commits to. **P2SH** commits to a script hash. **Sompi** are integer currency units, with 100,000,000 per KAS.

[Contributing](../CONTRIBUTING.md)&emsp;[Shared signer](../frontend/src/wallet/)&emsp;[Hosted wallet](../wallet/web/)&emsp;[Extension](../wallet/extension/)&emsp;[Recovery files](https://github.com/CovexStudio/covex-recovery)
