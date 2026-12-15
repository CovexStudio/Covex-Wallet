# Covex Wallet - store submission checklist (owner-only)

Submitting to the Chrome Web Store is owner-only: it needs the developer account (a one-time $5,
under covexstudio@gmail.com) and the final publish click. An agent prepares everything up to that
line; the steps below are yours.

Do NOT submit until phase 3 has exited (the live mainnet covenant round in
OWNER-PHASE-3-TUI-ROUND.md), because the listing advertises native covenant redeem, and that claim
is only honest once the on-chain receipt exists. The hostile-critic review before a store release
is mandatory (plan section 5) and is run against the packaged build, not just the source.

## 1. Build and package the store zip

From `frontend/`:

```bash
npm run pack:extension
```

That runs `npm run build:extension` and then zips `wallet/extension/dist/` into
`wallet/extension/covex-wallet-<version>.zip` (the version comes from manifest.json). The zip is
gitignored; it is a build artifact, not source.

Sanity-check the zip before uploading:

- It contains `manifest.json`, `background.js`, `content.js`, `inject.js`, `popup.html`,
  `popup.css`, `popup.js` and nothing else executable.
- Every `.js` in it is a self-contained bundle (the build already refuses to emit a bundle
  carrying an unexpected URL string literal; MV3's CSP forbids remote code regardless).

## 2. Store listing

Paste from `LISTING.md`: name, summary, detailed description, single purpose, per-permission
justifications, the privacy-practices answers, and the privacy policy URL. Pick the category.

Screenshots: capture the popup's create, wallet, and send-preview screens (1280x800 or
640x400). The extension runs headless in the e2e harness; the popup renders at
`chrome-extension://<id>/popup.html` when the unpacked `dist/` is loaded via
chrome://extensions (Developer mode -> Load unpacked).

## 3. Privacy policy

The store will not publish a wallet extension without a privacy policy at a public URL. Host the
reviewed `legal/WALLET-EXTENSION-PRIVACY-DRAFT.md` (after your legal sign-off) and use that URL in
the listing.

## 4. Name check

Sanity-check "Covex Wallet" against existing marks before publishing (plan only-you queue item 5).

## 5. After review

Chrome Web Store review can take days and may come back with requests. Report the reason here and
the loop/agent will address code or copy; the resubmit is yours.

## What is already done for you

- The extension builds to a self-contained, zero-remote-code MV3 bundle (`npm run build:extension`).
- The listing copy, single-purpose statement, permission justifications, and data-use answers are
  written and gate-checked (`LISTING.md`).
- The privacy policy is drafted to match what the extension actually does
  (`legal/WALLET-EXTENSION-PRIVACY-DRAFT.md`), pending your legal sign-off.
- Permissions are already minimal: storage, alarms, one API host. No tabs, no history.
