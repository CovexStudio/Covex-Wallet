// kasSigner.js - the ONE in-browser Kaspa signer bootstrap ("the KAS signer").
//
// WHY THIS FILE EXISTS (the __wbindgen_add_to_stack_pointer outage, 2026-08-12): the
// @onekeyfe/kaspa-wasm package is a wasm-bindgen "--target web" build, so EVERY export
// (Transaction, PrivateKey, createInputSignature,...) is dead until the wasm binary has
// been instantiated. (This list used to name verifyInputSignature. That export does not
// exist in this package at all, which is a separate bug the wallet money paths hit; see
// redeemer/verifySchnorr.js. Naming a function the package does not have, in the file that
// documents the package, is how that assumption survived as long as it did.) Before this file, only WalletContext's dev-wallet path initialized it;
// walletSigner.js (wallet-extension deploy/spend), covenantRedeemer.js (spend rebuild) and
// Recover.jsx (recovery key derivation) each did a bare `import('@onekeyfe/kaspa-wasm')`
// and immediately constructed wasm classes. A user who connected a wallet EXTENSION
// (KasWare / Kastle / OKX) without ever touching the dev-wallet path therefore crashed
// with "Cannot read properties of undefined (reading '__wbindgen_add_to_stack_pointer')"
// on the FIRST deploy click - the wasm-bindgen glue's internal `wasm` instance was still
// undefined. Every wasm consumer now routes through this module, so there is exactly one
// initialization and it always happens before any class is touched.
//
// HOW INIT WORKS (moved verbatim from WalletContext.loadKaspaWasm): initSync needs a
// compiled WebAssembly module directly. This is the ONLY working init path in a Vite
// browser bundle: default()/__wbg_init internally does require("./kaspa_bg.wasm.js") (a
// CJS require that fails in the browser), AND that 15.3MB glue is aliased to an empty stub
// in vite.config.js to kill the double-ship of the wasm. So we fetch the `?url` binary,
// compile it, and initSync the module - never default(). Both imports stay DYNAMIC so the
// ~15.5MB vendor-kaspa-wasm chunk never enters the eager entry graph (pinned by
// components/__tests__/WalletContext.lazyKaspaWasm.test.js).

let _wasmModule = null; // the initialized module namespace (set on success only)
let _wasmInitPromise = null; // in-flight init, so concurrent callers share one fetch
let _lastLoadError = null; // honest reason the last attempt failed (for requireKaspaWasm)

async function initModule() {
  const mod = await import('@onekeyfe/kaspa-wasm');
  // (1) Already initialized by another consumer? (The kasflow bridge's static import can
  //     init the wasm first in the browser; the wasm-parity tests initSync the REAL module
  // themselves.) Probe by constructing a cheap wasm class: on a live wasm this works,
  //     on an uninitialized one it throws the wbindgen TypeError, and on a test double
  //     without the class the access itself throws (vitest module mocks throw on undefined
  // exports). Any throw means "not proven usable": fall through to explicit init.
  try {
    const probe = new mod.ScriptBuilder();
    if (probe && typeof probe.free === 'function') probe.free();
    return mod;
  } catch { /* not initialized yet (or a mock without ScriptBuilder): init below */ }
  // (2) A module with NEITHER init hook cannot be (and needs no) explicit init: vitest
  //     factory mocks (plain objects, no wasm at all) and a bundler-target wasm-bindgen
  //     build that auto-instantiates on import. Property access is try-guarded because
  //     vitest module mocks THROW on exports the factory did not define.
  let initSync;
  let initAsync;
  try { initSync = typeof mod.initSync === 'function' ? mod.initSync : null; } catch { initSync = null; }
  try { initAsync = typeof mod.default === 'function' ? mod.default : null; } catch { initAsync = null; }
  if (!initSync && !initAsync) return mod;

  // (3) The web-target build we ship: fetch the binary and compile it.
  const urlMod = await import('@onekeyfe/kaspa-wasm/kaspa_bg.wasm.bin?url');
  const wasmBinaryUrl = urlMod?.default || null;
  if (!wasmBinaryUrl) throw new Error('kaspa-wasm binary URL unavailable');
  const resp = await fetch(wasmBinaryUrl);
  if (!resp.ok) throw new Error(`kaspa-wasm binary fetch failed: ${resp.status}`);
  const bytes = await resp.arrayBuffer();
  const compiled = await WebAssembly.compile(bytes);

  // (4) INSTANTIATE ASYNCHRONOUSLY, AND THAT ORDER IS NOT A PREFERENCE.
  //
  // initSync ends in `new WebAssembly.Instance(...)`, and Chrome refuses a
  // main-thread synchronous instantiation once the module is over 8 MB. This wasm
  // is about 11.5 MB, so initSync ALWAYS threw here:
  //
  //   "WebAssembly.Instance is disallowed on the main thread, if the buffer size
  // is larger than 8MB. Use WebAssembly.instantiate..."
  //
  // which surfaced to users as "the in-browser Kaspa signer failed to initialize"
  // on every single deploy. The async default() path is the supported answer; it
  // works because vite-plugin-kaspa-wasm-browser restores wasm-bindgen's own
  // browser loader in the vendored glue (the published one uses a CommonJS require
  // and discards its argument). initSync stays as the fallback for a small build
  // or an engine without the ceiling, so neither path is assumed.
  if (initAsync) {
    await initAsync({ module_or_path: compiled });
    return mod;
  }
  initSync(compiled);
  return mod;
}

/**
 * Load AND initialize the kaspa-wasm module. Memoized: the binary is fetched and
 * instantiated at most once per page, and concurrent callers share the in-flight attempt.
 *
 * CONTRACT (pinned by DevWalletModal.wasmError.fix.test.js and walletProviderCore's
 * wasmLoadOutcome): RESOLVES null on failure, never rejects, and clears its cached promise
 * on failure so the next call retries for real (the modal's "Retry loading WASM" action).
 *
 * @returns {Promise<object|null>} the READY module namespace, or null when it failed
 */
export async function loadKaspaWasm() {
  if (_wasmModule) return _wasmModule;
  if (_wasmInitPromise) return _wasmInitPromise;
  _wasmInitPromise = (async () => {
    try {
      const mod = await initModule();
      _wasmModule = mod;
      _lastLoadError = null;
      return mod;
    } catch (e) {
      _lastLoadError = e && e.message ? e.message : String(e);
      _wasmInitPromise = null; // retry is real: the next call re-attempts the whole init
      return null;
    }
  })();
  return _wasmInitPromise;
}

/**
 * The MONEY-PATH variant: same loader, but a failure THROWS an honest, user-renderable
 * error (including the recorded reason) instead of resolving null. Signing code must use
 * this so a broken wasm load surfaces as "the signer failed to initialize" rather than as
 * undefined-property gibberish from an uninitialized wasm-bindgen module.
 *
 * @returns {Promise<object>} the READY module namespace
 * @throws when the wasm could not be loaded/initialized
 */
export async function requireKaspaWasm() {
  const wasm = await loadKaspaWasm();
  if (!wasm) {
    throw new Error(
      'The in-browser Kaspa signer failed to initialize'
      + (_lastLoadError ? ` (${_lastLoadError})` : '')
      + '. Reload the page and try again; nothing was signed or sent.',
    );
  }
  return wasm;
}
