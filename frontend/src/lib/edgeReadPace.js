// One tab shares a small part of the edge budget with wallet and status
// requests. The queue deadline is separate from the network timeout.
export const EDGE_READ_RATE = 5;
export const EDGE_READ_BURST = 4;
export const READ_CACHE_MS = 8000;
export const THROTTLE_BACKOFF_MS = 1500;
export const CACHED_READ = /\/(?:balance\/[^/?]+|address\/[^/?]+\/balance|address\/balances)(?:\?|$)/;
const SHARE_ONLY = /\/(?:paid-status|terminal-config\/[^/?]+|covenants(?:\/[^/?]+)?)(?:\?|$)/;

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

function busyError() {
  const err = new Error('Too many requests. Wait a moment and try again.');
  err.name = 'ReadQueueBusy';
  return err;
}

function wait(ms, signal, schedule, clear) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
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
  maxQueued = 96,
  maxQueueMs = 18000,
  maxConcurrent = 10,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  clear = (timer) => clearTimeout(timer),
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  let tokens = burst;
  let last = now();
  let active = 0;
  let timer = null;
  let coolUntil = 0;
  const queue = [];
  const shared = new Map();
  const recent = new Map();

  function remove(job) {
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    job.signal?.removeEventListener('abort', job.cancel);
  }

  function pump() {
    if (timer !== null) clear(timer);
    timer = null;
    const t = now();
    for (const job of [...queue]) {
      if (job.expires <= t) {
        remove(job);
        job.reject(busyError());
      }
    }
    if (!queue.length) return;
    if (coolUntil <= t) {
      tokens = Math.min(burst, tokens + Math.max(0, t - last) * ratePerSec / 1000);
      last = t;
      while (queue.length && tokens >= 1 && active < maxConcurrent) {
        const job = queue.reduce((a, b) => a.priority <= b.priority ? a : b);
        remove(job);
        tokens -= 1;
        active += 1;
        Promise.resolve().then(() => {
          if (job.signal?.aborted) throw abortError();
          return job.run();
        }).then(job.resolve, job.reject).finally(() => { active -= 1; pump(); });
      }
    }
    if (!queue.length) return;
    const earliestExpiry = Math.min(...queue.map((job) => job.expires));
    const next = coolUntil > t ? coolUntil : active >= maxConcurrent
      ? earliestExpiry : t + Math.max(1, Math.ceil((1 - tokens) * 1000 / ratePerSec));
    const due = Math.min(next, earliestExpiry);
    timer = schedule(() => {
      timer = null;
      // Only this deadline can end this cooldown. A later 429 replaces the timer.
      if (due === coolUntil) { coolUntil = 0; last = now(); }
      pump();
    }, Math.max(0, due - t));
  }

  function scheduleRead(run, { priority = 1, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      // Leave room for a primary list or user search behind background work.
      const reserved = priority > 0 ? Math.min(4, Math.floor(maxQueued / 4)) : 0;
      if (queue.length >= maxQueued - reserved) return reject(busyError());
      const job = { priority, run, resolve, reject, signal, expires: now() + maxQueueMs };
      job.cancel = () => {
        remove(job);
        reject(abortError());
        pump();
      };
      signal?.addEventListener('abort', job.cancel, { once: true });
      queue.push(job);
      pump();
    });
  }

  // Never reuse authenticated, explicitly fresh, conditional or non-GET
  // responses. The URL includes the exact network, filters and account.
  function shareMode(url, init) {
    if (typeof url !== 'string' || String(init.method || 'GET').toUpperCase() !== 'GET'
      || Object.keys(init).some((key) => key !== 'signal' && key !== 'method')) return null;
    const path = url.split(/[?#]/, 1)[0];
    if (CACHED_READ.test(path)) return 'balance';
    return SHARE_ONLY.test(path) ? 'flight' : null;
  }

  function rebuild(entry) {
    if (typeof Response === 'function') return new Response(entry.body, { status: entry.status, statusText: entry.statusText, headers: entry.headers });
    return { ok: entry.status >= 200 && entry.status < 300, status: entry.status, headers: { get: (k) => entry.headers[String(k).toLowerCase()] ?? null }, json: async () => JSON.parse(entry.body), text: async () => entry.body, clone() { return rebuild(entry); } };
  }

  async function snapshot(res) {
    const headers = {};
    res.headers?.forEach?.((v, k) => { headers[k] = v; });
    const body = [204, 205, 304].includes(res.status) ? null
      : typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    return { status: res.status, statusText: res.statusText || '', headers, body };
  }

  function retryAfterMs(res) {
    const raw = res?.headers?.get?.('retry-after');
    if (!raw) return 0;
    const seconds = Number(raw);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - now();
    return Number.isFinite(ms) ? Math.min(2147483647, Math.max(0, ms)) : 0;
  }

  function canKeepBalance(entry) {
    if (entry.status !== 200 || !entry.body || entry.body.length > 65536
      || /no-store|no-cache|private/i.test(entry.headers['cache-control'] || '')) return false;
    try {
      const body = JSON.parse(entry.body);
      return !body?.error && body?.success !== false && (body?.balance != null || Array.isArray(body?.balances));
    } catch { return false; }
  }

  async function cachedFetch(url, rawInit = {}, opts = {}) {
    const init = rawInit || {};
    const outer = init.signal;
    if (outer?.aborted) throw abortError();
    const mode = shareMode(url, init);
    if (!mode) return rawPacedFetch(url, init, opts);
    const hit = recent.get(url);
    if (hit && now() >= hit.at && now() - hit.at < READ_CACHE_MS) return rebuild(hit.entry);
    if (hit) recent.delete(url);
    let job = shared.get(url);
    if (!job) {
      job = { ctrl: new AbortController(), subscribers: 0, finished: false };
      shared.set(url, job);
      job.promise = rawPacedFetch(url, { ...init, signal: job.ctrl.signal }, opts, true).then((entry) => {
        if (mode === 'balance' && !job.ctrl.signal.aborted && canKeepBalance(entry)) {
          recent.set(url, { at: now(), entry });
          if (recent.size > 64) recent.delete(recent.keys().next().value);
        }
        return entry;
      }).finally(() => {
        job.finished = true;
        if (shared.get(url) === job) shared.delete(url);
      });
    }
    job.subscribers += 1;
    let cancel;
    try {
      const out = await new Promise((resolve, reject) => {
        cancel = () => reject(abortError());
        outer?.addEventListener('abort', cancel, { once: true });
        job.promise.then(resolve, reject);
      });
      if (outer?.aborted) throw abortError();
      return rebuild(out);
    } finally {
      outer?.removeEventListener('abort', cancel);
      job.subscribers -= 1;
      if (!job.subscribers && !job.finished) {
        if (shared.get(url) === job) shared.delete(url);
        job.ctrl.abort();
      }
    }
  }

  // WebKit can cancel the old document's requests before pagehide. End the
  // public listing or account read (including queued retries) while its signal is live.
  // Leave signing, submission and all other transports under caller control.
  async function rawPacedFetch(url, init, opts, share) {
    if (typeof window === 'undefined' || !window.addEventListener || String(init.method || 'GET').toUpperCase() !== 'GET' ||
        !/\/(?:explore\/events|events\/templates|events|platform\/pending(?:\/[a-f0-9]{64})?|address\/[^/]+\/balance|status|covenants)$/.test(String(url).split(/[?#]/, 1)[0])) {
      return readWithRetries(url, init, opts, share);
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (init.signal?.aborted) throw abortError();
    init.signal?.addEventListener('abort', cancel, { once: true });
    window.addEventListener('beforeunload', cancel, { once: true });
    try {
      return await readWithRetries(url, { ...init, signal: controller.signal }, opts, share);
    } finally {
      window.removeEventListener('beforeunload', cancel);
      init.signal?.removeEventListener('abort', cancel);
    }
  }

  async function readWithRetries(url, rawInit, { priority = 1, timeoutMs = 12000 } = {}, share = false) {
    const init = { cache: 'no-store', ...(rawInit || {}) };
    const outer = init.signal;
    const method = String(init.method || 'GET').toUpperCase();
    const maxAttempts = (method === 'GET' || method === 'HEAD') ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (outer?.aborted) throw abortError();
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      outer?.addEventListener('abort', onAbort, { once: true });
      let timeout;
      let throttled = false;
      try {
        const reply = await scheduleRead(async () => {
          if (timeoutMs > 0) timeout = schedule(() => ctrl.abort(), timeoutMs);
          const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
          const retryAfter = retryAfterMs(res);
          throttled = res.status === 429 || (NODE_BUSY_STATUS.has(res.status) && retryAfter > 0);
          if (throttled) {
            coolUntil = Math.max(coolUntil, now() + Math.max(retryAfter, THROTTLE_BACKOFF_MS * 2 ** (attempt - 1)));
            tokens = 1;
            last = coolUntil;
            pump();
          }
          if (NODE_RETRY_STATUS.has(res.status) && attempt < maxAttempts && retryAfter < maxQueueMs) {
            res.body?.cancel?.().catch(() => {});
            return null;
          }
          return share ? snapshot(res) : res;
        }, { priority, signal: outer });
        if (reply !== null) return reply;
      } catch (err) {
        if (outer?.aborted) throw abortError();
        if (err?.name === 'ReadQueueBusy' || (err?.name === 'AbortError' && !ctrl.signal.aborted) || attempt === maxAttempts) throw err;
      } finally {
        if (timeout != null) clear(timeout);
        outer?.removeEventListener('abort', onAbort);
      }
      if (!throttled) await wait(400 * attempt, outer, schedule, clear);
    }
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
