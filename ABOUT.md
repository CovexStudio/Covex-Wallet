# About Covex Wallet

Covex Wallet is the key for Covex, and it is a Kaspa wallet in its own right. You can open it, hold KAS, and send, without a Covex page in front of you. When a covenant page asks for a signature, the request comes here, you review it, and the signature is made on this device.

The vault is encrypted with a passphrase you choose. The device can remember up to eight named wallets. Only one is unlocked. Switching locks the one that was open. Seeds are not stored in the roster in the clear.

The wallet has its own website, [wallet.covex.studio](https://wallet.covex.studio), because browsers isolate storage by origin. The studio at covex.studio cannot read this vault. That split is the point of a second host, not an extra product brand.

## Kaspa

Signatures from this wallet are Kaspa signatures. The network is proof of work, ordered by GHOSTDAG, at ten blocks a second since May 2025. Covenant spends became valid with Toccata in June 2026. The wallet signs. The node decides. Covex does not co-sign and cannot move the coin if you do not.

If both Covex sites are down, the coins are still on Kaspa. The recovery file in [covex-recovery](https://github.com/CovexStudio/covex-recovery) builds a spend from the script and the key, and you broadcast it yourself.

## Read the code

Start with `frontend/src/wallet/core/` for the key and the transaction, `wallet/web/` for the page people use, and `wallet/extension/` for the extension. The studio that publishes covenant pages is [Covex](https://github.com/CovexStudio/Covex).
