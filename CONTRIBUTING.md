# Contributing to Covex Wallet

Describe the affected transport, operating system, browser, expected approval and observed result. Use synthetic data. Remove all wallet addresses, account identifiers, signing material and sensitive screenshots from public reports.

## Responsible disclosure

Report suspected vulnerabilities privately to the maintainers before sharing details publicly. If a private reporting channel is unavailable, request one without disclosing the issue. Include the affected build, browser, transport and a minimal reproduction using disposable identities. Never send a real signature, key, phrase or vault.

## Test a change

1. Follow [Build and test](README.md#build-and-test) with sibling checkouts. Compare the runtime paths before changing either copy. The harness resolves imports from the Covex checkout.
2. Make corresponding source changes in both projects and review their diffs. The parity command compares tracked runtime files, so confirm new files are included in both projects before relying on its result.
3. Add a regression test that fails on the previous behavior. For signing work, include decline, timeout, account change and altered transaction cases. Use fresh test identities and a local relay fixture.
4. Run both builds and the [browser review harness](README.md#release-verification). Check keyboard focus, touch targets, consent, landscape scrolling and return to the requesting tab.
5. Report which engines ran, whether devices were physical or emulated and which release revisions were tested. Document any protocol change or limits in the [integration guide](docs/index.md).

Do not log recovery words, vault contents or authorization responses. Approval must remain explicit and bound to the reviewed account and transaction. A refused operation must never trigger a second signing method.

[Source and artwork guide](https://github.com/CovexStudio/Covex/blob/main/docs/guide-artwork.md)&emsp;[MIT license](LICENSE)
