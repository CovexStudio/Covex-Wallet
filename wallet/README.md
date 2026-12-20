# Wallet interfaces

The [hosted wallet](web/) and [browser extension](extension/) use the same [wallet core](../frontend/src/wallet/core/). They keep separate encrypted vaults and permissions. Connecting one does not authorize the other.

| Interface | Application entry point | Where to review |
| --- | --- | --- |
| [Hosted wallet](https://wallet.covex.studio) | [Hosted provider](../frontend/src/wallet/hosted/hostedProvider.js) | Top-level wallet tab or window |
| [Extension](extension/) | [Injected provider](../frontend/src/wallet/ext/providerShape.js) | Extension approval screen |

Use [the build guide](https://github.com/CovexStudio/Covex-Wallet#build-and-test) with sibling checkouts. Run the wallet build commands from `Covex/frontend`. Compare the runtime files and generated artifacts before using a wallet build with the site.

[Provider integration](https://github.com/CovexStudio/Covex-Wallet/blob/main/docs/index.md)&emsp;[Firefox Android candidate](extension/FIREFOX-ANDROID.md)
