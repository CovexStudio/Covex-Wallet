# Signing and sending

[Integration guide](index.md)&emsp;[Signature coverage](#which-outputs-are-covered)&emsp;[Interrupted requests](#if-an-answer-is-missing)

**Who submits the transaction?** With `signPskt`, the app receives partial signatures and handles assembly and submission. With `sendKaspa` or `sendKaspaWithNote`, the wallet can submit the payment. If the reply is lost, the transaction may already be in the mempool.

A payment note is public transaction data. Use the hosted wallet with a compatible relay for `sendKaspaWithNote`. The [provider](../frontend/src/wallet/ext/providerShape.js) exposes the method on both transports, but the [extension worker](../frontend/src/wallet/ext/workerRouter.js) supports plain payments only. Never drop a required note or retry through another provider after a refusal.

## What the user approves

Connection shares a public account. Message approval signs the displayed message. Neither action authorizes a payment.

1. Before opening the wallet, show the selected account, network, recipient, lock, change, fee and net wallet cost. Separate contract funds from wallet funds. Explain which inputs and outputs another participant could still change.
2. Keep the original request, selected provider, account, network and exact page route together for one review. Use a fresh request ID for a new review. Disable duplicate actions until the first request settles.
3. The [hosted card](../wallet/web/connect.js) can require a separate acknowledgment for an unfamiliar output or a lock controlled by another script. The user must check the box before approving those outputs. It cannot certify contract behavior. If a readable review cannot be built, signing stays disabled.
4. Approval belongs to the reviewed account and payload. The [wallet checks](../wallet/web/requestTrust.js) the active signer again. Discard a stale reply even when the signature itself verifies.

### Funding with signPskt

```mermaid
sequenceDiagram
    participant B as Build
    participant W as Wallet
    participant N as Kaspa node
    B->>W: Request signatures for reviewed inputs
    alt Declined or cancelled before signing
        W-->>B: Stop and keep the draft
    else Approved
        W-->>B: Return partial signatures
        B->>B: Verify transaction and signatures
        B->>N: Submit assembled transaction
        alt Accepted with matching ID
            N-->>B: Return transaction ID
            B->>B: Open Studio and track confirmation
        else Uncertain result
            B->>B: Reconcile original ID and inputs
        end
    end
```

This sequence covers a supported application-managed funding transaction. The wallet does not navigate the application or confirm a covenant identifier. For a payment requested through `sendKaspa`, the wallet handles submission.

## Which outputs are covered

Check each requested input separately. This policy applies to the [shared signer](../frontend/src/wallet/ext/signPskt.js) in the hosted wallet and extension. A script-controlled input still needs to satisfy its own contract.

| Mode | Type byte | Output commitment | Plain wallet coin |
| --- | --- | --- | --- |
| ALL | `01` or `81` | Every output | Allowed by this check |
| SINGLE | `04` or `84` | Only the output with the same index, if present | Refused when that output is missing |
| NONE | `02` or `82` | No outputs | Always refused |

The values `81`, `84` and `82` include `ANYONECANPAY`. It allows other inputs to change. The output rule stays the same. Never infer that a displayed total fee is fixed if the set of inputs or outputs can change.

**Mixed spend example.** A contract is input 0, the wallet's fee coin is input 1 and there is only one output, at index 0. SINGLE on input 1 covers no output and the wallet refuses the request. The following `options` ask for ALL on both inputs using the default Schnorr scheme. Choose the intended mode before review. Never change a refused request and silently retry.

```json
{
  "signInputs": [
    { "index": 0, "p2sh": true, "sighashType": 1 },
    { "index": 1, "sighashType": 1 }
  ]
}
```

An actual P2SH input can request any of the [six recognized modes](../frontend/src/wallet/core/sighash.js). Marking a key coin `p2sh: true` fails the lock check. The user must be able to explain what prevents a different payout when a signature leaves outputs open.

## Lock encoding and compatibility

`signPskt({ txJsonString, options })` expects serialized transaction JSON, including each previous amount and locking script. Use decimal sompi strings and zero-based input indexes. In the safe JSON representation a version-zero `scriptPublicKey` string starts with `0000` followed by the raw script below.

| Lock | Raw script bytes |
| --- | --- |
| Schnorr key | `20` + 32-byte x-only public key + `ac` |
| ECDSA key | `21` + 33-byte compressed public key beginning with `02` or `03` + `ab` |
| Script hash | `aa 20` + 32-byte script hash + `87` |

The [address decoder](../frontend/src/wallet/core/txReview.js) recognizes the standard ECDSA final opcode `0xab`. An earlier review decoder expected `0xac` after the compressed key. That combination is unsupported. Compare the original previous output with an independent record. Never rewrite an existing lock, witness or signed transaction to make it pass review.

Existing numeric `signInputs` entries and objects containing only `index` retain Schnorr ALL. Specify `scheme: "ecdsa"` for an ECDSA signature. Each index can appear once. Requests that leave a plain key coin without a covered output now fail before approval, including older clients using unmatched SINGLE.

The provider returns a **JSON string**. Requested inputs receive `partialSigs` entries keyed by the x-only or compressed public key. Values are 64-byte signature hex without a trailing hash type. Compare the returned transaction with the original, preserve prior signatures and verify every new signature against the intended key, scheme, type and original input digest. Append the type byte when assembling each signature push. The app supplies the required script arguments, signature order and redeem script. See the [Covex verifier](https://github.com/CovexStudio/Covex/blob/main/frontend/src/lib/verifyPlanSignatures.js).

## Returning to the app

**Connection.** On supported mobile browsers the hosted connection can use a same-tab redirect. The [wallet](../frontend/src/wallet/hosted/returnUrl.js) validates the return origin. The [app](https://github.com/CovexStudio/Covex/blob/main/frontend/src/lib/walletReturn.js) checks a one-use nonce against the originating tab's record, valid for up to ten minutes, and restores the saved route, query and fragment. Keep sensitive data out of URLs.

**Approval.** Use the injected provider or a top-level hosted wallet tab. Normal hosted signing uses origin-bound messages. Framed approvals are refused. Leave the legacy fragment transport disabled. A blocked popup needs a fresh user gesture. A link alone cannot authenticate its sender.

**Return.** On focus, `pageshow` and return to visibility, check the absolute deadline, request identity, account, route and network. With a compatible live wallet, the original tab can [resume an identical review](https://github.com/CovexStudio/Covex/blob/main/docs/wallet-resume.md) after an app reload. A discarded wallet card requires fresh review. Returning to the page never proves approval.

**External payment links.** The [mobile helper](https://github.com/CovexStudio/Covex/blob/main/frontend/src/lib/mobileWallet.js) supports `kaspa:` payment links for compatible apps. Their amount uses decimal KAS. The wallet provider's payment methods use sompi. Opening a native app gives no PSKT reply, payment receipt or guaranteed automatic return.

## If an answer is missing

The [extension](../frontend/src/wallet/ext/approvalContract.js) and [hosted router](../frontend/src/wallet/hosted/hostedRouter.js) allow up to 120 seconds for signature or payment approval and ten minutes for connection. Relay grace periods do not extend consent. An application timer can expire sooner. Stopping a local wait cannot recall a signature or payment.

| Observation | Application action |
| --- | --- |
| Declined, cancelled before submission or expired before approval | Stop waiting, clear the request and keep the draft. Offer an explicit new review. Never switch transports automatically. |
| Account changed, wallet locked, network changed or route replaced | Invalidate the preview and pending request. Reject delayed replies. Reconnect if necessary and rebuild from current coins. |
| `signatureOutcomeUnknown` | Signing may have started. Stop assembly. Check the original operation before offering another review. |
| `outcomeUnknown` on a payment, or loss of the channel after posting | Keep inputs reserved. Inspect wallet activity and look up `txid` when available. Resolve the original outpoints and mempool status before another send. |
| `acceptedReceipt` and `txid` | An earlier payment was accepted. Show that receipt and track confirmation. Do not send again. |

On every exit, stop timers and listeners for that request and restore usable controls. Retain the payment record while its outcome is uncertain.

Read the [extension](../frontend/src/wallet/ext/messages.js) or [hosted](../frontend/src/wallet/hosted/protocol.js) error fields before interpreting a cancellation. A signature interruption can set both unknown flags. Local cancellation can set `cancelled` or `code: "USER_CANCELLED"`. A wallet refusal may carry only a message. Avoid parsing text for retry decisions. If submission could have started, a missing transaction ID or empty explorer response cannot establish failure. The [wallet journal](../frontend/src/wallet/hosted/sendJournal.js) helps reconcile this device's payments. Applications submitting their own transactions must track their own IDs and inputs.

## Check an integration

After the [parity and dependency checks](../README.md#build-and-test), run these isolated checks from `Covex/frontend` with the matching hosted build and Playwright engines installed.

```sh
npm test -- --maxWorkers=4 feeOutputCoverage reviewIdentity mobileResume returnUrl sendJournal
node scripts/check-wallet-review.mjs chromium firefox webkit
node scripts/check-app-wallet-lifecycle.mjs chromium firefox webkit
```

The [coverage fixtures](../frontend/src/wallet/ext/__tests__/feeOutputCoverage.test.js) exercise both key formats, numeric and object requests, all six P2SH modes and the missing-output case. Browser checks use isolated wallet responses. They do not establish native app behavior or mainnet acceptance.
