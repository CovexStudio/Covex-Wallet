# Chrome extension submission checklist

Store submission is an owner action. Keep the packaged extension private until its behavior, listing and disclosures have been reviewed.

## Verify the package

Follow [Build and test](../../../README.md#build-and-test). With the matching dependencies and browser installed, run from `Covex/frontend`.

```sh
npm run test:e2e:extension
npm run pack:extension
```

The [packager](../pack.mjs) rebuilds the Chrome extension and writes a versioned ZIP under `Covex/wallet/extension/`. Check the archive against the intended [manifest](../manifest.json). Review the generated background worker, content relay, injected provider, popup files and icons. Verify that every executable asset is bundled locally.

## Review the installed candidate

- Use disposable identities in a clean browser profile with an isolated submission fixture. Check connection, refusal, expiry, wallet lock, worker interruption and account changes.
- Compare the fee, inputs, recipient, change and signature coverage with the reviewed transaction. Verify returned signatures independently. Inspect recovery from an uncertain response before trying another payment.
- Capture only synthetic or empty screens. Check that the [listing](LISTING.md) claims only capabilities supported by the packaged build. Obtain a separate review for any claim of live transaction support.
- Keep the [Firefox Android candidate](../FIREFOX-ANDROID.md) separate. A Chrome test cannot establish mobile compatibility.

## Before publishing

Have the owner review the product name, support contact, public privacy policy, permissions and data handling. Recheck the store's current submission requirements against the actual candidate. Record the reviewed version, checksum and changes requested during review. Repeat the affected checks before resubmission.
