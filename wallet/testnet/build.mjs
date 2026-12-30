import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const frontend = resolve(here, '../../frontend')
const source = join(frontend, 'src/wallet/testnet')
const deps = join(frontend, 'node_modules')
const require = createRequire(join(frontend, 'package.json'))
const locks = { '@onekeyfe/kaspa-wasm': '1.0.2', '@scure/bip32': '2.3.0', '@scure/bip39': '2.3.0',
  '@noble/hashes': '1.8.0', '@noble/curves': '1.8.1', rolldown: '1.2.2' }
const binary = '97cbf561d387aad9c9f98a7b64645607f05199c3c814386c9f4c06354b9246b3'
const glue = 'c83b5c15eae317518f85de2d57a4200524f5e1c3beff790379108dd253a1ddc6'
const sha = value => createHash('sha256').update(value).digest('hex')

function restrictedSdk() {
  const wasm = readFileSync(join(deps, '@onekeyfe/kaspa-wasm/kaspa_bg.wasm.bin'))
  const js = readFileSync(join(deps, '@onekeyfe/kaspa-wasm/kaspa.js'), 'utf8')
  if (sha(wasm) !== binary || sha(js) !== glue) throw new Error('SDK integrity mismatch.')
  // Browser CSP disallows the Node-only loader and Function constructor.
  // The pinned CommonJS build ignores its input. Keep wasm-bindgen's async
  // setup/finalizer, accepting only checked local bytes. Chromium limits both
  // synchronous compilation and synchronous instantiation on the main thread.
  const call = 'const { instance, module } = await __wbg_load(undefined, imports);'
  if (js.split(call).length !== 2) throw new Error('SDK initialization changed.')
  const text = js
    .replace(call, 'if (!(module_or_path instanceof ArrayBuffer)) throw Error("Local SDK bytes required.");\n' +
      '  const { instance, module } = await WebAssembly.instantiate(module_or_path, imports);')
    .replace('require("./kaspa_bg.wasm.js")', 'unsupportedLoader()')
    .replaceAll('require(getStringFromWasm0(arg0, arg1))', 'unsupportedLoader()')
    .replace('new Function(getStringFromWasm0(arg0, arg1))', 'unsupportedLoader()')
  if (/\b(?:require|eval|new Function)\(/.test(text)) throw new Error('An unreviewed loader remains.')
  const observer = "import { WalletSocket as WebSocket, allowRpc, takeBindings } from './borsh.mjs'; export { allowRpc, takeBindings };\n"
  return { wasm, text: observer + text + '\nfunction unsupportedLoader(){throw new Error("Dynamic loading disabled.")}\n' }
}

export function operatorProfile(env = process.env) {
  const url = 'wss://test-wallet.covex.studio/kaspa/testnet-14/wrpc/json'
  if (env.COVEX_TEST_OPERATOR_TN14 !== '1' || env.COVEX_TEST_OPERATOR_ROUTE !== url)
    throw new Error('Operator build requires explicit Testnet 14 consent and the approved read-only endpoint.')
  const edge = readFileSync(join(here, 'operator/test-wallet.conf.in'))
  const sha256 = sha(edge)
  if (sha256 !== '3c8aff7bb90ab94a26b1fc553affd6281ccb36a873a7ae023ddef6c1fe8fc348' ||
      !edge.includes(' ' + url + '; frame-src') || !edge.includes('location = ' + new URL(url).pathname + ' {'))
    throw new Error('Operator build requires the reviewed edge and CSP.')
  return { operatorUrl: url, operatorMode: 'read-only', edgeSha256: sha256 }
}

export async function build(kind) {
  const operator = kind === 'operator'
  const target = operator ? 'web' : kind
  if (!['web', 'extension'].includes(target)) throw new Error('Unsupported target.')
  if (!operator && ((process.env.COVEX_TEST_OPERATOR_TN14 ?? '0') !== '0' ||
      process.env.COVEX_TEST_OPERATOR_ROUTE !== undefined))
    throw new Error('Use the separate operator build for read-only access.')
  const profile = operator ? operatorProfile() : {}
  for (const [module, expected] of Object.entries(locks)) {
    if (JSON.parse(readFileSync(join(deps, module, 'package.json'), 'utf8')).version !== expected)
      throw new Error('Use the pinned tooling checkout for ' + module)
  }
  const { rolldown } = await import(require.resolve('rolldown'))
  const sdk = restrictedSdk()
  const directory = operator ? join(here, 'operator') : resolve(here, '..', target)
  const dist = join(directory, 'dist')
  const temp = mkdtempSync(join(directory, 'dist-test-'))
  const write = (name, value) => writeFileSync(join(temp, name), value)
  const policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; " +
    "img-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; " +
    "connect-src 'self' https://eric.kaspa.stream https://john.kaspa.red " +
    'wss://*.kaspa.green wss://*.kaspa.stream wss://*.kaspa.red wss://*.kaspa.blue' +
    (operator ? ' ' + profile.operatorUrl : '')
  async function bundle(name, input, format) {
    const b = await rolldown({ input, platform: 'browser', external: ['./sdk.mjs'],
      // Keep region labels relative to this repository even when the pinned
      // dependency directory is linked to a different tooling checkout.
      cwd: resolve(here, '../..'), resolve: { symlinks: false },
      transform: { define: { TEST_OPERATOR_ENABLED: JSON.stringify(operator), WASM_DIGEST: JSON.stringify(binary) } } })
    try {
      await b.write({ format, file: join(temp, name), minify: false, codeSplitting: false })
    } finally { await b.close() }
    const result = readFileSync(join(temp, name), 'utf8')
    if (/https:\/\/(?:api\.kaspa\.org|kaspa\.stream|wallet\.covex\.studio|covex\.studio)(?!\.)|\b(?:eval|new Function)\(/.test(result))
      throw new Error('Unexpected import or network access in ' + name)
  }
  try {
    write('sdk.mjs', sdk.text)
    cpSync(join(source, 'borsh.mjs'), join(temp, 'borsh.mjs'))
    write('kaspa.wasm', sdk.wasm)
    cpSync(join(deps, '@onekeyfe/kaspa-wasm/LICENSE'), join(temp, 'kaspa-license.txt'))
    cpSync(join(here, 'wallet.css'), join(temp, 'wallet.css'))
    const html = readFileSync(join(here, 'wallet.html'), 'utf8')
      .replace('<title>', '<meta http-equiv="Content-Security-Policy" content="' + policy + '">\n  <title>')
    write('index.html', html)
    write('connect.html', operator ? html.replace(/connect-src [^"]+/, "connect-src 'self'") : html)
    await bundle('wallet.mjs', join(source, 'app.mjs'), 'esm')
    if (target === 'extension') {
      const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
      manifest.content_security_policy = { extension_pages: policy }
      write('manifest.json', JSON.stringify(manifest, null, 2) + '\n')
      cpSync(join(directory, 'icons'), join(temp, 'icons'), { recursive: true })
      for (const part of ['background', 'content', 'inject']) {
        await bundle(part + '.js', join(here, part + '.mjs'), 'iife')
      }
    }
    const paths = ['index.html', 'connect.html', 'wallet.css', 'wallet.mjs', 'sdk.mjs', 'borsh.mjs', 'kaspa.wasm', 'kaspa-license.txt']
    if (target === 'extension') paths.push('manifest.json', 'background.js', 'content.js', 'inject.js',
      ...[16, 32, 48, 128].map(s => 'icons/icon-' + s + '.png'))
    write('identity.json', JSON.stringify({ schema: 'covex.test-wallet.release.v1', target,
      networks: ['testnet-10', 'testnet-14'], operator, ...profile, sdk: '0.15.2',
      sha256: Object.fromEntries(paths.map(name => [name, sha(readFileSync(join(temp, name)))])) }, null, 2) + '\n')
    if (existsSync(dist)) rmSync(dist, { recursive: true })
    renameSync(temp, dist)
    console.log('Built Test Wallet ' + target + ' with operator ' + (operator ? 'enabled' : 'disabled') + '.')
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
