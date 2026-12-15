// pack.mjs - build the extension and zip dist/ into a store-ready artifact.
//
// Run from frontend/: `npm run pack:extension`. Produces
// wallet/extension/covex-wallet-<version>.zip (version from manifest.json). The zip is
// gitignored - it is a build artifact. Submission stays owner-only (store/SUBMIT-CHECKLIST.md).
//
// Uses the platform's own zip so no new dependency enters the tree: PowerShell's
// Compress-Archive on Windows, the `zip` CLI elsewhere. The dist is rebuilt first so the
// package can never lag the source.

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, 'dist');
const manifest = JSON.parse(readFileSync(path.join(HERE, 'manifest.json'), 'utf8'));
const zipPath = path.join(HERE, `covex-wallet-${manifest.version}.zip`);

// 1. Rebuild the extension so the zip matches source exactly.
execFileSync(process.execPath, [path.join(HERE, 'build.mjs')], { stdio: 'inherit' });
if (!existsSync(DIST)) {
  console.error('pack: dist/ was not produced by the build; aborting.');
  process.exit(1);
}

// 2. Zip the CONTENTS of dist (so the archive root is the extension, not a dist/ folder,
//    which is what the store expects when it unpacks).
rmSync(zipPath, { force: true });
if (process.platform === 'win32') {
  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${path.join(DIST, '*')}' -DestinationPath '${zipPath}' -Force`],
    { stdio: 'inherit' },
  );
} else {
  execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: DIST, stdio: 'inherit' });
}

console.log(`packed ${zipPath}`);
console.log('This is a build artifact (gitignored). Submission is owner-only: see store/SUBMIT-CHECKLIST.md');
