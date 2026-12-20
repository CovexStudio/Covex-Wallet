# Firefox Android extension candidate

The Firefox Android build provides the injected `window.covex` interface through a Manifest V3 event page, a `MAIN`-world provider and an isolated relay. It uses a separate package from the desktop Chrome extension. Browsers without a compatible add-on can use the [hosted wallet](../web/).

After [installing the shared tooling and checking parity](../../README.md#build-and-test), run from the **Covex** repository root.

```sh
node wallet/extension/build.mjs
node wallet/extension/build.mjs --target firefox-android
node wallet/extension/verify-firefox-android.mjs
```

The generated Firefox directory is `wallet/extension/dist-firefox-android/`. Its manifest has a stable Gecko ID and `gecko_android.strict_min_version` of 142.0. Firefox 128 introduced manifest `MAIN`-world content scripts; the higher minimum also ensures Firefox Android's built-in data-transmission consent is present. The manifest conservatively declares required financial/payment data transmission because balance lookups and transaction broadcasts send wallet addresses and transaction data to `api.kaspa.org`. The wallet seed and passphrase stay local. Review this disclosure and the privacy policy before any AMO submission.

For an Android device/emulator, Mozilla's test path is `web-ext lint --source-dir wallet/extension/dist-firefox-android`, followed by `web-ext run -t firefox-android --source-dir wallet/extension/dist-firefox-android --adb-device <device-id> --firefox-apk org.mozilla.firefox`. Test fresh create/restore, lock/unlock, `window.covex` detection on covex.studio, connect/approve, refresh/reconnect, message and covenant transaction signing, rejection, and return to the site. Firefox Android displays extension popups in a tab; the background script also opens its bundled popup page as a tab if `action.openPopup()` rejects. Chromium extension browser tests cover the approval UI and reviewed signing without broadcasting to a live node; Firefox Android still needs an AMO-signed installation and physical Android run before mobile extension support can be claimed complete. An extension cannot be assumed available in mobile browsers that do not support add-ons.

References: [Mozilla's Android development guide](https://extensionworkshop.com/documentation/develop/developing-extensions-for-firefox-for-android/), [background manifest support](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background), [Firefox 128 `MAIN` world](https://blog.mozilla.org/addons/2024/07/10/manifest-v3-updates-landed-in-firefox-128/), [Firefox data-transmission consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/).
