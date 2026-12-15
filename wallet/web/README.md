# Covex Wallet - web app (wallet.covex.studio)

The browser-native Covex Wallet, served from its own subdomain. It reuses the exact
tested wallet core and session state machine as the browser extension - `createSessionKeyring`
is storage-agnostic, so here it runs directly in the page over a `localStorage` adapter, and the
send/redeem logic is the same code the engine oracles grade. It is both the user's wallet page
and the dapp connection surface described below.

## What it is for

Two things, from one page and one build:

1. **A wallet.** Create or restore a key, log in and log out, hold and send KAS, and redeem a
   covenant natively. This page is the wallet. You do not need covex.studio open to use it.
   This device can remember up to eight named wallets. Each one is its own argon2id+AES-GCM
   vault with its own passphrase. Only one is unlocked at a time; switching logs you out of
   the one that was open. Seeds never sit in the roster in plaintext.
2. **The connectable wallet for https sites you approve.** covex.studio is pre-listed. Any
   other https origin may ask this page to connect. The exact origin is shown on this page
   and nothing is shared until you click Connect. Every later spend and signature is approved
   here by you. HTTP callers are refused. A user who visits the wallet directly does not see
   the dapp request surface until a site actually talks to this window.

The protocol, the boundary, and the signing are graded:
`frontend/src/wallet/hosted/__tests__/` (protocol, both sides, and the two halves wired to each
other), `frontend/src/wallet/ext/__tests__/signPskt.test.js` (a signature this wallet makes,
verified against the digest the SITE recomputes for itself), and `frontend/e2e/hosted/`
(real Chromium, two origins, a real popup).

## Why its own subdomain (not on covex.studio)

Browsers isolate storage by ORIGIN. On `wallet.covex.studio`, the wallet's encrypted vault lives
in storage the main `covex.studio` site cannot read - so a bug or compromise on the explorer /
marketing side cannot reach the keys. A key-holding app belongs on its own origin. It also makes
the installable PWA scope to just the wallet.

## Build

From `frontend/`:

```bash
npm run build:webwallet
```

Bundles `app.js` self-contained (rolldown; the kaspa-wasm path is stubbed - the core is pure JS
and never calls it) and copies the static shell into `wallet/web/dist/`. The build refuses to emit
if any URL string literal other than the read-only Kaspa API or the explorer link-out appears in
the bundle. `dist/` is a build artifact (gitignored).

## How it reaches production

The wallet is built and shipped BY THE AUTODEPLOY, from the same commit as the site. There is no
separate wallet deploy and no manual copy step:

1. `deploy/server/covex-autodeploy.sh` runs `npm run build:webwallet` alongside `npm run build`
   and copies the result to `frontend/dist/_wallet`, so it travels inside the ordinary frontend
   bundle.
2. `deploy/install-frontend.sh` swaps the single `/var/www/covex` release, which includes that
   release's `_wallet/`. The stable wallet root `/opt/covex-wallet/web/dist` points at
   `/var/www/covex/_wallet`, so the wallet moves forward and rolls back with the site.

This is deliberate rather than tidy-minded. The site and the wallet speak ONE postMessage
protocol across two origins; if they could ship independently, the site could open a wallet that
does not answer the protocol version it is being spoken to. Building both from one commit makes
that skew impossible.

### The one thing the autodeploy cannot do for you

`wallet.covex.studio` has its own nginx server block and its own TLS certificate, both created on
the box before this automation existed. `install-frontend.sh` cannot see whether the path it
publishes to is the one that block actually serves, and it will never fail a site deploy over the
wallet. So after the first deploy that carries `_wallet/`, check one thing:

```bash
grep -R -A3 'wallet.covex.studio' /etc/nginx/sites-enabled/
```

If that block's `root` is not `/opt/covex-wallet/web/dist`, do one of:

- point it there (`root /opt/covex-wallet/web/dist;` then `nginx -t && systemctl reload nginx`), or
- set `COVEX_WALLET_ROOT` to whatever root it does use in `/etc/covex/autodeploy.env`.

The installer log says which case it hit on every deploy - look for `hosted wallet published:`
(it worked) or a `NOTE:` line naming the reason it did not.

## Install as a desktop app

Once live over HTTPS, visiting `wallet.covex.studio` in Chrome/Edge shows an "install" control
(address-bar icon or menu). Installing gives Covex Wallet its own window and icon - the desktop
app, no Tauri, no download.

## Honest status

- The wallet core (derivation, keyring, send, covenant redeem) is the same code proven by the
  vitest suite AND driven through create/unlock/send in real Chromium by the extension e2e.
- The connect path is driven end to end in real Chromium across two origins by
  `npm run test:e2e:hosted`: the popup opens, a wallet is created in it, and the site receives
  the address that wallet derived.
- Covenant signing is implemented (`frontend/src/wallet/ext/signPskt.js`) and its signatures are
  verified against the site's own independently recomputed digests, for both a redeem (one P2SH
  input) and a deploy (every input). What is NOT claimed: no covenant signed by this wallet has
  been watched reaching mainnet yet. The site re-verifies every signature before broadcasting, so
  the residual is a refusal rather than a bad transaction.
