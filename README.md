# Covex Test Wallet

This branch builds a dedicated Testnet 10 and Testnet 14 wallet. Keep the two accounts separate. Both test networks use the same address prefix, so always confirm the network with the recipient.

Use only the hosted test wallet or its separate Chromium extension. Never use a real wallet’s password, seed or backup here. A new account creates a new encrypted local vault. Keep its encrypted backup and password separately. This app cannot recover a lost password. The website and extension use independent browser storage.

## Using the wallet

Choose the network deliberately, then create an account or restore its matching encrypted backup. Copy the full receive address from the account view. Choose a node source before refreshing. A public node sees the test address and the connection’s IP address. If no compatible synchronized node is available, the wallet keeps local access and withholds the balance and payment controls.

A payment review shows the network, node, recipient, amount, fee, change, ordered inputs and transaction reference. Check those details and confirm the test network before entering the password to send. The review expires after 90 seconds. A node acknowledging submission does not prove that the recipient was paid. If a submission is uncertain, keep its reference and check independently before trying again.

| Capability | Scope |
| --- | --- |
| Local accounts | One encrypted account per test network, with built-in backup and restore. No seed or raw key import. |
| Balance | Explicit request to a synchronized indexed test node. Recent outputs, immature mining rewards and identified covenant outputs are excluded from the available amount. |
| Payment | Standard v0 public-key transfer with up to 24 inputs. No automated retries. No covenant, post-quantum, general signing or production payment interface. |
| Connection | A single reviewed public address for Test Covex. Site code has no access to the vault or the payment interface. |
| Availability | Both networks have local protocol tests. Actual node availability is checked independently. Testnet 14 can be unavailable even while Testnet 10 works. |

## Building the test branch

Use Node 22.22.0 and the frontend dependencies from [the pinned Covex tooling revision](https://github.com/CovexStudio/Covex/tree/20bba758ed3873738cbc331fb844ce9c3a5226d6/frontend). The package lock SHA-256 is ead918017109c212229a2928f0c0e8408c997115b06e95f7f00ab5191622cdb5. The CI workflow shows how to install the pinned lock and link its dependency directory to frontend/node_modules.

Run these commands from this repository root.

    node wallet/web/build.mjs
    node wallet/extension/build.mjs
    node --test --test-concurrency=1 wallet/testnet/*.test.mjs

Use wallet/extension/dist as an unpacked Chrome 120+ extension in a clean browser profile. A public store release needs a separately registered test extension ID. The ordinary mainnet source files and older platform-specific build instructions inherited from main do not describe the test product. Never serve a source directory. Use only the isolated outputs from these entry points.

[Operator and integration instructions](wallet/testnet/README.md) describe the hosted archive, required browser headers, test network checks and protocol coverage.
