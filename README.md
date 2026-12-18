<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/hero-narrow.png">
    <img src="assets/readme/hero.png" alt="Covex. The key stays on the device." width="1050">
  </picture>
</p>

<p align="center">The key stays on the device.</p>

<p align="center">
  
  <a href="https://wallet.covex.studio">Open the wallet</a>
  
  <a href="https://github.com/CovexStudio/Covex">Covex</a>
  
  <a href="https://github.com/CovexStudio/covex-recovery">Recovery</a>
</p>

Sign a send, or the spend a Covex page asks for, from the hosted wallet or the extension. The seed is not sent to Covex.

<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/wallet-path-narrow.png">
    <img src="assets/readme/wallet-path.png" alt="Ask, allow, unlock, rebuild, return. The page sends the transaction as JSON, not a digest. The browser sets the origin. An empty allowlist refuses every origin. argon2id, then AES-GCM, at m/44'/111111'/0'. The wallet rebuilds the 16-field message and returns 41, the 64-byte Schnorr signature, and 01. The key stays in the vault." width="1050">
  </picture>
</p>

The site and the wallet are different origins, so the studio cannot read the vault. Hosted calls use `postMessage`. The marker is `covexHosted`, version 1: `hello`, `ready`, `request`, `response`, and `event`. No message uses a wildcard target. An empty allowlist refuses every origin. The extension envelope is `{ covex: 1, type, id, payload }`. A page reaches only `covex.page.*`. Unlock, import, and reveal are `covex.popup.*`, and the worker accepts those only from the extension's own origin.

## Two doors, one library

| Door | Where it runs | Code |
|---|---|---|
| Hosted wallet | [wallet.covex.studio](https://wallet.covex.studio), installable as a PWA | `wallet/web/` |
| Browser extension | Chrome and Firefox, including the Firefox Android notes | `wallet/extension/` |
| Keyring, derivation, sighash, hosted protocol | Imported by both doors | `frontend/src/wallet/` |

```mermaid
flowchart TB
  P["A Covex page<br/>covex.studio or an approved https origin"]
  subgraph H["Hosted wallet, wallet.covex.studio"]
    HR["hosted router<br/>frontend/src/wallet/hosted/"]
  end
  subgraph E["Browser extension"]
    CS["content script"] --> BG["background worker<br/>frontend/src/wallet/ext/"]
  end
  P -->|"postMessage covexHosted v1"| HR
  P -->|"covex.page.* envelope"| CS
  HR --> L["one library<br/>keyring, derivation, sighash, spend<br/>frontend/src/wallet/core/"]
  BG --> L
  L --> V[("encrypted vault<br/>argon2id, then AES-GCM")]
```

The hosted page and the extension call the same keyring and the same spend code. A signature is recomputed inside the wallet. The wallet does not sign a digest a page composed.

KIP-22 receive hides the public key until the coin is spent. It is a P2SH script, not a consensus change, and it is not a post-quantum signature. An ordinary spend still reveals the key that signed. The vault parameters are in [The vault](#the-vault).

The wallet signs. The node decides. Covex does not co-sign. If both sites are down, [covex-recovery](https://github.com/CovexStudio/covex-recovery) builds the spend from the script and the key, and you broadcast it yourself.

## What is in this repository

This tree is the wallet slice of [Covex](https://github.com/CovexStudio/Covex), with the same paths the source uses.

| Path | Role |
|---|---|
| `wallet/web/` | The hosted app: `app.js`, the connect surface, the review screen, the build. |
| `wallet/extension/` | Manifest, background worker, content script, popup. |
| `frontend/src/wallet/core/` | Mnemonic, derivation, encrypted keyring, send and covenant spend. |
| `frontend/src/wallet/ext/` | Session keyring, vault roster, the messages the page is allowed to send. |
| `frontend/src/wallet/hosted/` | The protocol between covex.studio and wallet.covex.studio. |
| `frontend/src/lib/` | The helpers those files import: the sighash, the covenant redeemer, the public Kaspa API, the address codec, and the return path back to the page. |
| `server/` | Optional licensing service for a paid deploy tier. The license format is `src/core/entitlement.js`. Stripe secrets come from the environment. None are in git. |

`wallet/web/app.js` imports `../../frontend/src/wallet/...` on purpose. Build it from the full Covex tree so those paths and the frontend toolchain resolve:

```bash
git clone https://github.com/CovexStudio/Covex.git
cd Covex/frontend
npm ci
npm run build:webwallet
```

The built site is `wallet/web/dist/`. It is a build artifact. It is not committed.

`npm run build:extension` in the same folder builds the extension into `wallet/extension/dist/`. The wallet tests live beside the code under `frontend/src/wallet/` and run with `npm test` from `Covex/frontend`. The `wallet/` and `frontend/src/wallet/` files here are the same files as in Covex.

<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/sighash-narrow.png">
    <img src="assets/readme/sighash.png" alt="Schnorr message in order. Fields 1 to 4 hash the whole transaction. Fields 5 to 10 are this input. Field 7 on a P2SH coin is the locking script aa 20 hash 87, not the redeem script. Fields 11 to 16 are the outputs, lock time, subnetwork, gas, payload, and type byte 01. An empty native payload hashes as 32 zero bytes." width="1050">
  </picture>
</p>

## What gets signed

```mermaid
sequenceDiagram
  autonumber
  participant P as Page
  participant W as Covex Wallet
  actor U as You
  participant K as Kaspa node
  P->>W: signPskt with txJsonString, not a digest
  W->>W: Is this origin approved
  W->>U: Show the origin and the transaction the wallet parsed
  U->>W: Approve within 120 seconds
  W->>W: Unlock the vault, rebuild the 16 field message
  W->>W: Schnorr sign with SIG_HASH_ALL
  W-->>P: 41, the 64 byte signature, 01
  P->>K: The signed transaction, through a relay or a public node
```

The wallet rebuilds the Schnorr message. The fields, in order, are blake2b:

| # | Field | Width |
|---|---|---|
| 1 | version | u16 |
| 2 | previous outputs | one hash |
| 3 | sequences | one hash |
| 4 | sig-op counts | one hash |
| 5 | outpoint | txid, then index |
| 6 | previous script version | u16 |
| 7 | previous script | length, then bytes |
| 8 | amount | u64 |
| 9 | sequence | u64 |
| 10 | sig-op count | u8 |
| 11 | outputs | one hash |
| 12 | lock time | u64 |
| 13 | subnetwork | 20 bytes |
| 14 | gas | u64 |
| 15 | payload | 32-byte hash |
| 16 | type | byte `01` |

The three input hashes and the outputs hash run over every input and every output, in order. An empty native payload hashes as 32 zero bytes. A payload that is present is hashed as those bytes. The last byte of the message is `01`, SIG_HASH_ALL.

For a P2SH coin, field 7 is the locking script `aa 20 <blake2b256 of the redeem> 87`, not the redeem script. The redeem script is revealed in the signature script, after the satisfier.

The sig-op count on the input has to equal the count over the whole redeem script, both arms of an If included. The node rejects a mismatch.

What comes back is 66 bytes: `41`, the 64-byte signature, `01`. The key stays in the vault.

The calculator is `frontend/src/lib/redeemer/spendSighash.js`. The opcode bytes and the redeem shapes are in [Covex](https://github.com/CovexStudio/Covex#what-the-node-checks).

## Why JavaScript

The key stays in the browser, so the signer is JavaScript. The hosted page and the extension run the same files. Production code under `frontend/src/wallet/` does not import Kaspa wasm. The Rust that grades those transactions is in [Covex](https://github.com/CovexStudio/Covex): `backend/src/wallet_send_fixture.rs`, `wallet_covenant_fixture.rs`, and `wallet_deploy_fixture.rs` run Kaspa's script engine on what this library builds. The engine does not hold the key.

## What the wallet refuses

The hosted send path is mainnet only. The core does not add a fee output on a plain send beyond the fee the caller set. An error string from the core does not contain the seed.

The hosted wallet refuses HTTP origins. covex.studio is pre-listed. Every other https origin is shown on the wallet, and nothing is shared until you press Connect. Each later spend is approved again, against the transaction the wallet rebuilt.

## The vault

Version 1. The passphrase runs through argon2id with `t = 3`, `m = 19456` KiB, `p = 1`, then AES-GCM. The salt is 16 bytes. The nonce is 12 bytes. Those parameters are stored on the vault, so a later vault can cost more without making an older one unreadable. A record outside the bounds in `frontend/src/wallet/core/keyring.js` is refused before argon2id runs, so a corrupted record cannot ask the browser for unbounded memory.

The ciphertext lengths match BIP39 entropy plus the 16-byte AES-GCM tag. The seed is not in the JSON in the clear. A wrong passphrase fails the tag. A flipped byte fails the tag.

The roster holds at most 8 vaults (`MAX_WALLETS` in `frontend/src/wallet/ext/vaultRoster.js`). Derivation is `m/44'/111111'/0'`.

## What a page is allowed to send

The extension envelope is `{ covex: 1, type, id, payload }`. The worker checks it at every boundary. A page reaches only `covex.page.*`. Unlock, import, create, and reveal are `covex.popup.*`, and the worker accepts those only from the extension's own origin.

| Type | What the page gets if you approve |
|---|---|
| `covex.page.requestAccounts` | A connection. The wallet shows the origin first. |
| `covex.page.getAccounts` | Accounts already approved for that origin. |
| `covex.page.disconnect` | That origin is revoked. The page does not get to name a different one. |
| `covex.page.getNetwork` | The network. |
| `covex.page.getBalance` | The balance. |
| `covex.page.getPublicKey` | The x-only key. A version-0 Kaspa address is that key, encoded. |
| `covex.page.getReceiveAddress` | The next receive address. KIP-22 hides the key until the coin is spent. |
| `covex.page.signMessage` | A signature over a challenge. This is how a page is published. It does not spend a coin. |
| `covex.page.signPskt` | A signature over a transaction the wallet parsed from `txJsonString` and hashed itself. |
| `covex.page.sendKaspa` | A send. |
| `covex.page.sendKaspaWithNote` | A send whose payload carries a short note. Unknown to an older wallet, so the call fails instead of dropping the note. |
| `covex.page.cancelRequest` | Drops one in-flight approval from the same origin. |

The hosted page uses `postMessage` instead of the extension worker. The marker is `covexHosted`, version 1. The site sends `hello` until the wallet sends `ready` back to the origin on that hello. Then `request` and `response`. The wallet also emits `event` when accounts or the network change. Nothing in that exchange uses a wildcard target.

An origin that is not approved sees nothing. An empty allowlist refuses every origin. A signature approval waits up to 120 seconds. A connect waits up to 10 minutes. The hash those signatures cover is [What gets signed](#what-gets-signed).

## License

[MIT](LICENSE). Copyright 2026 Covex Studio. The same license as [Covex](https://github.com/CovexStudio/Covex).

## Release verification

Run the wallet tests and builds from the matching Covex frontend as described above. With both repositories checked out next to each other on main, run `node scripts/check-wallet-parity.mjs` there before publishing. The command compares tracked runtime files, including the hosted transport and extension. Wallet-specific test adapters may differ.

A hosted review must remain in a top-level wallet context. When the opener is detached the wallet returns the result through the validated origin and nonce. The site checks the request ID, deadline and route before accepting it. Mempool hints are short-lived and only recorded on a matching relay response. Unknown submission outcomes must be reconciled before another payment.

### Signing and submission checks

Review the selected account, network, recipient locks, values and fee. Locking the wallet or changing accounts invalidates the displayed approval. If the wallet cannot interpret a script, inspect its details before acknowledging the risk. An acknowledgment alone never authorizes signing.

The wallet computes the transaction ID from the submitted snapshot. It only records a pending output on a matching acceptance. An uncertain reply reserves the inputs temporarily. Check wallet history before taking another action. This protection is local to the browser origin and cannot coordinate other devices.

From the matching Covex frontend, run `npm run build:webwallet` and `node scripts/check-wallet-review.mjs chromium firefox webkit` with Playwright installed. The harness replaces the keyring with an isolated fixture and tests account changes, locking, rejection and explicit approval at desktop and mobile sizes.
