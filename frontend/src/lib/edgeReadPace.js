// The same-origin API is metered at the edge: nginx zone covex_site_api allows
// 10 requests a second, with a burst of 20, and rejects the rest immediately
// with an HTML 503. Explore used to open that many reads in one paint (one
// covenant document per card, plus the catalogue, plus balances), so the list
// itself was refused along with the cards.
//
// This gate stays under that budget. 6 a second and a burst of 8 leaves room
// for the footer status read and a click. The clock starts when a slot is
// granted, not when the call is queued, so a wait in line is not a timeout.

export const EDGE_READ_RATE = 6;
export const EDGE_READ_BURST = 8;
export const READ_CACHE_MS = 8000;
export const THROTTLE_BACKOFF_MS = 1500;
export const CACHED_READ = /\/(balance\/|address\/[^/?]+\/balance|address\/balances)/;

// 503 is often the edge rate-limit; 502 and 504 are a stalled or restarting node.
// 429 is a throttle. GET reads retry these a few times with a short backoff.
export const NODE_BUSY_STATUS = new Set([502, 503, 504]);
export const NODE_RETRY_STATUS = new Set([502, 503, 504, 429]);
export const NODE_CATCHING_UP = 'The node is catching up';

export function isNodeBusy(status) {
  return NODE_BUSY_STATUS.has(Number(status));
}

export function nodeCatchingUpMessage(hasLastReading = false) {
  return hasLastReading ? `${NODE_CATCHING_UP}. Showing the last reading.` : NODE_CATCHING_UP;
}


function abortError() {
  const err = new Error('The read was cancelled.');
  err.name = 'AbortError';
  return err;
}

function wait(ms, signal, schedule, clear) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clear(timer);
      reject(abortError());
    };
    const timer = schedule(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createEdgeReadPacer({
  ratePerSec = EDGE_READ_RATE,
  burst = EDGE_READ_BURST,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  clear = (timer) => clearTimeout(timer),
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  let tokens = burst;
  let last = now();
  let timer = null;
  const queue = [];

  function refill() {
    const t = now();
    const elapsed = Math.max(0, t - last);
    last = t;
    tokens = Math.min(burst, tokens + (elapsed / 1000) * ratePerSec);
  }

  function takeNext() {
    let best = -1;
    let bestPriority = Infinity;
    for (let i = 0; i < queue.length;) {
      if (queue[i].signal?.aborted) {
        const [job] = queue.splice(i, 1);
        job.reject(abortError());
        if (best > i) best -= 1;
        continue;
      }
      if (queue[i].priority < bestPriority) {
        bestPriority = queue[i].priority;
        best = i;
      }
      i += 1;
    }
    if (best < 0) return null;
    return queue.splice(best, 1)[0];
  }

  function pump() {
    if (timer) return;
    const step = () => {
      timer = null;
      refill();
      while (tokens >= 1) {
        const job = takeNext();
        if (!job) break;
        tokens -= 1;
        Promise.resolve()
          .then(job.run)
          .then(job.resolve, job.reject);
      }
      if (queue.length) {
        const waitMs = Math.max(20, Math.ceil(((1 - Math.min(tokens, 0.999)) / ratePerSec) * 1000));
        timer = schedule(step, waitMs);
      }
    };
    step();
  }

  function scheduleRead(run, { priority = 1, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      queue.push({ priority, run, resolve, reject, signal });
      pump();
    });
  }

  const shared = new Map();
  const recent = new Map();
  let coolUntil = 0;

  function cacheable(url, init) {
    const method = String(init?.method || 'GET').toUpperCase();
    return method === 'GET' && CACHED_READ.test(String(url));
  }

  function rebuild(entry) {
    if (typeof Response === 'function') return new Response(entry.body, { status: entry.status, statusText: entry.statusText, headers: entry.headers });
    return { ok: entry.status >= 200 && entry.status < 300, status: entry.status, headers: { get: (k) => entry.headers[String(k).toLowerCase()] ?? null }, json: async () => JSON.parse(entry.body), text: async () => entry.body, clone() { return rebuild(entry); } };
  }

  async function snapshot(res) {
    const headers = {};
    try { res.headers?.forEach?.((v, k) => { headers[k] = v; }); } catch { }
    const body = typeof res.clone === 'function' ? await res.clone().text() : await res.text();
    return { status: res.status, statusText: res.statusText || '', headers, body };
  }

  function retryAfterMs(res) {
    const raw = res?.headers?.get?.('retry-after');
    if (!raw) return 0;
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.min(30000, Math.max(0, n * 1000));
    const at = Date.parse(raw);
    return Number.isFinite(at) ? Math.min(30000, Math.max(0, at - now())) : 0;
  }

  async function cachedFetch(url, rawInit = {}, opts = {}) {
    const init = rawInit || {};
    if (!cacheable(url, init)) return rawPacedFetch(url, init, opts);
    const key = String(url);
    const hit = recent.get(key);
    if (hit && now() - hit.at < READ_CACHE_MS) return rebuild(hit.entry);
    const outer = init.signal;
    let job = shared.get(key);
    if (!job) {
      const { signal: _ignored, ...rest } = init;
      job = rawPacedFetch(url, rest, opts).then(async (res) => {
        if (!res) return null;
        const entry = await snapshot(res);
        if (res.ok) recent.set(key, { at: now(), entry });
        if (recent.size > 500) recent.delete(recent.keys().next().value);
        return entry;
      }).finally(() => { shared.delete(key); });
      shared.set(key, job);
    }
    const out = outer
      ? await Promise.race([job, new Promise((_, reject) => {
        if (outer.aborted) reject(abortError());
        outer.addEventListener('abort', () => reject(abortError()), { once: true });
      })])
      : await job;
    return out ? rebuild(out) : out;
  }

  async function rawPacedFetch(url, rawInit = {}, { priority = 1, timeoutMs = 0 } = {}) {
    // 2026-11-23 v4: API reads are never answered from the
    // browser cache. A caller can still ask for another mode explicitly.
    // covexx: GET/HEAD also retry 502/504 (node stall) and a client timeout, so
    // a 60s gateway wait is not the only answer. Writes are not retried here.
    const init = { cache: 'no-store', ...(rawInit || {}) };
    const outer = init.signal;
    const method = String(init.method || 'GET').toUpperCase();
    const maxAttempts = (method === 'GET' || method === 'HEAD') ? 3 : 1;
    let attempt = 0;
    let lastResponse = null;
    while (attempt < maxAttempts) {
      if (outer?.aborted) throw abortError();
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (outer) outer.addEventListener('abort', onAbort, { once: true });
      let timeout = null;
      try {
        const coolMs = Math.max(0, coolUntil - now());
        if (coolMs > 0) await wait(coolMs, outer, schedule, clear);
        lastResponse = await scheduleRead(() => {
          if (timeoutMs > 0) timeout = schedule(() => ctrl.abort(), timeoutMs);
          return fetchImpl(url, { ...init, signal: ctrl.signal });
        }, { priority, signal: outer });
        if (!NODE_RETRY_STATUS.has(lastResponse.status) || attempt >= maxAttempts - 1) return lastResponse;
      } catch (err) {
        if (outer?.aborted) throw err;
        const timedOut = err?.name === 'AbortError' && timeoutMs > 0;
        if (err?.name === 'AbortError' && !timedOut) throw err;
        if (attempt >= maxAttempts - 1) throw err;
        lastResponse = null;
      } finally {
        if (timeout) clear(timeout);
        outer?.removeEventListener('abort', onAbort);
      }
      attempt += 1;
      if (attempt >= maxAttempts) break;
      if (lastResponse && lastResponse.status === 429) {
        const backoff = Math.max(retryAfterMs(lastResponse), THROTTLE_BACKOFF_MS * 2 ** (attempt - 1));
        coolUntil = Math.max(coolUntil, now() + backoff);
      }
      const coolMs = Math.max(0, coolUntil - now());
      await wait(Math.max(400 * attempt, coolMs), outer, schedule, clear);
    }
    return lastResponse;
  }

  return { scheduleRead, pacedFetch: cachedFetch };
}

const edge = createEdgeReadPacer();

export function paceEdgeRead(run, opts) {
  return edge.scheduleRead(run, opts);
}

export function pacedFetch(url, init, opts) {
  return edge.pacedFetch(url, init, opts);
}
