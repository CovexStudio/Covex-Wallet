// build.mjs - bundle the Covex Wallet extension for Chrome or Firefox Android.
//
// Run from frontend/ (where the dependencies live): `npm run build:extension`
// or `node ../wallet/extension/build.mjs --target firefox-android`.
// Every bundle is a self-contained IIFE: MV3 content scripts must be classic scripts,
// and one uniform format keeps the zero-remote-code property trivially auditable - the
// dist folder is the whole extension, no imports left to resolve at runtime.

import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

// Release comparisons supply the same Unix timestamp to both builds.
// Reject invalid metadata before touching an existing output directory.
const epoch = process.env.SOURCE_DATE_EPOCH;
if (epoch !== undefined && (!/^\d+$/.test(epoch) || Number(epoch) > 8640000000000)) {
  throw new Error('SOURCE_DATE_EPOCH must be a non-negative Unix timestamp in seconds.');
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The bundler is rolldown - the one vite 8 itself uses, so no new dependency enters the
// tree for the extension build. It lives in frontend/node_modules; this file lives
// outside that tree, so resolution is pinned to frontend explicitly rather than hoped for.
const require = createRequire(path.join(HERE, '../../frontend/package.json'));
const { rolldown } = await import(
  new URL('file:///' + require.resolve('rolldown').replace(/\\/g, '/')).href
);
const targetFlag = process.argv.indexOf('--target');
const TARGET = targetFlag < 0 ? 'chrome' : process.argv[targetFlag + 1];
if (!['chrome', 'firefox-android'].includes(TARGET) ||
    (targetFlag < 0 && process.argv.length !== 2) ||
    (targetFlag >= 0 && (targetFlag !== 2 || process.argv.length !== 4))) {
  throw new Error('Usage: node build.mjs [--target chrome|firefox-android]');
}
const DIST = path.join(HERE, TARGET === 'chrome' ? 'dist' : 'dist-firefox-android');
const manifestName = TARGET === 'chrome' ? 'manifest.json' : 'manifest.firefox-android.json';

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

// The site's sighash helpers sit next to covenantRedeemer.js, which statically imports
// kasSigner.js, which imports the wasm binary via a Vite-only `?url` specifier. Nothing
// in the WALLET graph ever CALLS that path (kasSigner is wasm-free until invoked; the
// wallet's own sweep test pins that no wallet production file imports the wasm), so the
// extension build replaces the whole wasm package with a stub that THROWS on use -
// fail-closed, loud, and it keeps the 15MB wasm out of a bundle that must carry zero
// dead weight past store review.
const wasmStub = {
  name: 'covex-wasm-stub',
  resolveId(id) {
    if (id.includes('@onekeyfe/kaspa-wasm')) return '\0covex-wasm-stub';
    return null;
  },
  load(id) {
    if (id === '\0covex-wasm-stub') {
      return 'const refuse = () => { throw new Error("kaspa-wasm is not bundled in the Covex Wallet extension"); };\n'
        + 'export default refuse;\nexport const initSync = refuse;\n';
    }
    return null;
  },
};

async function bundle(input, outfile) {
  const b = await rolldown({
    input: path.join(HERE, input),
    platform: 'browser',
    plugins: [wasmStub],
    // Extension IIFEs have no module loader. The imported app helpers only use
    // import.meta to probe Vite env values, which are intentionally absent here.
    transform: { define: { 'import.meta': '{}' } },
  });
  // IIFE: MV3 content scripts must be classic scripts, and one uniform format keeps the
  // zero-remote-code audit below trivially true for every executable file. Dynamic
  // imports (kasSigner's lazy wasm load, now stubbed) inline rather than split.
  await b.write({ format: 'iife', file: path.join(DIST, outfile), minify: false, codeSplitting: false });
  await b.close();
}

await bundle('src/background.js', 'background.js');
await bundle('src/content.js', 'content.js');
await bundle('src/inject.js', 'inject.js');
await bundle('popup/popup.js', 'popup.js');

cpSync(path.join(HERE, manifestName), path.join(DIST, 'manifest.json'));
cpSync(path.join(HERE, 'popup/popup.html'), path.join(DIST, 'popup.html'));
cpSync(path.join(HERE, 'popup/popup.css'), path.join(DIST, 'popup.css'));
// The popup header shows the wordmark, and the toolbar and store need the icon set. Without
// these copies the packaged popup showed a broken image and Chrome fell back to a grey letter.
cpSync(path.join(HERE, 'popup/wordmark.png'), path.join(DIST, 'wordmark.png'));
cpSync(path.join(HERE, 'icons'), path.join(DIST, 'icons'), { recursive: true });

// Zero-remote-code audit, mechanical: no http(s) URL may appear as a STRING LITERAL in
// an executable file except the known read-only API base and the explorer link-out. The
// string-literal restriction is deliberate: a URL the code could ever load is always a
// quoted string, while the unminified bundles carry bare doc-reference URLs in library
// comments (@noble cites the BIP340 paper), which load nothing and stay welcome.
const ALLOWED = ['https://api.kaspa.org', 'https://kaspa.stream'];
for (const f of ['background.js', 'content.js', 'inject.js', 'popup.js']) {
  const src = readFileSync(path.join(DIST, f), 'utf8');
  const urls = [...src.matchAll(/["'`](https?:\/\/[^\s"'`]+)/g)].map((m) => m[1]);
  const bad = urls.filter((u) => !ALLOWED.some((a) => (u === a || u.startsWith(a + '/'))));
  if (bad.length > 0) {
    console.error(`REFUSING TO BUILD: ${f} carries unexpected URL string literals:\n  ${bad.join('\n  ')}`);
    process.exit(1);
  }
}

writeFileSync(path.join(DIST, 'BUILD.txt'),
  `Covex Wallet extension build (${TARGET})\n${(epoch === undefined ? new Date() : new Date(Number(epoch) * 1000)).toISOString()}\nEvery script is a self-contained bundle; nothing loads remotely.\n`);
console.log(`extension built into wallet/extension/${path.basename(DIST)}`);
