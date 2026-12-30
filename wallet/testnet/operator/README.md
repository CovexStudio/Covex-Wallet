# Optional Testnet 14 balance reader

The standard web and extension builds leave this service off. Use this alternative only on the dedicated hosted Test Wallet, after reviewing the node release and the exact edge profile. It does not change Testnet 10 and never substitutes another network.

Selecting the source does not contact the node. **Refresh balance** makes one read of the open account's public test address. The operator can see the caller's IP address and that test address. The total includes recent, immature and covenant-bound outputs. This source cannot open a payment review, request a signature, submit a transaction or clear a previous hold. The Test Covex address-sharing popup has no operator controls.

## Scope and trust

The client connects only to `wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json`. Both control flags are required. The reviewed wallet host permits only that operator path. Replace the static vhost when activating this package. Never load the two definitions together.

| Boundary | Enforced behavior |
| --- | --- |
| Edge | Exact request path, host, TLS SNI and wallet origin. No query, cookies, authorization, body or request logs. A narrow set of WebSocket headers reaches the local reader. The connection document has a local-only fetch policy. |
| Reader | Binds only `127.0.0.1:18944`. Checks the WebSocket origin, host and path. Limits sessions to eight at once, 15 seconds overall and three seconds per I/O. Browser messages must be text of at most 512 bytes. Node replies and client responses are limited to 2 MiB. No persistent store. |
| Source | Connects only to the same host's `127.0.0.1:18214` JSON WebSocket. The browser cannot supply a URL or select a server. No resolver, redirection or retry happens in the reader. |
| Evidence | One verified response to each of five browser requests, in order. Server info and DAG status before and after the single address lookup. The reader repeats both checks immediately before disclosure to the node and before releasing the result. It issues nine upstream reads in total when all checks pass. |
| Wallet | One canonical Testnet public-key address. At most 2048 exact outputs. Repeated outpoints, a different script or owner, malformed coin metadata, invalid scores or amounts make the balance unavailable. Integer amounts and scores reach the browser as exact decimal strings. The source does not attest settlement or independently validate consensus. |

The supported source is the [Kaspa v2.3.0-tn14.1 pre-release](https://github.com/kaspanet/rusty-kaspa/releases/tag/v2.3.0-tn14.1) at `e14645cb9ff99d0d01ad10f3ac5833a7791ee2ff`. Review upgrade changes before admitting another version. The reader checks the [1.1 API](https://github.com/kaspanet/rusty-kaspa/blob/e14645cb9ff99d0d01ad10f3ac5833a7791ee2ff/rpc/core/src/api/ops.rs), [indexed and synced status](https://github.com/kaspanet/rusty-kaspa/blob/e14645cb9ff99d0d01ad10f3ac5833a7791ee2ff/rpc/service/src/service.rs#L1559-L1577), network identity and nondecreasing virtual DAA scores within 300 points. The existing public SDK separately validates the account. The Rust address-only codec uses the standard kaspa-addresses 2.1 library with its WebAssembly feature disabled. Its role is limited to parsing this existing address type.

## Build and rehearse

Use the repository's pinned JavaScript tooling, a Linux host, Rust 1.97.1 and this directory's Cargo.lock. Provision the locked dependencies in an approved build environment before running offline. Work from the repository root. Start the regular builds with both operator variables absent.

```sh
node wallet/web/build.mjs
node wallet/extension/build.mjs
node --test --test-concurrency=1 wallet/testnet/*.test.mjs
export CARGO_TARGET_DIR="$PWD/wallet/testnet/operator/target"
export CARGO_NET_OFFLINE=true
export TMPDIR="${TMPDIR:-/tmp}"
```

The acceptance script requires a private Linux namespace with only loopback and no default routes. Inside that namespace run the following command. The first bindings are a synthetic source and the actual reader. A failed bind stops the test. The tests have no live fallback.

```sh
bash wallet/testnet/operator/check.sh
```

For the additional single Chromium check, use a fresh, private user and network namespace mapping the caller to UID 0 inside it. Install Playwright's matching Chromium, nginx and OpenSSL in advance. Use only loopback. The check creates a disposable TLS certificate and trusts only its key for this process. It leaves the hosted shell untouched and loads the real transport in a separate in-memory test module. It uses a public test vector without creating a wallet. It verifies successful reading and three refusal states, then closes the reader, source, browser and edge.

```sh
export COVEX_TEST_OPERATOR_TN14=1
export COVEX_TEST_OPERATOR_ROUTE=wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json
cargo build --offline --locked --manifest-path wallet/testnet/operator/Cargo.toml --example browser_source -j1
bash wallet/testnet/operator/check-browser.sh
```

The following command requires the same explicit environment settings. Supply a new absolute destination. It builds the separate web bundle and the locked release binary. The static package remains separate.

```sh
sh wallet/testnet/operator/pack.sh /absolute/path/to/new-output
```

## Activation checks

Keep the service disabled until the separate Testnet 14 node is approved and synchronized. Provision a dedicated data directory and run the pinned release with `--testnet --netsuffix=14 --utxoindex --rpclisten-json=127.0.0.1:18214 --nogrpc --disable-upnp`. Use a separate P2P listener and ordinary testnet peer discovery. Do not publish the raw RPC listener. Require the exact supported network, API and live synchronization on the operator host. If peer discovery or synchronization fails, leave access unavailable.

Check the package SHA-256 against a separate release record before extraction and verify its internal SHA256SUMS. The document root is only `web/`. Keep `ops/` outside it. Run the reader with the two settings above and `--check` to verify local source readiness without querying an address. The example systemd unit uses a dynamic unprivileged user and runs this check on startup. It does not automatically retry. Keep executable paths and the release selection protected.

Before publishing any route, render the two known existing listener literals in `ops/test-wallet.conf.in`, retain the bracketed IPv6 format and verify the full nginx configuration. Keep the chosen release, reader binary, service configuration and CSP together. Verify the TLS path and each boundary privately. A successful build, a synthetic replay or a process listening on loopback alone is insufficient evidence of synchronized public availability.

Retain the previous verified static package, service state and complete vhost. To roll back, remove public reader access by restoring the verified static vhost and package together, validate and reload nginx, stop the reader and recheck all static assets plus denial of the operator path. Do not delete wallet storage, node data or any user's pending references.
