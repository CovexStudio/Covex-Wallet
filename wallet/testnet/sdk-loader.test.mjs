// Run the actual built loader with only the local, pinned SDK bytes. No account or network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { webcrypto } from 'node:crypto'

for (const target of ['web', 'extension']) {
  test(target + ' compiles the checked wallet SDK asynchronously, then initializes it once', async () => {
    const dir = fileURLToPath(new URL('../' + target + '/dist/', import.meta.url))
    const code = readFileSync(join(dir, 'wallet.mjs'), 'utf8')
    const loader = code.match(/async function loadSDK\(\) \{[\s\S]+?\n\}/)?.[0]
    assert.ok(loader)
    const bytes = readFileSync(join(dir, 'kaspa.wasm'))
    assert.ok(bytes.length > 8 * 1024 * 1024)
    const wasm = await import('../' + target + '/dist/sdk.mjs')
    let fetched = 0, initialized = 0, corrupt = true
    const load = new Script(loader + '\nloadSDK').runInNewContext({
      sdkReady: false, crypto: webcrypto,
      fetch: async (name, opts) => {
        assert.equal(name, './kaspa.wasm')
        assert.equal(opts.credentials, 'omit')
        assert.equal(opts.redirect, 'error')
        assert.equal(opts.cache, 'no-store')
        fetched++
        const body = Uint8Array.from(bytes)
        if (corrupt) body[body.length - 1] ^= 1
        return { ok: true, arrayBuffer: async () => body.buffer}
      },
      ensure(ready, message) { if (!ready) throw Error(message) },
      sdk: {
        initSync() { assert.fail('Full-size wallet SDK cannot use synchronous browser initialization') },
        async default({ module_or_path }) {
          assert.ok(module_or_path instanceof ArrayBuffer)
          initialized++
          return wasm.default({ module_or_path })
        },
        version: wasm.version,
      },
    })
    await assert.rejects(load, /library changed/)
    assert.equal(initialized, 0)
    corrupt = false
    await load()
    await load()
    assert.deepEqual([fetched, initialized], [2, 1])
    assert.equal(wasm.version(), '0.15.2')
  })
}
