# About Covex Wallet

[Covex Wallet](https://wallet.covex.studio) lets you receive and send KAS independently of the [Covex application](https://github.com/CovexStudio/Covex). A connected site can request your public account and ask for a signature. Review each message or payment in the wallet before approving.

The [hosted wallet](wallet/web/) keeps its encrypted vault on a separate origin. The [extension](wallet/extension/) uses its own storage. The [vault roster](frontend/src/wallet/ext/vaultRoster.js) supports up to eight named wallets. Back up your recovery words offline before clearing data or changing devices. The local passphrase alone cannot restore the vault.

A covenant may require several signatures, a specific output or a particular state. If the application is unavailable, [check which offline tool accepts your records](https://github.com/CovexStudio/covex-recovery#which-file-do-you-have). Recovery requires a valid spending path and the evidence it specifies.

[Wallet core](frontend/src/wallet/core/)&emsp;[Approval protocol](docs/index.md)&emsp;[Signing and sending](docs/signing.md)
