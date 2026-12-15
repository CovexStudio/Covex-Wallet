// Run after both extension builds. Keep the Firefox package in sync with Chrome's
// provider surface while verifying Android-only background and privacy settings.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const readJson = (file) => JSON.parse(readFileSync(path.join(here, file), 'utf8'));
const chrome = readJson('manifest.json');
const firefox = readJson('manifest.firefox-android.json');
const builtChrome = readJson('dist/manifest.json');
const builtFirefox = readJson('dist-firefox-android/manifest.json');

assert.deepEqual(builtChrome, chrome, 'Chrome package manifest changed');
assert.deepEqual(builtFirefox, firefox, 'Firefox package manifest changed');
for (const key of ['manifest_version', 'name', 'version', 'permissions',
  'host_permissions', 'action', 'content_scripts']) {
  assert.deepEqual(firefox[key], chrome[key], `${key} differs between browser packages`);
}
assert.deepEqual(chrome.background, { service_worker: 'background.js' });
assert.deepEqual(firefox.background, { scripts: ['background.js'], persistent: false });
assert.equal(firefox.content_scripts[1].world, 'MAIN');
assert.ok(Number.parseInt(firefox.browser_specific_settings.gecko.strict_min_version, 10) >= 128);
assert.ok(Number.parseInt(firefox.browser_specific_settings.gecko_android.strict_min_version, 10) >= 142);
assert.deepEqual(firefox.browser_specific_settings.gecko.data_collection_permissions.required,
  ['financialAndPaymentInfo']);
assert.match(readFileSync(path.join(here, 'popup/popup.html'), 'utf8'),
  /<meta name="viewport" content="width=device-width, initial-scale=1">/);

for (const target of ['dist', 'dist-firefox-android']) {
  for (const file of ['background.js', 'content.js', 'inject.js', 'popup.js',
    'popup.html', 'popup.css', 'manifest.json']) {
    assert.ok(statSync(path.join(here, target, file)).size > 0,
      `${target}/${file} missing or empty`);
  }
}
console.log('Chrome and Firefox Android extension package parity: PASS');
