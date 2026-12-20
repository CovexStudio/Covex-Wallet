# Covex Wallet extension listing draft

This copy is for owner review. Recheck the packaged [manifest](../manifest.json), supported actions and privacy disclosures before any [store submission](SUBMIT-CHECKLIST.md).

## Name

Covex Wallet

## Summary

Review Kaspa mainnet transactions, send KAS and sign supported covenant actions. Keep control of your keys on this device.

## Description

Create or restore a wallet in your browser. Check your receive address, inspect your balance and review the recipient and fee before sending KAS. Back up your recovery words offline before using the wallet. A local passphrase cannot restore a lost vault by itself.

Compatible applications can request a connection through `window.covex`. Check the requesting site and active account in the extension. You decide whether to share a public account, sign a message or approve a transaction. A signed response can let the requesting application submit a spend.

Supported covenant inputs can require additional arguments, other participants or an eligible refund condition. Review the spending rules independently before committing funds. A wallet signature alone cannot guarantee that a covenant will accept the spend.

## Single purpose

Manage a local Kaspa mainnet wallet and review and authorize supported payments and signatures.

## Permissions and data use

| Access | Purpose |
| --- | --- |
| Storage | Keep the encrypted vault, account permissions and request state on this device |
| Alarms | Schedule checks for automatic wallet locking |
| Kaspa API | Request public coin information and submit supported transactions after approval |
| Content scripts on HTTP and HTTPS pages | Expose the wallet provider and relay requests to the extension worker |

Public addresses and signed transactions can reach network services. Connected applications may receive authorized account data and signatures. Wallet recovery words and the vault passphrase belong only in the trusted wallet interface.

## Privacy and support review

The owner should review the final policy, permission justifications, data-use responses and support contact against the packaged build before submission. This draft makes no claim of store approval.

[Covex](https://covex.studio)&emsp;[Integration guide](../../../docs/index.md)&emsp;[Responsible disclosure](../../../CONTRIBUTING.md#responsible-disclosure)
