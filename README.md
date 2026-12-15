<div align="center">

```
#     #  #####  #       #       ####### #######
#  #  # #     # #       #       #          #
# # # # ####### #       #       #####      #
##   ## #     # #       #       #          #
#     # #     # ####### ####### #######    #

        Covex Wallet
        the key stays on the device
```

[Open the wallet](https://wallet.covex.studio) · [Covex](https://github.com/CovexStudio/Covex) · [Recovery](https://github.com/CovexStudio/covex-recovery)

</div>

Covex Wallet is a non-custodial Kaspa wallet. It creates or restores a seed, encrypts the vault on the device, sends KAS, and signs a covenant spend. The seed is not sent to Covex. The studio cannot read the vault, because the vault lives on another origin.

```
   covex.studio                         wallet.covex.studio
   the page you are on                  the key you hold
   ----------------                     -------------------
   "please sign this"  -- postMessage -> review the exact spend
                                         unlock the vault here
                                         Schnorr sign here
                        <- signature ---  the key never crosses
   broadcast, or hand                    up to eight named vaults
   the signed tx back                    one unlocked at a time
```

## Two doors, one library

| Door | Where it runs | Code |
|---|---|---|
| Hosted wallet | [wallet.covex.studio](https://wallet.covex.studio), installable as a PWA | `wallet/web/` |
| Browser extension | Chrome and Firefox, including the Firefox Android notes | `wallet/extension/` |
| Keyring, derivation, sighash, hosted protocol | Imported by both doors | `frontend/src/wallet/` |

The hosted page and the extension call the same session keyring and the same spend code. A signature the site asks for is recomputed inside the wallet. The wallet does not accept a digest a page invented.

Derivation follows the Kaspa path `m/44'/111111'/0'`. The vault is argon2id and AES-GCM. A wrong passphrase fails. A flipped byte in the ciphertext fails. The serialized vault does not contain the seed in the clear.

KIP-22 receive is a wallet convention for hiding the public key until spend. It is a P2SH script, not a consensus change, and it is not a post-quantum signature. Ordinary spends still reveal the key they sign with.

## Why the wallet is on Kaspa

The wallet exists to sign Kaspa transactions, including covenant spends, on a proof-of-work network that confirms in seconds.

Kaspa has run at ten blocks a second since Crescendo on 5 May 2025. GHOSTDAG orders blocks that miners produce in parallel. Toccata, on 30 June 2026, made covenant script valid. A signature made here is checked by every node that accepts the block. There is no wallet server that co-signs, and no sequencer that has to be awake for the coin to be yours.

That is also why the recovery file is a separate repository. The wallet is the everyday door. [covex-recovery](https://github.com/CovexStudio/covex-recovery) is the door that still opens when wallet.covex.studio and covex.studio do not.

## What is in this repository

This tree is the wallet slice of [Covex](https://github.com/CovexStudio/Covex), with the same paths the source uses.

| Path | Role |
|---|---|
| `wallet/web/` | The hosted app: `app.js`, the connect surface, the review screen, the build. |
| `wallet/extension/` | Manifest, background worker, content script, popup. |
| `frontend/src/wallet/core/` | Mnemonic, derivation, encrypted keyring, send and covenant spend. |
| `frontend/src/wallet/ext/` | Session keyring, vault roster, the messages the page is allowed to send. |
| `frontend/src/wallet/hosted/` | The protocol between covex.studio and wallet.covex.studio. |
| `frontend/src/lib/` | The few shared helpers those files import: public Kaspa API base, address codec, witness readout. |
| `server/` | Optional licensing service for a paid deploy tier. Stripe secrets come from the environment. None are in git. |

`wallet/web/app.js` imports `../../frontend/src/wallet/...` on purpose. Build it from the full Covex tree so those paths and the frontend toolchain resolve:

```bash
git clone https://github.com/CovexStudio/Covex.git
cd Covex/frontend
npm ci
npm run build:webwallet
```

The built site is `wallet/web/dist/`. It is a build artifact. It is not committed.

## What the wallet refuses

The hosted send path is mainnet only. Production code does not import the Kaspa wasm into the web bundle. The core does not add a fee output onto a plain send beyond the fee the caller set. Errors are written so they do not echo a seed.

HTTP sites cannot connect. An https origin you have not approved sees nothing. covex.studio is pre-listed. Every other origin is shown on the wallet page, and nothing is shared until you press Connect. Each later spend is approved again, on the wallet, against the transaction the wallet rebuilt.

## License

[MIT](LICENSE). Copyright 2026 Covex Studio. The same license as [Covex](https://github.com/CovexStudio/Covex).
