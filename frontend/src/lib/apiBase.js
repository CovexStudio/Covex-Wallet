// apiBase.js - the SINGLE place the frontend decides where the Covex backend lives.
//
// Every backend call goes through apiUrl()/wsUrl(). Callers pass a path WITHOUT the /api
// prefix (apiUrl('/status'), apiUrl(`/covenants/${id}`)), because the backend registers BARE
// routes (/status, /covenants, /ws). The prefix is an edge concern, owned here:
// - default (no VITE_API_BASE): '/api', so calls are same-origin and the edge strips /api
//     before forwarding to the backend (nginx does it with a trailing slash on proxy_pass).
// - VITE_API_BASE set to an absolute origin (e.g. https://api.covex.studio): calls go
//     straight there, no rewrite in the path.
// Trailing slashes are stripped so `${API_BASE}${path}` never produces a double slash.
//
// WHY THE READ IS GUARDED. This module is imported by a plain-Node build script as well as by
// the bundle: tools/cold-recovery/build-cold-tool.mjs imports covenantRedeemer.js to read the
// canonical claimability matrix, and covenantRedeemer.js reaches apiUrl() for the site's own
// broadcast relay. Node has no `import.meta.env`, so an unguarded `import.meta.env.VITE_API_BASE`
// throws at module scope there and takes the whole `npm run build` down in prebuild, before Vite
// has run at all (seen 2026-09-06, the build that introduced that import). Vite still replaces
// the expression at build time, so a configured VITE_API_BASE is honoured exactly as before;
// the guard only decides what happens where that object does not exist, and there the answer
// is the same '/api' default any browser gets.
const ENV = (typeof import.meta !== 'undefined' && import.meta.env) || {};
export const API_BASE = (ENV.VITE_API_BASE || '/api').replace(/\/+$/, '');

/**
 * Build the URL for a backend HTTP call.
 *
 * @param {string} path - backend path WITHOUT the /api prefix, e.g. '/status' or 'status'.
 *                        A missing or extra leading slash is normalized, so apiUrl('status'),
 *                        apiUrl('/status') and apiUrl('///status') all resolve identically.
 *                        An empty path returns the base itself.
 * @returns {string}
 */
export function apiUrl(path = '') {
  const p = String(path ?? '');
  if (p === '' || p === '/') return API_BASE;
  return `${API_BASE}/${p.replace(/^\/+/, '')}`;
}

/**
 * Build the WebSocket URL for a backend socket path (default '/ws').
 *
 * WS-DIRECT RULE - do not "simplify" this into a plain `${API_BASE}${path}` swap:
 * an edge rewrite may not proxy WebSocket upgrades. When API_BASE is a relative prefix
 * ('/api') the socket must be opened on the CURRENT page origin, where the platform's own
 * edge terminates it. When API_BASE is an ABSOLUTE origin, the socket must be opened on
 * THAT origin directly (http -> ws, https -> wss), bypassing any rewrite entirely, because
 * routing the upgrade through the rewrite would silently fail to connect.
 *
 * @param {string} path - socket path WITHOUT the /api prefix, e.g. '/ws'.
 * @returns {string}
 */
export function wsUrl(path = '/ws') {
  const p = String(path ?? '');
  const suffix = p === '' || p === '/' ? '' : `/${p.replace(/^\/+/, '')}`;
  if (/^https?:\/\//i.test(API_BASE)) {
    // Absolute backend origin: target it DIRECTLY rather than through the page origin.
    return `${API_BASE.replace(/^http/i, 'ws')}${suffix}`;
  }
  // Relative base: same-origin socket, where the edge terminates the upgrade itself.
  const proto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss' : 'ws';
  const host = typeof location !== 'undefined' ? location.host : '';
  return `${proto}://${host}${API_BASE}${suffix}`;
}
