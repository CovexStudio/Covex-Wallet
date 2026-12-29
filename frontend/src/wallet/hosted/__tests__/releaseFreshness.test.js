import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { verifyHostedBuild } from '../../../../../wallet/web/requestTrust.js';

const expected = {
  commit:'a'.repeat(40), wallet_commit:'b'.repeat(40), protocol_version:1,
  shell_hash:'0123456789ab', release:true, dirty:false,
};
const location = new URL('https://wallet.example.invalid/');
function runtime(patch = {}) {
  const scriptURL = location.origin + '/sw.js?v=' + expected.shell_hash;
  const controller = {
    scriptURL,
    postMessage({type}, [port]) {
      if (type === 'covex-wallet-build') port.postMessage({shell_hash:expected.shell_hash});
    },
  };
  return {
    serviceWorker:{controller}, location,
    fetch:vi.fn(async () => Response.json({...expected,...patch})),
  };
}

describe('wallet generation before approval', () => {
  it.each([{commit:'c'.repeat(40)}, {wallet_commit:'c'.repeat(40)}, {protocol_version:2},
    {shell_hash:'aaaaaaaaaaaa'}, {release:false}, {dirty:true}])('requires matching public metadata %j', async patch => {
    await expect(verifyHostedBuild(expected,runtime(patch))).rejects.toThrow(/reload|update/i);
  });

  it('refuses a stale worker, including one that changes during an approval', async () => {
    const env = runtime();
    const check = await verifyHostedBuild(expected,env);
    check();
    const [url,opts] = env.fetch.mock.calls[0];
    expect(new URL(url).pathname).toBe('/build-info.json');
    expect(opts).toMatchObject({cache:'no-store',redirect:'error',credentials:'omit'});
    env.serviceWorker.controller = {...env.serviceWorker.controller,scriptURL:location.origin + '/sw.js?v=111111111111'};
    expect(check).toThrow(/reload|update/i);
    await expect(verifyHostedBuild(expected,env)).rejects.toThrow(/reload|update/i);
  });

  it('does not trust a stale controller just because the registration URL is current', async () => {
    const env = runtime();
    env.serviceWorker.controller.postMessage = (_, [port]) => port.postMessage({shell_hash:'stale'});
    await expect(verifyHostedBuild(expected,env)).rejects.toThrow(/reload|update/i);
  });

  it('refuses production previews and offline approval, allowing only explicit loopback development', async () => {
    const preview = {...expected, release:false};
    const env = runtime();
    await expect(verifyHostedBuild(preview,env)).rejects.toThrow(/preview/i);
    env.fetch = vi.fn(async () => { throw new Error('offline'); });
    await expect(verifyHostedBuild(expected,env)).rejects.toThrow(/reload|update/i);
    env.location = new URL('http://localhost:5000');
    await expect(verifyHostedBuild(preview,env)).resolves.toBeTypeOf('function');
    expect(env.fetch).toHaveBeenCalledOnce();
  });
});

describe('service worker cache isolation', () => {
  const src = readFileSync(new URL('../../../../../wallet/web/sw.js',import.meta.url),'utf8');
  function worker() {
    const handlers = {};
    const caches = {
      keys:async () => ['covex-wallet-shell-before', 'other-app'],
      delete:vi.fn(),
    };
    const self = {location,clients:{claim:vi.fn()},addEventListener:(name,fn) => { handlers[name] = fn; }};
    runInNewContext(src,{self,caches,URL,Request,fetch:vi.fn()});
    return {handlers,caches};
  }
  it.each(['/build-info.json','/build-info.json?check=1','/api/address/test','/api/broadcast','/app.js?v=old','/private'])(
    'does not serve, cache or return an HTML fallback for %s',path => {
      const {handlers} = worker();
      const respondWith = vi.fn();
      handlers.fetch({request:new Request(new URL(path,location)),respondWith});
      expect(respondWith).not.toHaveBeenCalled();
    });

  it('prunes only wallet shell caches and answers a build challenge from its own bytes', async () => {
    const {handlers,caches} = worker();
    let done;
    handlers.activate({waitUntil:value => {done=value;}});
    await done;
    expect(caches.delete.mock.calls).toEqual([['covex-wallet-shell-before']]);
    const port = {postMessage:vi.fn()};
    handlers.message({data:{type:'covex-wallet-build'},ports:[port]});
    expect(port.postMessage).toHaveBeenCalledWith({shell_hash:'__COVEX_WALLET_BUILD__'});
  });
});
