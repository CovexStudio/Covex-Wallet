# Hosted Covex Test Wallet

This branch builds a browser wallet for Testnet 10 and Testnet 14. Use a separate account and password for each network. Never enter mainnet credentials or send real funds.

## Back up the account

Select the network before creating an account or opening a matching encrypted backup. Choose **Save encrypted backup** and keep the password separately. The browser and the extension store accounts independently. If you clear this site's storage, you need both the file and its password to restore the account.

## Review a connection

**Share test address** gives Test Covex the selected public address, network and a temporary session reference. It does not grant signing or payment permission. Choose **Decline connection** to close the request without sharing the address.

## Check a balance or payment

Both test networks use the same address prefix. Confirm the network with the recipient. Choose a node source deliberately. Refreshing a balance or reviewing a payment shares your public test address with a node, which can also see your IP address.

Check the network, recipient, amount, fee, change and inputs in the wallet before confirming a test payment. If a submission is uncertain, keep its reference and check acceptance independently before clearing the local hold. A missing input alone cannot confirm who received it.

The [optional Testnet 14 reader](../testnet/operator/README.md) is a separate, read-only build. Its total includes recent, immature and covenant-bound outputs. It cannot authorize payments or clear a pending transfer. The standard hosted wallet and extension leave this reader disabled.

## Build and verify

Follow the [pinned tooling instructions](../../README.md#building-the-test-branch), then run these commands from the repository root.

```sh
node wallet/web/build.mjs
node wallet/extension/build.mjs
node --test --test-concurrency=1 wallet/testnet/*.test.mjs
```

The [web build](build.mjs) uses the [Test Wallet builder](../testnet/build.mjs) and writes the static site to `wallet/web/dist/`. Both builds are required by the test suite. Follow the [packaging and verification guide](../testnet/README.md#package-and-verify) to prepare a release. Serve only the packaged `web/` directory. Keep source files, checksums and operator configuration outside the document root.
