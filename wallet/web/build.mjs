// build.mjs - bundle the web wallet into wallet/web/dist/ (a static site).
//
// Run from frontend/: `npm run build:webwallet`. Bundles app.js into one self-contained file
// and copies the static shell. Uses rolldown (vite's own bundler; no new dependency) and the
// same kaspa-wasm stub the extension build uses - the wallet core is pure JS and never calls
// the wasm, so it is replaced with a throw-on-use module rather than shipping 15MB of dead wasm.

import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Release comparisons supply the same Unix timestamp to both builds.
// Reject invalid metadata before touching an existing output directory.
const epoch = process.env.SOURCE_DATE_EPOCH;
if (epoch !== undefined && (!/^\d+$/.test(epoch) || Number(epoch) > 8640000000000)) {
  throw new Error('SOURCE_DATE_EPOCH must be a non-negative Unix timestamp in seconds.');
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, 'dist');
const args = process.argv.slice(2);
const preview = args.length === 1 && args[0] === '--preview';
if (args.length && !preview) throw new Error('Usage: node wallet/web/build.mjs [--preview]');
const root = path.resolve(HERE, '../..');
const canonical = path.join(root, 'frontend/scripts/generate-release.mjs');
const site = existsSync(canonical) ? root : path.resolve(root, '../Covex');
const frontend = path.join(site,'frontend');
const identityScript = path.join(frontend, 'scripts/generate-release.mjs');
const protocolSource = readFileSync(path.join(root,'frontend/src/wallet/hosted/protocol.js'), 'utf8');
const protocolMatch = protocolSource.match(/export const HOSTED_VERSION\s*=\s*(\d+)\s*;/);
if (!protocolMatch) throw new Error('Could not read HOSTED_VERSION from the shared protocol.');
const protocolVersion = Number(protocolMatch[1]);

// Standalone source snapshots can make local previews. A release must have
// both clean checkouts and the exact same provenance gate as the site.
let getIdentity;
if (preview && !existsSync(canonical)) {
  getIdentity = () => ({commit:null,wallet_commit:null,release:false,dirty:true});
} else {
  if (root !== site && path.resolve(site,'../Covex-Wallet') !== root) {
    throw new Error('COVEX_WALLET_COMMIT_SHA requires the paired Covex-Wallet checkout.');
  }
  if (!existsSync(identityScript)) throw new Error('COVEX_COMMIT_SHA requires the paired Covex checkout.');
  const { releaseIdentity } = await import(pathToFileURL(identityScript));
  getIdentity = () => releaseIdentity(frontend, {preview});
}
const identity = {...getIdentity(), protocol_version: protocolVersion};
if (!preview) {
  execFileSync(process.execPath,['scripts/check-wallet-parity.mjs','--candidate'],{cwd:frontend,stdio:'inherit'});
}
const {commit, wallet_commit:walletCommit} = identity;
const builtAt = (epoch === undefined ? new Date() : new Date(Number(epoch) * 1000)).toISOString();
const require = createRequire(path.join(HERE, '../../frontend/package.json'));
const { rolldown } = await import(new URL('file:///' + require.resolve('rolldown').replace(/\\/g, '/')).href);

const wasmStub = {
  name: 'covex-wasm-stub',
  resolveId(id) { return id.includes('@onekeyfe/kaspa-wasm') ? '\0covex-wasm-stub' : null; },
  load(id) {
    if (id === '\0covex-wasm-stub') {
      return 'const refuse = () => { throw new Error("kaspa-wasm is not bundled in the Covex Wallet web app"); };\n'
        + 'export default refuse;\nexport const initSync = refuse;\n';
    }
    return null;
  },
};

rmSync(DIST, { recursive: true, force: true });
mkdirSync(path.join(DIST, 'icons'), { recursive: true });

const b = await rolldown({
  input: path.join(HERE, 'app.js'),
  platform: 'browser',
  transform: {define: {'globalThis.__COVEX_WALLET_IDENTITY__': JSON.stringify(identity)}},
  plugins: [wasmStub],
});
await b.write({ format: 'es', file: path.join(DIST, 'app.js'), minify: false, inlineDynamicImports: true });
await b.close();

for (const f of ['index.html', 'style.css', 'manifest.webmanifest', 'sw.js']) {
  cpSync(path.join(HERE, f), path.join(DIST, f));
}

// STAMP THE SERVICE WORKER'S CACHE NAME. The shell cache is only ever purged by the activate
// handler deleting caches whose key is not the current one, so a cache name that never changes
// is a cache that is never purged - which is precisely the bug this replaces (see the header of
// sw.js). The stamp is the content hash of everything the shell actually serves, so it changes
// exactly when the shell changes and not on every rebuild of identical bytes: a deploy that
// alters nothing does not force every client to refetch.
const shellFiles = ['index.html', 'style.css', 'app.js', 'manifest.webmanifest'];
const sha = file => createHash('sha256').update(readFileSync(path.join(DIST, file))).digest('hex');
const digest = files => createHash('sha256').update(files.map(file => `${sha(file)}  ${file}\n`).join('')).digest('hex');
// Include worker source in the generation key. A change to caching rules alone
// must invalidate cached generations and any live signing context.
const stamp = digest([...shellFiles, 'sw.js']).slice(0,12);
const swPath = path.join(DIST, 'sw.js');
const swSrc = readFileSync(swPath, 'utf8');
if (!swSrc.includes('__COVEX_WALLET_BUILD__')) {
  console.error('REFUSING TO BUILD: sw.js carries no __COVEX_WALLET_BUILD__ placeholder, so its');
  console.error('cache name would be fixed and the shell could never be purged. See sw.js.');
  process.exit(1);
}
writeFileSync(swPath, swSrc.replace('__COVEX_WALLET_BUILD__', stamp));

// VERSION THE ASSET URLS WITH THE SAME STAMP. This is what actually protects users behind a
// caching CDN, and it was learned the expensive way: the edge cached app.js with no version in
// its URL, a publish replaced the file at the origin, and browsers kept executing the CACHED old
// bundle against the NEW index.html - which crashed at load, and only for real users, because
// every verification fetch used a cache-busting query the product itself did not. index.html and
// sw.js are served no-cache by the origin, so they are always fresh; with the stamp in the asset
// URLs, a fresh shell can only ever load assets the edge has never seen before.
const INDEX = path.join(DIST, 'index.html');
writeFileSync(INDEX, readFileSync(INDEX, 'utf8')
  .replace('href="style.css"', `href="style.css?v=${stamp}"`)
  .replace('src="app.js"', `src="app.js?v=${stamp}"`));
// Both quote styles: the source says 'sw.js' but rolldown re-quotes string literals, so pinning
// one style here is how the replacement silently misses. (It did: the first build shipped an
// unversioned register("sw.js") because this targeted the single-quoted form only.)
const APP = path.join(DIST, 'app.js');
writeFileSync(APP, readFileSync(APP, 'utf8')
  .replaceAll('__COVEX_WALLET_SHELL__', stamp)
  .replace(/register\((["'])sw\.js\1\)/, `register("sw.js?v=${stamp}")`));
// The service worker prewarms its shell cache; those fetches must name the same versioned URLs
// or the prewarm would happily cache a stale edge copy next to the fresh page.
writeFileSync(swPath, readFileSync(swPath, 'utf8')
  .replace("'./app.js',", `'./app.js?v=${stamp}',`)
  .replace("'./style.css',", `'./style.css?v=${stamp}',`));

// Refuse to emit a shell that still references an unversioned asset: that is the exact shape
// that poisoned production, so it is a build failure, not a style preference.
const outIndex = readFileSync(INDEX, 'utf8');
if (outIndex.includes('href="style.css"') || outIndex.includes('src="app.js"')) {
  console.error('REFUSING TO BUILD: index.html still references an unversioned shell asset.');
  process.exit(1);
}
if (/register\((["'])sw\.js\1\)/.test(readFileSync(APP, 'utf8'))) {
  console.error('REFUSING TO BUILD: app.js still registers an unversioned sw.js.');
  process.exit(1);
}
console.log(`service worker + asset urls stamped ${stamp}`);
cpSync(path.join(HERE, 'icons'), path.join(DIST, 'icons'), { recursive: true });
// Self-hosted type (Inter, JetBrains Mono; SIL OFL). Served same-origin under font-src 'self'.
if (existsSync(path.join(HERE, 'fonts'))) cpSync(path.join(HERE, 'fonts'), path.join(DIST, 'fonts'), { recursive: true });

// Zero-remote-code audit, same rule as the extension: no URL string literal in the bundle
// except the read-only Kaspa API and the explorer link-out.
// The site origins are allowed here for ONE reason: connect.js carries the dapp allowlist, and
// an allowlist is the opposite of remote code - it is the list of origins this wallet will
// answer, and the bundle MUST contain it to enforce it. The guard still refuses any other host,
// so the property it actually protects (nothing here can load or call an unexpected URL) holds.
const ALLOWED = [
  'https://api.kaspa.org',
  'https://kaspa.stream',
  'https://covex.studio',
  'https://www.covex.studio',
  'http://localhost:5173',
  'http://localhost:4173',
  // Namespace identifier emitted by the local SVG QR renderer. Browsers never fetch it.
  'http://www.w3.org/2000/svg',
];
const src = readFileSync(path.join(DIST, 'app.js'), 'utf8');
const bad = [...src.matchAll(/["'`](https?:\/\/[^\s"'`]+)/g)].map((m) => m[1]).filter((u) => !ALLOWED.some((a) => (u === a || u.startsWith(a + '/'))));
if (bad.length > 0) {
  console.error(`REFUSING TO BUILD: app.js carries unexpected URL string literals:\n  ${bad.join('\n  ')}`);
  process.exit(1);
}

if (!existsSync(path.join(DIST, 'index.html'))) { console.error('build: dist/index.html missing'); process.exit(1); }
if (src.includes('__COVEX_WALLET_IDENTITY__') || src.includes('__COVEX_WALLET_SHELL__') ||
    !src.includes('sw.js?v=' + stamp) || !src.includes(stamp)) {
  throw new Error('Wallet bundle is missing the compiled release identity.');
}
if (JSON.stringify({...getIdentity(),protocol_version:protocolVersion}) !== JSON.stringify(identity)) {
  throw new Error('Checkout changed during the wallet build. Start a fresh build.');
}
writeFileSync(path.join(DIST, 'build-info.json'), `${JSON.stringify({
  ...identity, builtAt, shell_hash:stamp, shell_sha256:digest(shellFiles), worker_sha256:sha('sw.js'),
})}\n`);
writeFileSync(path.join(DIST, 'BUILD.txt'), `Covex Wallet web app\n${builtAt}\nRelease: ${identity.release}\nCommit: ${commit}\nWallet commit: ${walletCommit}\nProtocol: ${protocolVersion}\nStatic wallet app. Network requests can use the configured relay and public Kaspa API.\n`);
console.log('web wallet built into wallet/web/dist');
