<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/hero-narrow.png">
    <img src="assets/readme/hero.png" alt="Covex. The key stays on the device." width="1050">
  </picture>
</p>

<p align="center">The key stays on the device.</p>

<p align="center">
  <a href="https://wallet.covex.studio">Open the wallet</a>
  ·
  <a href="https://github.com/CovexStudio/Covex">Covex</a>
  ·
  <a href="https://github.com/CovexStudio/covex-recovery">Recovery</a>
</p>

Sign a send, or the spend a Covex page asks for, from the hosted wallet or the extension. The seed is not sent to Covex.

<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/wallet-path-narrow.png">
    <img src="assets/readme/wallet-path.png" alt="The page sends the transaction, not a digest. The wallet rebuilds it and the sighash, unlocks argon2id and AES-GCM at m/44'/111111'/0', and returns 41, the 64-byte Schnorr signature, and 01. The key never crosses." width="1050">
  </picture>
</p>

## Two doors, one library

| Door | Where it runs | Code |
|---|---|---|
| Hosted wallet | [wallet.covex.studio](https://wallet.covex.studio), installable as a PWA | `wallet/web/` |
| Browser extension | Chrome and Firefox, including the Firefox Android notes | `wallet/extension/` |
| Keyring, derivation, sighash, hosted protocol | Imported by both doors | `frontend/src/wallet/` |

The hosted page and the extension call the same session keyring and the same spend code. A signature the site asks for is recomputed inside the wallet. The wallet does not accept a digest a page invented.

Derivation follows the Kaspa path `m/44'/111111'/0'`. The vault is argon2id and AES-GCM. A wrong passphrase fails. A flipped byte in the ciphertext fails. The serialized vault does not contain the seed in the clear.

KIP-22 receive hides the public key until spend. It is a P2SH script, not a consensus change, and it is not a post-quantum signature. Ordinary spends still reveal the key they sign with.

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

<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/sighash-narrow.png">
    <img src="assets/readme/sighash.png" alt="Sighash fields in order. Version, previous outputs, sequences, sig-op counts, outpoint, previous script version, previous script, amount, sequence, sig-op count, outputs, lock time, subnetwork, gas, payload, type byte 01. An empty native payload hashes as 32 zero bytes." width="1050">
  </picture>
</p>

## What gets signed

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

The hosted send path is mainnet only. Production code does not import the Kaspa wasm into the web bundle. The core does not add a fee output onto a plain send beyond the fee the caller set. Errors are written so they do not echo a seed.

HTTP sites cannot connect. An https origin you have not approved sees nothing. covex.studio is pre-listed. Every other origin is shown on the wallet page, and nothing is shared until you press Connect. Each later spend is approved again, on the wallet, against the transaction the wallet rebuilt.

## License

[MIT](LICENSE). Copyright 2026 Covex Studio. The same license as [Covex](https://github.com/CovexStudio/Covex).
