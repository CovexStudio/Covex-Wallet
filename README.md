<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/hero-narrow.png">
    <img src="assets/readme/hero.png" alt="Covex. The key stays on the device." width="1050">
  </picture>
</p>

<p align="center">
  <a href="https://wallet.covex.studio">Open the wallet</a>
  ·
  <a href="https://github.com/CovexStudio/Covex">Covex</a>
  ·
  <a href="https://github.com/CovexStudio/covex-recovery">Recovery</a>
</p>

The key stays on the device. Sign a send, or the spend a Covex page asks for, from the hosted wallet or the extension. The seed is not sent to Covex.

<p align="center">
  <picture>
    <source media="(max-width: 720px)" srcset="assets/readme/wallet-path-narrow.png">
    <img src="assets/readme/wallet-path.png" alt="covex.studio asks for a signature and never sees the key. wallet.covex.studio unlocks the vault and makes the signature. Ask, review the exact spend, unlock the vault, sign on the device. The key never crosses." width="1050">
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

## Why JavaScript

The key stays in the browser, so the signer is JavaScript. The hosted page and the extension run the same files. Production code under `frontend/src/wallet/` does not import Kaspa wasm. The Rust that grades those transactions is in [Covex](https://github.com/CovexStudio/Covex): `backend/src/wallet_send_fixture.rs`, `wallet_covenant_fixture.rs`, and `wallet_deploy_fixture.rs` run Kaspa's script engine on what this library builds. The engine does not hold the key.

## What the wallet refuses

The hosted send path is mainnet only. Production code does not import the Kaspa wasm into the web bundle. The core does not add a fee output onto a plain send beyond the fee the caller set. Errors are written so they do not echo a seed.

HTTP sites cannot connect. An https origin you have not approved sees nothing. covex.studio is pre-listed. Every other origin is shown on the wallet page, and nothing is shared until you press Connect. Each later spend is approved again, on the wallet, against the transaction the wallet rebuilt.

## License

[MIT](LICENSE). Copyright 2026 Covex Studio. The same license as [Covex](https://github.com/CovexStudio/Covex).
