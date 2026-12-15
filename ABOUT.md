# About Covex Wallet

Covex Wallet holds the key. You can open it, hold KAS, and send, without a Covex page in front of you. When a page asks for a signature, the request comes here, you review the exact spend, and the signature is made on this device.

The vault is encrypted with a passphrase you choose. The device can remember up to eight named wallets. Only one is unlocked. Switching locks the one that was open. Seeds are not stored in the roster in the clear.

The wallet has its own website, [wallet.covex.studio](https://wallet.covex.studio), because browsers isolate storage by origin. The studio at covex.studio cannot read this vault.

The wallet signs. The node decides. Covex does not co-sign. If both sites are down, the coins are still on Kaspa. The recovery file in [covex-recovery](https://github.com/CovexStudio/covex-recovery) builds a spend from the script and the key, and you broadcast it yourself.

## Read the code

Start with `frontend/src/wallet/core/` for the key and the transaction, `wallet/web/` for the page people use, and `wallet/extension/` for the extension. The studio that publishes the pages is [Covex](https://github.com/CovexStudio/Covex).
