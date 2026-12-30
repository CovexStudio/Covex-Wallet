# Test Wallet delivery

The web entry points are https://test-wallet.covex.studio/ and /connect.html on that host. The extension runs on its own extension origin. Only the top-level https://test.covex.studio site may request a public address. There is no hosted profile, backend wallet session, service worker, analytics collector or signing API.

## Package and verify

Build the web and extension outputs using the root instructions first. The web packaging script requires a POSIX shell, Node 22.22.0, GNU tar, gzip and sha256sum on Linux. It writes into a new absolute directory. It does not activate the site, request certificates, install files or reload a service.

    sh wallet/testnet/pack-web.sh /absolute/path/to/new-output
    cd /absolute/path/to/new-output
    sha256sum --strict -c covex-test-wallet.tar.gz.sha256
    tar -xzf covex-test-wallet.tar.gz --no-same-owner
    sha256sum --strict -c SHA256SUMS

Compare the archive SHA-256 against a separately reviewed release record before extraction. An adjacent checksum alone cannot establish provenance. Keep previous tested releases separately. An operator can atomically select a release at /srv/covex-test-wallet/current with web/ as the only document root. The static vhost in ops/test-wallet.conf requires the existing shared TLS edge certificate to cover the exact test hostname. Use a protected, host-specific edge route. Keep the vhost, checksums and private TLS files outside the document root. Keep independent deployments isolated from changes to the production application.

Check the full nginx configuration and all server-name bindings before any separately approved activation. The host must return the correct index, exact assets, denial of unsupported routes and no cache. Disable edge script injection and HTML rewriting. Retain all response headers, in particular the CSP and opener policy. If a verified asset or header differs, restore the previous release selection and repeat verification. No proxy or financial service is configured by this site.

For a TLS rehearsal in an isolated Linux user/network namespace with loopback only, run sh wallet/testnet/check-host.sh. It uses disposable certificates with local nginx and compares served files to the archive. It refuses to run as privileged host root. Use nginx 1.28.3 on the actual edge and verify that runtime independently.

## Protocol and limits

The extension provider is window.covexTestWallet. It exposes getCapabilities(), connect({networkId}), getSession(), disconnect(), on('change', listener) and off('change', listener). Grant lifetime is at most five minutes. It cannot provide a signer or relay a payment from an application request.

The hosted flow starts with a deliberate popup on /connect.html#v1:NETWORK:NONCE, with NETWORK exactly testnet-10 or testnet-14 and NONCE a fresh 16-byte challenge in lowercase hexadecimal. The popup posts covex.test-wallet.ready.v1. The opener replies with covex.test-wallet.request.v1. Both objects have exactly schema, networkId and nonce. The final covex.test-wallet.reply.v1 adds session, which is null on refusal. Validate exact origin, window identity, shape, nonce, network and the 120-second deadline. Use same-origin-allow-popups on Test Covex and preserve unsafe-none on the connection page. A response is a one-time public address disclosure. Clear it on cancellation or any account or network change. Do not retain it longer than five minutes.

A granted session has schema covex.test-wallet.session.v1, networkId, address, a positive accountEpoch, instanceId made by joining networkId and accountEpoch with “:”, and access address-only. No contact with a node is required to share that address. Requesting pages cannot choose a network for the user, supply endpoint URLs or receive any keys or vault records.

The public path follows the [pinned resolver](https://github.com/kaspanet/rusty-kaspa/blob/e14645cb9ff99d0d01ad10f3ac5833a7791ee2ff/rpc/wrpc/client/src/resolver.rs) and [configured resolver groups](https://github.com/kaspanet/rusty-kaspa/blob/e14645cb9ff99d0d01ad10f3ac5833a7791ee2ff/rpc/wrpc/client/Resolvers.toml). An explicit source is required. The wallet verifies the node host suffix, path, exact network, API version, sync, index and DAG score before sending any address. Refresh and payment review require fresh replies. There is no network substitution or automatic failover.

The standard web and extension builds always exclude operator access. The [optional Testnet 14 reader](operator/README.md) is a separate hosted package. It requires a reviewed read-only service, an explicit build profile and matching TLS and CSP rules. It can report balances after a deliberate refresh. It cannot review, sign or submit a transfer, or clear a pending hold. Building the package does not establish that a node is available.

The pinned SDK reports 0.15.2. Its automatic generator does not recognize all test network schedules. The payment builder uses its low-level v0 transaction API, explicit testnet address checks and the wallet’s established mass and fee calculator. It checks ordered inputs, actual per-input sequences, amounts, storage mass, fee, destination, change and signature-script shape against the review. The SDK performs signing only inside the user-confirmed wallet action. The transport also preserves the [v2 UTXO binding](https://github.com/kaspanet/rusty-kaspa/blob/e14645cb9ff99d0d01ad10f3ac5833a7791ee2ff/rpc/core/src/model/tx.rs) that the older SDK’s object projection omits. Unsupported versions and ambiguous replies stop the operation.

Offline tests exercise the SDK’s unsigned transaction builder and real Borsh decoder over deterministic inert frames, the dedicated JSON adapter, negative authorization controls and storage errors. They do not generate keys, sign transactions, submit payments or establish a real transfer’s admission or confirmation.
