# Covex Wallet - Chrome Web Store listing copy

The text to paste into the store's listing and privacy forms. Kept in the repo (and under the
gates) so the words that go to the store are version-controlled and honesty-checked, not
retyped from memory. Nothing here is submitted by an agent: submission is owner-only (see
SUBMIT-CHECKLIST.md).

Rule for editing: this file is scanned by the forbidden-names and banned-vocab gates like any
other. Do not name another wallet or product; do not overclaim.

---

## Name

Covex Wallet

## Summary (short, 132 chars max)

Non-custodial Kaspa wallet with first-class covenants: create, import, send, and natively redeem
P2SH covenants. Keys stay on your device.

## Category

Suggested: Developer Tools (the covenant features are developer-oriented). Alternative: a general
wallet/finance category if the store offers a closer fit at submission time.

## Detailed description

Covex Wallet is a non-custodial Kaspa wallet that runs entirely in your browser. Your keys are
generated on your device, encrypted with your passphrase, and never leave it. Covex cannot see
your keys, cannot recover a lost passphrase, and has no server in the wallet's path: the only
outside service the wallet contacts is the public Kaspa network, to read your balance and to
broadcast the transactions you approve.

What it does:

- Create a new wallet or import an existing 12- or 24-word recovery phrase.
- Show your balance and receive address; send Kaspa with the fee shown before you sign.
- Expose a standard wallet interface to Kaspa apps, so a site can request a connection that you
  approve, or decline, in the wallet's own popup. A site sees nothing until you approve, and then
  only your public receive address.
- Natively redeem P2SH covenants. This is the part other wallets do not guarantee: Covex Wallet
  signs a covenant's custom redeem script itself, so you can claim a hashlock or single-signature
  covenant back to your own address, on your own, even if the Covex website is offline.

What it deliberately does not do:

- No custody: the wallet never holds your keys on a server and cannot move your funds.
- No telemetry, no analytics, no advertising, no tracking, no cookies.
- No access to your browsing history or tabs. Its permissions are storage (to keep the encrypted
  vault on your device), alarms (to auto-lock after idle), and read/write access to the public
  Kaspa API (to read balances and broadcast approved transactions).

Mainnet only. Every fee is disclosed on the signing screen before a signature exists. Recovery is
impossible if you lose both your passphrase and your written recovery phrase, and the wallet says
so when you create it - write the phrase down on paper.

## Single purpose (store review requires one sentence)

Covex Wallet is a non-custodial Kaspa wallet for holding, sending, and natively redeeming Kaspa
covenants, with all keys kept encrypted on the user's own device.

## Permission justifications (paste into the store's per-permission fields)

- **storage**: Stores the user's own wallet, encrypted with their passphrase, on their device. No
  data is sent anywhere.
- **alarms**: Runs the idle auto-lock reliably even when the browser suspends the extension's
  background worker, so the wallet does not stay unlocked indefinitely.
- **host access to api.kaspa.org**: Reads the user's balance and spendable coins and broadcasts
  transactions the user has approved. Only public blockchain data is sent, to a public Kaspa node.
- **content script on web pages**: Places the standard wallet interface (window.covex) so Kaspa
  applications can request a connection. It does not read the content of pages.

## Data-use disclosures (the store's "Privacy practices" checkboxes)

- Does the extension collect user data? Answer: it does NOT collect or transmit personal or usage
  data. The only data leaving the device is public blockchain data (an address to look up, a signed
  transaction to broadcast), sent to a public Kaspa node, not to the developer.
- Sale of data: No.
- Use for purposes unrelated to the single purpose: No.
- Use to determine creditworthiness / lending: No.

## Privacy policy URL

Host the extension privacy policy (drafted at legal/WALLET-EXTENSION-PRIVACY-DRAFT.md, pending
owner legal sign-off) at a public URL and put it here, e.g. https://covex.studio/wallet-privacy .

## Homepage / support

- Homepage: https://covex.studio
- Support email: covexstudio@gmail.com
