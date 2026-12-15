// providerShape.js - the window.covex provider object, KasWare-shaped by design.
//
// The plan's compatibility rule: "the provider surface mirrors the common Kaspa
// extension contract exactly as walletProviderCore.js already speaks it", so existing
// dapps (covex.studio first among them) work with zero adaptation. The shape, pinned by
// walletProviderCore's own documentation and tests:
//   requestAccounts(): Promise<string[]>     (prompts if not connected)
//   getAccounts(): Promise<string[]>         (silent; [] when locked/unconnected)
//   disconnect(): Promise<{revoked:true}>    (durably revokes this calling origin)
//   getNetwork(): Promise<string>            ('mainnet' - this wallet knows no other)
//   getBalance(): Promise<{confirmed,total}> (sompi, for the connected account)
//   sendKaspa(toAddress, sompi): Promise<txid>          (popup-approved)
//   signPskt({ txJsonString, options }): Promise<signed JSON> (reviewed in the popup)
//   on(event, handler) / removeListener(event, handler)
//   events: 'accountsChanged' (string[]), 'networkChanged' (string)
//
// This module is PURE: it takes a transport (the content-script relay) and returns the
// object to expose as window.covex. No chrome.* here, so the whole contract is graded
// by vitest, and the injected file is three lines around this factory.
//
// The identity fields at the bottom are what the site's roster detection reads
// (walletProviderCore looksLikeKaspaProvider: signPskt/sendKaspa presence, network
// string) plus an honest self-description.

import { PAGE_MESSAGES, PROVIDER_EVENTS } from './messages.js';

export function createCovexProvider(transport) {
  if (typeof transport !== 'function') {
    throw new Error('createCovexProvider needs a transport(type, payload) -> Promise');
  }

  const listeners = new Map(); // event -> Set<handler>
  for (const ev of Object.values(PROVIDER_EVENTS)) listeners.set(ev, new Set());

  function on(event, handler) {
    const set = listeners.get(event);
    // Unknown events are accepted-and-ignored on purpose: dapps probe with KIP-style
    // aliases ('kas:account_changed'); throwing would break their feature detection.
    if (set && typeof handler === 'function') set.add(handler);
    return provider;
  }

  function removeListener(event, handler) {
    listeners.get(event)?.delete(handler);
    return provider;
  }

  /** The content script calls this when the worker broadcasts an event. */
  function _emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const h of [...set]) {
      try { h(payload); } catch { /* a throwing page handler must not break the others */ }
    }
  }

  const provider = {
    // ── identity (read by roster detection and by humans in devtools) ──────────
    isCovex: true,
    isKasWare: true,
    name: 'Covex Wallet',
    network: 'mainnet',

    // ── the KasWare-shaped contract ────────────────────────────────────────────
    requestAccounts: () => transport(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}),
    getAccounts: () => transport(PAGE_MESSAGES.GET_ACCOUNTS, {}),
    disconnect: () => transport(PAGE_MESSAGES.DISCONNECT, {}),
    getNetwork: () => transport(PAGE_MESSAGES.GET_NETWORK, {}),
    getBalance: () => transport(PAGE_MESSAGES.GET_BALANCE, {}),
    getPublicKey: () => transport(PAGE_MESSAGES.GET_PUBLIC_KEY, {}),
    getReceiveAddress: () => transport(PAGE_MESSAGES.GET_RECEIVE_ADDRESS, {}),
    // KasWare shape: signMessage(message) -> signature hex.
    // Covex extra: signMessage(message, { hash, scheme, encoding }) for covenant message checks.
    signMessage: (message, options) => transport(PAGE_MESSAGES.SIGN_MESSAGE, {
      message: String(message ?? ''),
      ...(options && typeof options === 'object' ? { options: { hash: options.hash, scheme: options.scheme, encoding: options.encoding } } : {}),
    }),
    sendKaspa: (toAddress, sompi) =>
      transport(PAGE_MESSAGES.SEND_KASPA, { toAddress: String(toAddress ?? ''), sompi: String(sompi ?? '') }),
    sendKaspaWithNote: (toAddress, sompi, note) =>
      transport(PAGE_MESSAGES.SEND_KASPA_WITH_NOTE, {
        toAddress: String(toAddress ?? ''), sompi: String(sompi ?? ''), note: String(note ?? ''),
      }),
    signPskt: (arg) => {
      // KasWare wire shape: { txJsonString, options: { signInputs: [{index, sighashType}] } }.
      // Validated HERE so a malformed call fails in the page with a real message instead
      // of dying generically inside the worker (the exact Kastle failure shape the
      // provider-contract suite documents).
      if (!arg || typeof arg !== 'object' || typeof arg.txJsonString !== 'string' || !arg.txJsonString) {
        return Promise.reject(new Error('signPskt needs { txJsonString, options }: txJsonString must be the serialized transaction JSON string.'));
      }
      return transport(PAGE_MESSAGES.SIGN_PSKT, {
        txJsonString: arg.txJsonString,
        options: arg.options && typeof arg.options === 'object' ? arg.options : {},
      });
    },

    on,
    removeListener,
    _emit, // called by the content script only; harmless if a page calls it (local echo)
  };

  return provider;
}
