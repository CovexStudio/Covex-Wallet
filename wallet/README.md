# Wallet surface

Two programs share one keyring.

- `web/` is https://wallet.covex.studio. The encrypted vault lives on that origin, which covex.studio cannot read.
- `extension/` is the browser extension. Same session keyring, same spend code.

Both import `frontend/src/wallet`. That library is the derivation, the encrypted vault, the sighash, and the hosted-wallet protocol. There is one implementation, so the site and the wallet cannot drift apart on a signature.

Build the hosted wallet from `frontend/`:

```bash
npm run build:webwallet
```

A focused copy of this surface is also published as [Covex-Wallet](https://github.com/CovexStudio/Covex-Wallet).
