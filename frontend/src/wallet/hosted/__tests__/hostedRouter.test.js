// hostedRouter.test.js - the wallet-side privilege boundary.
//
// The properties graded here are the ones that decide whether a hostile site can do anything:
// that an origin off the allowlist gets nothing at all, that no account is revealed before an
// approval, that a site cannot approve itself, and that a spend or a signature only ever leaves
// through settleApproval.

import { describe, it, expect, vi } from 'vitest';
import { createHostedRouter, HOSTED_APPROVAL_KINDS, HOSTED_APPROVAL_TIMEOUT_MS, HOSTED_CONNECT_APPROVAL_TIMEOUT_MS } from '../hostedRouter.js';
import { PAGE_MESSAGES } from '../../ext/messages.js';
import { createSessionKeyring } from '../../ext/sessionKeyring.js';
import { entropyMnemonic } from '../../core/derivation.js';

const SITE = 'https://covex.studio';
// The production list lives in wallet/web/connect.js; the router takes it as an argument, so a
// test supplies its own and grades the RULE rather than the deployment's contents.
const ALLOW = [SITE, 'https://www.covex.studio'];
const ADDR = 'kaspa:qtestaddress';
const RECIPIENT = 'kaspa:qp8junh7a32a374wkh7yrac9jl7x3sf4hl5pw3xvlvkpymutt3dus6zzy0xzf';
const RECIPIENT_B = 'kaspa:qpesnkr4hedyj4qedmkpjf8k9pamfywfa249a7ehz05ekhhvw8vfjazlu3q6m';
const FAST = { t: 1, m: 64, p: 1 };
const PASS = 'a passphrase long enough';
const MNEMONIC = entropyMnemonic(new Uint8Array(16));

function memStorage() {
  const values = new Map();
  return {
    get: async (key) => values.get(key),
    set: async (key, value) => void values.set(key, value),
    remove: async (key) => void values.delete(key),
  };
}

function sharedLockManager() {
  let tail = Promise.resolve();
  return {
    request: async (_name, _options, task) => {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await task(); } finally { release(); }
    },
  };
}

/** A keyring stub with the parts the router touches, and a real per-origin connection map so
 *  "connected" is state the router had to establish rather than a flag the test set. */
function makeKeyring() {
  const connected = new Set();
  const kr = {
    connected,
    // locked models the page-memory session: a connection can exist in storage while the
    // session is locked, and the router must tell those apart.
    locked: false,
    address: ADDR,
    vaultFingerprint: 'vault-a',
    connectionApprovalSnapshot: vi.fn(async () => ({
      vaultFingerprint: kr.vaultFingerprint,
      accountFingerprint: kr.locked ? null : kr.address,
    })),
    approveConnection: vi.fn(async (origin, expected) => {
      if (expected?.vaultFingerprint && expected.vaultFingerprint !== kr.vaultFingerprint) {
        throw new Error('The wallet changed while this connection request was waiting.');
      }
      if (expected?.accountFingerprint && expected.accountFingerprint !== kr.address) {
        throw new Error('The active wallet account changed while this connection request was waiting.');
      }
      connected.add(origin);
    }),
    revokeConnection: vi.fn(async (origin) => { connected.delete(origin); }),
    isConnected: vi.fn(async (origin) => connected.has(origin)),
    accountsFor: vi.fn(async (origin) => (!kr.locked && connected.has(origin) ? [kr.address] : [])),
    withConnectedAccount: vi.fn(async (origin, expected, task) => {
      if (!connected.has(origin)) throw new Error('The wallet changed. Reconnect the site.');
      if (kr.locked) throw new Error('The wallet is locked.');
      if (expected && expected.toLowerCase() !== kr.address.toLowerCase()) {
        throw new Error('The active wallet account changed while the request was waiting.');
      }
      return task(kr.address);
    }),
  };
  return kr;
}

function setup(extra = {}) {
  const keyring = makeKeyring();
  const router = createHostedRouter({
    keyring,
    allowedOrigins: ALLOW,
    fetchBalanceSompi: async (address) => (
      String(address || '').startsWith('kaspa:p') ? 0n : 12345n
    ),
    approvalTimeoutMs: 50,
    ...extra,
  });
  return { keyring, router };
}

/** Drive a call that parks, and hand back the pending item once it appears. */
async function park(router, call) {
  const p = call();
  p.catch(() => {}); // a test that never settles it must not produce an unhandled rejection
  await vi.waitFor(() => expect(router.pendingList().length).toBeGreaterThan(0), { interval: 1 });
  return { promise: p, item: router.pendingList()[0] };
}

describe('construction', () => {
  it('refuses to build with no allowlist, because that IS the boundary', () => {
    const keyring = makeKeyring();
    expect(() => createHostedRouter({ keyring })).toThrow(/non-empty allowedOrigins/);
    expect(() => createHostedRouter({ keyring, allowedOrigins: [] })).toThrow(/non-empty allowedOrigins/);
  });
});

describe('the origin gate', () => {
  it.each([
    'https://evil-covex.studio',
    'https://covex.studio.evil.com',
    'http://covex.studio',
    'null',
    '',
    undefined,
  ])('refuses every call from %s', async (origin) => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_NETWORK, {}, origin))
      .rejects.toThrow(/not allowed to connect/);
  });

  it('refuses even the harmless read, so a bad origin learns nothing at all', async () => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, 'https://evil.com'))
      .rejects.toThrow(/not allowed/);
  });

  it('still refuses http when https origins may ask', async () => {
    const { router } = setup({ allowHttpsOrigins: true });
    await expect(router.handleRequest(PAGE_MESSAGES.GET_NETWORK, {}, 'http://evil.com'))
      .rejects.toThrow(/not allowed to connect/);
    await expect(router.handleRequest(PAGE_MESSAGES.GET_NETWORK, {}, 'null'))
      .rejects.toThrow(/not allowed to connect/);
  });

  it('lets an https origin read public data and still parks connect for a click', async () => {
    const { router } = setup({ allowHttpsOrigins: true });
    const other = 'https://example.com';
    await expect(router.handleRequest(PAGE_MESSAGES.GET_NETWORK, {}, other)).resolves.toBe('mainnet');
    await expect(router.handleRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, other)).resolves.toEqual([]);
    const { item } = await park(router, () => router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, other));
    expect(item.origin).toBe(other);
    expect(item.kind).toBe(HOSTED_APPROVAL_KINDS.CONNECT);
  });
});

describe('reads', () => {
  it('answers the network without any connection', async () => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_NETWORK, {}, SITE)).resolves.toBe('mainnet');
  });

  it('getAccounts reveals nothing before an approval, and never parks', async () => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, SITE)).resolves.toEqual([]);
    expect(router.pendingList()).toHaveLength(0);
  });

  it('getBalance refuses before a connection rather than looking one up', async () => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_BALANCE, {}, SITE)).rejects.toThrow(/Not connected/);
  });
});

describe('durable disconnect', () => {
  it('revokes only the browser-reported origin, empties accounts, and requires a fresh approval', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5_000 });
    keyring.connected.add(SITE);
    keyring.connected.add('https://www.covex.studio');

    const signing = router.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'must not survive disconnect' },
      SITE,
    );
    signing.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));

    await expect(router.handleRequest(
      PAGE_MESSAGES.DISCONNECT,
      { origin: 'https://www.covex.studio' },
      SITE,
    )).resolves.toEqual({ revoked: true });
    expect(keyring.revokeConnection).toHaveBeenCalledWith(SITE);
    expect(await keyring.isConnected(SITE)).toBe(false);
    expect(await keyring.accountsFor(SITE)).toEqual([]);
    expect(await keyring.isConnected('https://www.covex.studio')).toBe(true);
    await expect(signing).rejects.toThrow(/disconnected this page/i);

    const reconnect = router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE);
    reconnect.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
    expect(router.pendingList()[0]).toMatchObject({ kind: HOSTED_APPROVAL_KINDS.CONNECT, origin: SITE });
    await router.settleApproval(router.pendingList()[0].id, false);
    await expect(reconnect).rejects.toThrow(/declined/i);
  });

  it('fails closed when durable revocation fails and leaves the connection intact', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    keyring.revokeConnection.mockRejectedValueOnce(new Error('storage write failed'));

    await expect(router.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE))
      .rejects.toThrow(/storage write failed/);
    expect(await keyring.isConnected(SITE)).toBe(true);
    expect(await keyring.accountsFor(SITE)).toEqual([ADDR]);
  });

  it('keeps a confirmed payment outcome UNKNOWN while revoking the site', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5_000 });
    keyring.connected.add(SITE);
    const payment = router.handleRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: RECIPIENT, sompi: '100' },
      SITE,
    );
    payment.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
    router.beginSendApproval(router.pendingList()[0].id);

    await expect(router.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE))
      .resolves.toEqual({ revoked: true });
    await expect(payment).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it('waits behind an in-flight connect approval and finishes with permission revoked', async () => {
    const keyring = makeKeyring();
    let enterApproval;
    let releaseApproval;
    const approvalEntered = new Promise((resolve) => { enterApproval = resolve; });
    const approvalGate = new Promise((resolve) => { releaseApproval = resolve; });
    keyring.approveConnection = vi.fn(async (origin) => {
      enterApproval();
      await approvalGate;
      keyring.connected.add(origin);
    });
    const router = createHostedRouter({
      keyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const connect = router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE);
    connect.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
    const approving = router.settleApproval(router.pendingList()[0].id, true);
    await approvalEntered;

    const disconnect = router.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE);
    releaseApproval();
    await expect(approving).resolves.toEqual({ settled: true, approved: true });
    await expect(connect).resolves.toEqual([ADDR]);
    await expect(disconnect).resolves.toEqual({ revoked: true });
    expect(await keyring.isConnected(SITE)).toBe(false);
    expect(await keyring.accountsFor(SITE)).toEqual([]);
  });

  it('does not park a connect request whose account read raced with disconnect', async () => {
    const keyring = makeKeyring();
    keyring.connected.add(SITE);
    const originalAccountsFor = keyring.accountsFor;
    let enterRead;
    let releaseRead;
    let first = true;
    const readEntered = new Promise((resolve) => { enterRead = resolve; });
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    keyring.accountsFor = vi.fn(async (origin) => {
      const snapshot = await originalAccountsFor(origin);
      if (first) {
        first = false;
        enterRead();
        await readGate;
      }
      return snapshot;
    });
    const router = createHostedRouter({ keyring, allowedOrigins: ALLOW, approvalTimeoutMs: 5_000 });
    const staleConnect = router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE);
    staleConnect.catch(() => {});
    await readEntered;
    const disconnect = router.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE);
    releaseRead();

    await expect(staleConnect).rejects.toThrow(/disconnected this page while the request was starting/i);
    await expect(disconnect).resolves.toEqual({ revoked: true });
    expect(router.pendingList()).toEqual([]);
  });

  it('does not park a signature request whose permission read raced with disconnect', async () => {
    const keyring = makeKeyring();
    keyring.connected.add(SITE);
    const originalIsConnected = keyring.isConnected;
    let enterRead;
    let releaseRead;
    let first = true;
    const readEntered = new Promise((resolve) => { enterRead = resolve; });
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    keyring.isConnected = vi.fn(async (origin) => {
      const snapshot = await originalIsConnected(origin);
      if (first) {
        first = false;
        enterRead();
        await readGate;
      }
      return snapshot;
    });
    const router = createHostedRouter({ keyring, allowedOrigins: ALLOW, approvalTimeoutMs: 5_000 });
    const staleSign = router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: 'stale' }, SITE);
    staleSign.catch(() => {});
    await readEntered;
    const disconnect = router.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE);
    releaseRead();

    await expect(staleSign).rejects.toThrow(/disconnected this page while the request was starting/i);
    await expect(disconnect).resolves.toEqual({ revoked: true });
    expect(router.pendingList()).toEqual([]);
  });

  it('reports UNKNOWN when signature creation wins the race but disconnect wins delivery', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5_000 });
    keyring.connected.add(SITE);
    const signatureRequest = router.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'publish this covenant page' },
      SITE,
    );
    signatureRequest.catch(() => {});
    await vi.waitFor(() => expect(router.pendingList()).toHaveLength(1));
    const id = router.pendingList()[0].id;
    let enterSigning;
    let releaseSigning;
    const signingEntered = new Promise((resolve) => { enterSigning = resolve; });
    const signingGate = new Promise((resolve) => { releaseSigning = resolve; });
    const signing = router.runApprovalCurrent(id, async () => {
      enterSigning();
      await signingGate;
      return 'signature-created';
    });
    await signingEntered;
    const disconnect = router.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE);
    releaseSigning();

    await expect(signing).resolves.toBe('signature-created');
    await expect(disconnect).resolves.toEqual({ revoked: true });
    await expect(signatureRequest).rejects.toMatchObject({
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
    });
  });

  it('reports UNKNOWN when the approval timer expires after signature creation starts', async () => {
    vi.useFakeTimers();
    try {
      const { keyring, router } = setup({ approvalTimeoutMs: 50 });
      keyring.connected.add(SITE);
      const signatureRequest = router.handleRequest(
        PAGE_MESSAGES.SIGN_MESSAGE,
        { message: 'slow signature' },
        SITE,
      );
      signatureRequest.catch(() => {});
      await Promise.resolve();
      await Promise.resolve();
      const id = router.pendingList()[0].id;
      let enterSigning;
      let releaseSigning;
      const signingEntered = new Promise((resolve) => { enterSigning = resolve; });
      const signingGate = new Promise((resolve) => { releaseSigning = resolve; });
      const signing = router.runApprovalCurrent(id, async () => {
        enterSigning();
        await signingGate;
        return 'signature-created';
      });
      await signingEntered;
      await vi.advanceTimersByTimeAsync(51);

      await expect(signatureRequest).rejects.toMatchObject({
        outcomeUnknown: true,
        signatureOutcomeUnknown: true,
      });
      releaseSigning();
      await expect(signing).resolves.toBe('signature-created');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects stale cross-tab message and send approvals after revoke and reconnect', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    await secondKeyring.unlock(PASS);
    await firstKeyring.approveConnection(SITE);
    const first = createHostedRouter({
      keyring: firstKeyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const second = createHostedRouter({
      keyring: secondKeyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const reconnect = async () => {
      await second.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE);
      const snapshot = await secondKeyring.connectionApprovalSnapshot(SITE);
      await secondKeyring.approveConnection(SITE, snapshot);
    };

    const message = await park(first, () => first.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'stale message authorization' },
      SITE,
    ));
    await reconnect();
    const signMessage = vi.fn(() => 'must-not-sign');
    await expect(first.runApprovalCurrent(message.item.id, signMessage))
      .rejects.toThrow(/changed while this request was waiting/i);
    expect(signMessage).not.toHaveBeenCalled();
    first.cancelAll('stale request cleanup');
    await expect(message.promise).rejects.toThrow(/stale request cleanup/i);

    const payment = await park(first, () => first.handleRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: RECIPIENT, sompi: '100' },
      SITE,
    ));
    await reconnect();
    const signPayment = vi.fn(() => ({ restTransaction: {} }));
    await expect(first.runApprovalCurrent(payment.item.id, signPayment))
      .rejects.toThrow(/changed while this request was waiting/i);
    expect(signPayment).not.toHaveBeenCalled();
    first.cancelAll('stale request cleanup');
    await expect(payment.promise).rejects.toThrow(/stale request cleanup/i);
  });

  it('consumes a created signature as UNKNOWN when a sibling revoke wins final delivery', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    await secondKeyring.unlock(PASS);
    await firstKeyring.approveConnection(SITE);
    const first = createHostedRouter({
      keyring: firstKeyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const second = createHostedRouter({
      keyring: secondKeyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const request = await park(first, () => first.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE,
      { message: 'created before sibling revoke' },
      SITE,
    ));

    await expect(first.runApprovalCurrent(request.item.id, () => 'created-signature'))
      .resolves.toBe('created-signature');
    await expect(second.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE))
      .resolves.toEqual({ revoked: true });
    await expect(first.settleApproval(request.item.id, true, 'created-signature'))
      .rejects.toThrow(/changed while this request was waiting/i);
    await expect(request.promise).rejects.toMatchObject({
      outcomeUnknown: true,
      signatureOutcomeUnknown: true,
    });
    expect(first.pendingList()).toEqual([]);
  });

  it('consumes an accepted send as UNKNOWN when a sibling revoke wins final delivery', async () => {
    const storage = memStorage();
    const lockManager = sharedLockManager();
    const firstKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    const secondKeyring = createSessionKeyring(storage, { kdfParams: FAST, lockManager });
    await firstKeyring.importMnemonic(MNEMONIC, PASS);
    await secondKeyring.unlock(PASS);
    await firstKeyring.approveConnection(SITE);
    const first = createHostedRouter({
      keyring: firstKeyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const second = createHostedRouter({
      keyring: secondKeyring,
      allowedOrigins: ALLOW,
      approvalTimeoutMs: 5_000,
    });
    const request = await park(first, () => first.handleRequest(
      PAGE_MESSAGES.SEND_KASPA,
      { toAddress: RECIPIENT, sompi: '100' },
      SITE,
    ));
    first.beginSendApproval(request.item.id);
    await expect(first.runApprovalCurrent(request.item.id, () => 'signed-and-broadcast'))
      .resolves.toBe('signed-and-broadcast');
    await expect(second.handleRequest(PAGE_MESSAGES.DISCONNECT, {}, SITE))
      .resolves.toEqual({ revoked: true });
    await expect(first.settleApproval(request.item.id, true, 'a'.repeat(64)))
      .rejects.toThrow(/changed while this request was waiting/i);
    await expect(request.promise).rejects.toMatchObject({
      outcomeUnknown: true,
      txid: 'a'.repeat(64),
    });
    expect(first.pendingList()).toEqual([]);
  });
});

describe('connect is the only thing that mints an account', () => {
  it('gives vault creation more time than a signature while keeping both requests bounded', async () => {
    expect(HOSTED_CONNECT_APPROVAL_TIMEOUT_MS).toBeGreaterThan(HOSTED_APPROVAL_TIMEOUT_MS);
    vi.useFakeTimers();
    try {
      const { router } = setup({ approvalTimeoutMs: 50, connectApprovalTimeoutMs: 500 });
      const connect = router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE);
      connect.catch(() => {});
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(router.pendingList()).toHaveLength(1);
      const id = router.pendingList()[0].id;
      await vi.advanceTimersByTimeAsync(60);
      expect(router.pendingList()).toHaveLength(1);
      await router.settleApproval(id, true);
      await expect(connect).resolves.toEqual([ADDR]);

      const signature = router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE, { message: 'mobile approval' }, SITE);
      signature.catch(() => {});
      await Promise.resolve();
      await Promise.resolve();
      expect(router.pendingList()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(51);
      await expect(signature).rejects.toThrow(/timed out waiting for approval/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('parks, and resolves with the address only after the approval', async () => {
    const { keyring, router } = setup();
    const { promise, item } = await park(router, () => router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE));
    expect(item.kind).toBe(HOSTED_APPROVAL_KINDS.CONNECT);
    expect(item.origin).toBe(SITE);
    expect(keyring.approveConnection).not.toHaveBeenCalled();

    await router.settleApproval(item.id, true);
    await expect(promise).resolves.toEqual([ADDR]);
    expect(keyring.approveConnection).toHaveBeenCalledWith(SITE, {
      vaultFingerprint: 'vault-a',
      accountFingerprint: ADDR,
    });
  });

  it('a decline rejects the call and mints nothing', async () => {
    const { keyring, router } = setup();
    const { promise, item } = await park(router, () => router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE));
    await router.settleApproval(item.id, false);
    await expect(promise).rejects.toThrow(/declined/);
    expect(keyring.approveConnection).not.toHaveBeenCalled();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_ACCOUNTS, {}, SITE)).resolves.toEqual([]);
  });

  it('rejects the site promptly when the wallet changes before connection approval', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5000 });
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE,
    ));
    keyring.vaultFingerprint = 'vault-b';
    keyring.address = 'kaspa:qwalletb';

    await expect(router.settleApproval(item.id, true)).rejects.toThrow(/wallet changed/i);
    await expect(promise).rejects.toThrow(/wallet changed/i);
    expect(router.pendingList()).toHaveLength(0);
    expect(keyring.connected.has(SITE)).toBe(false);
  });

  it('an unanswered request times out into a refusal instead of hanging forever', async () => {
    // Audit W-06: connect no longer borrows approvalTimeoutMs, so the short window is explicit.
    const { router } = setup({ connectApprovalTimeoutMs: 50 });
    const { promise } = await park(router, () => router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE));
    await expect(promise).rejects.toThrow(/timed out/);
    expect(router.pendingList()).toHaveLength(0);
  });

  it('an already-connected site is not asked to approve twice', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    await expect(router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE)).resolves.toEqual([ADDR]);
    expect(router.pendingList()).toHaveLength(0);
  });
});

describe('getPublicKey', () => {
  it('refuses before a connection, so an unconnected site learns nothing', async () => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.GET_PUBLIC_KEY, {}, SITE)).rejects.toThrow(/Not connected/);
  });

  it('answers the connected origin with the account key', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    keyring.publicKeyFor = async () => 'ab'.repeat(32);
    await expect(router.handleRequest(PAGE_MESSAGES.GET_PUBLIC_KEY, {}, SITE)).resolves.toBe('ab'.repeat(32));
  });
});

describe('spending and signing', () => {
  it('both refuse outright before a connection exists', async () => {
    const { router } = setup();
    await expect(router.handleRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: 'x', sompi: '1' }, SITE))
      .rejects.toThrow(/Not connected/);
    await expect(router.handleRequest(PAGE_MESSAGES.SIGN_PSKT, { txJsonString: '{}' }, SITE))
      .rejects.toThrow(/Not connected/);
  });

  it('a signing request parks with the transaction it was given', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_PSKT,
      { txJsonString: '{"inputs":[]}', options: { signInputs: [{ index: 0 }] } },
      SITE,
    ));
    expect(item.kind).toBe(HOSTED_APPROVAL_KINDS.SIGN_PSKT);
    expect(item.payload.txJsonString).toBe('{"inputs":[]}');
    // The RESULT is whatever the approval surface computed; the router only routes it back.
    await router.settleApproval(item.id, true, '{"signed":true}');
    await expect(promise).resolves.toBe('{"signed":true}');
  });

  it('refuses a signing request with no transaction in it', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    await expect(router.handleRequest(PAGE_MESSAGES.SIGN_PSKT, {}, SITE)).rejects.toThrow(/needs a txJsonString/);
  });

  it('a send parks with its destination and amount', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT, sompi: '100' }, SITE,
    ));
    expect(item.kind).toBe(HOSTED_APPROVAL_KINDS.SEND);
    expect(item.payload).toEqual({ toAddress: RECIPIENT, sompi: '100' });
    await router.settleApproval(item.id, true, 'txid-1');
    await expect(promise).resolves.toBe('txid-1');
  });

  it.each([
    [{ toAddress: RECIPIENT, sompi: 'abc' }, /positive integer sompi/i],
    [{ toAddress: RECIPIENT, sompi: '0' }, /positive integer sompi/i],
    [{ toAddress: `${RECIPIENT.slice(0, -1)}q`, sompi: '100' }, /checksum-valid mainnet recipient/i],
    [{ toAddress: 'kaspatest:qinvalid', sompi: '100' }, /checksum-valid mainnet recipient/i],
  ])('rejects malformed send payloads before parking %#', async (payload, message) => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);

    await expect(router.handleRequest(PAGE_MESSAGES.SEND_KASPA, payload, SITE))
      .rejects.toThrow(message);
    expect(router.pendingList()).toEqual([]);
  });

  it('fails a queued signature closed when vault replacement clears the origin connection', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE, { message: 'bind this request to wallet A' }, SITE,
    ));
    keyring.connected.clear();
    await expect(router.assertApprovalCurrent(item.id)).rejects.toThrow(/reconnect/i);
    await expect(router.settleApproval(item.id, true, 'wallet-b-signature')).rejects.toThrow(/reconnect/i);
    expect(router.pendingList()).toHaveLength(0);
    await expect(promise).rejects.toThrow(/reconnect/i);
  });

  it('never lets a queued wallet-A request sign or settle for wallet B', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_PSKT, { txJsonString: '{"inputs":[]}' }, SITE,
    ));
    keyring.address = 'kaspa:qwalletb';
    await expect(router.assertApprovalCurrent(item.id)).rejects.toThrow(/active wallet account changed/i);
    await expect(router.settleApproval(item.id, true, '{"signedBy":"wallet-b"}'))
      .rejects.toThrow(/active wallet account changed/i);
    expect(router.pendingList()).toHaveLength(0);
    await expect(promise).rejects.toThrow(/active wallet account changed/i);
  });

  it('runs the final account check and signing action in one keyring critical section', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE, { message: 'atomic approval' }, SITE,
    ));
    const sign = vi.fn(() => 'signature-a');
    await expect(router.runApprovalCurrent(item.id, sign)).resolves.toBe('signature-a');
    expect(keyring.withConnectedAccount).toHaveBeenCalledWith(SITE, ADDR, expect.any(Function));
    expect(sign).toHaveBeenCalledTimes(1);
    await router.settleApproval(item.id, true, 'signature-a');
    await expect(promise).resolves.toBe('signature-a');
  });

  it('consumes the ordinary approval deadline once send confirmation begins', async () => {
    vi.useFakeTimers();
    try {
      const { keyring, router } = setup({ approvalTimeoutMs: 50 });
      keyring.connected.add(SITE);
      const payment = router.handleRequest(
        PAGE_MESSAGES.SEND_KASPA,
        { toAddress: RECIPIENT, sompi: '100' },
        SITE,
      );
      payment.catch(() => {});
      await Promise.resolve();
      await Promise.resolve();
      const item = router.pendingList()[0];
      expect(router.beginSendApproval(item.id)).toEqual({ started: true });
      await vi.advanceTimersByTimeAsync(500);
      expect(router.pendingList()).toHaveLength(1);
      await router.settleApproval(item.id, true, 'txid-after-post');
      await expect(payment).resolves.toBe('txid-after-post');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never reports cancellation after send confirmation has begun', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT, sompi: '100' }, SITE,
    ));
    router.beginSendApproval(item.id);
    await router.settleApproval(item.id, false);
    await expect(promise).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it('rejects a parked send immediately with its precise UNKNOWN transaction receipt', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT, sompi: '100' }, SITE,
    ));
    const unknown = Object.assign(new Error(
      `The broadcast outcome is UNKNOWN for transaction ${'ab'.repeat(32)}. `
      + `Check https://kaspa.stream/transactions/${'ab'.repeat(32)} before sending again.`,
    ), { outcomeUnknown: true, txid: 'ab'.repeat(32) });

    expect(router.rejectApproval(item.id, unknown)).toEqual({ settled: true, approved: false });
    await expect(promise).rejects.toBe(unknown);
    expect(router.pendingList()).toHaveLength(0);
  });
});

describe('approved but LOCKED: the auto-lock case that killed a real deploy', () => {
  it('a signing request PARKS instead of dying with "Not connected"', async () => {
    // The user this reproduces: connected earlier, wallet auto-locked while they filled the
    // deploy form, clicked Deploy - and was told to call requestAccounts, mid-flow, while
    // their approved connection sat in storage. The request must WAIT for the unlock instead.
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    keyring.locked = true;
    const { promise, item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_PSKT,
      { txJsonString: '{"inputs":[]}', options: { signInputs: [{ index: 0 }] } },
      SITE,
    ));
    expect(item.kind).toBe(HOSTED_APPROVAL_KINDS.SIGN_PSKT);
    // The unlock happened; the approval surface settles it and the site gets its result.
    keyring.locked = false;
    await router.settleApproval(item.id, true, '{"signed":true}');
    await expect(promise).resolves.toBe('{"signed":true}');
  });

  it('a send parks the same way', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    keyring.locked = true;
    const { item } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT, sompi: '5' }, SITE,
    ));
    expect(item.kind).toBe(HOSTED_APPROVAL_KINDS.SEND);
    await router.settleApproval(item.id, false);
  });

  it('reads name the TRUE reason: locked, not unconnected', async () => {
    const { keyring, router } = setup();
    keyring.connected.add(SITE);
    keyring.locked = true;
    await expect(router.handleRequest(PAGE_MESSAGES.GET_BALANCE, {}, SITE))
      .rejects.toThrow(/locked/i);
    await expect(router.handleRequest(PAGE_MESSAGES.GET_PUBLIC_KEY, {}, SITE))
      .rejects.toThrow(/locked/i);
  });

  it('a site that was NEVER approved is still refused while locked', async () => {
    const { keyring, router } = setup();
    keyring.locked = true;
    await expect(router.handleRequest(PAGE_MESSAGES.SIGN_PSKT, { txJsonString: '{}' }, SITE))
      .rejects.toThrow(/Not connected/);
  });
});

describe('queue bounds', () => {
  it('refuses a second identical request from the same origin', async () => {
    const { router } = setup();
    await park(router, () => router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE));
    await expect(router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE))
      .rejects.toThrow(/already has the same request waiting/);
  });

  it('caps the queue so a loop cannot bury the real request', async () => {
    const { keyring, router } = setup({ approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    // Distinct payloads all park under the same kind, so the per-kind guard trips first; that
    // guard IS the cap for a single origin, which is the case that matters.
    await park(router, () => router.handleRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT, sompi: '1' }, SITE));
    await expect(router.handleRequest(PAGE_MESSAGES.SEND_KASPA, { toAddress: RECIPIENT_B, sompi: '2' }, SITE))
      .rejects.toThrow(/already has the same request/);
    router.cancelAll();
  });
});

describe('cancelAll', () => {
  it('refuses everything still waiting when the wallet window goes away', async () => {
    const { router } = setup({ approvalTimeoutMs: 5000 });
    const { promise } = await park(router, () => router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE));
    router.cancelAll();
    await expect(promise).rejects.toThrow(/closed before the request was answered/);
    expect(router.pendingList()).toHaveLength(0);
  });
});

describe('unknown methods', () => {
  it('are refused by name rather than silently ignored', async () => {
    const { router } = setup();
    await expect(router.handleRequest('covex.page.somethingElse', {}, SITE))
      .rejects.toThrow(/does not support/);
  });
});


// Audit W-06 and W-03 (2026-12-16).
describe('audit W-06: connect keeps its own window', () => {
  it('stays parked for the 10 minute connect window when only approvalTimeoutMs is set', async () => {
    vi.useFakeTimers();
    try {
      const { router } = setup({ approvalTimeoutMs: 50 });
      const connect = router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE);
      connect.catch(() => {});
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(router.pendingList()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(HOSTED_CONNECT_APPROVAL_TIMEOUT_MS - 1000);
      expect(router.pendingList()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(router.pendingList()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('audit W-03: a request that came in a link is marked', () => {
  it('a link request carries via link, a browser message carries via message', async () => {
    const a = setup({ approvalTimeoutMs: 5_000 });
    a.router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE, { via: 'link' }).catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(a.router.pendingList()[0]).toMatchObject({ origin: SITE, via: 'link' });
    a.router.cancelAll(new Error('done'));
    const b = setup({ approvalTimeoutMs: 5_000 });
    b.router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE).catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(b.router.pendingList()[0]).toMatchObject({ origin: SITE, via: 'message' });
    b.router.cancelAll(new Error('done'));
  });

  it('a caller cannot pick any other provenance value', async () => {
    const { router } = setup({ approvalTimeoutMs: 5_000 });
    router.handleRequest(PAGE_MESSAGES.REQUEST_ACCOUNTS, {}, SITE, { via: 'official' }).catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(router.pendingList()[0].via).toBe('message');
    router.cancelAll(new Error('done'));
  });
});

describe('resuming a hosted review', () => {
  it('refuses to invoke the signer after wall-clock expiry with timers suspended', async () => {
    let now = 100;
    const { router, keyring } = setup({ now: () => now, approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    const sign = vi.fn();
    const { item, promise } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_PSKT, { txJsonString: '{}' }, SITE,
      { review: { deadline: 120, confirm: async () => { now = 121; } } },
    ));
    await expect(router.runApprovalCurrent(item.id, sign)).rejects.toThrow(/No pending/);
    await expect(promise).rejects.toThrow(/timed out/);
    expect(sign).not.toHaveBeenCalled();
    expect(router.pendingList()).toHaveLength(0);
  });

  it('refuses the wrong account even after a valid return handshake', async () => {
    const { router, keyring } = setup({ approvalTimeoutMs: 5000 });
    keyring.connected.add(SITE);
    const sign = vi.fn();
    const { item, promise } = await park(router, () => router.handleRequest(
      PAGE_MESSAGES.SIGN_MESSAGE, { message: 'isolated test' }, SITE,
      { review: { deadline: Date.now() + 5000, account: 'different', confirm: async () => {} } },
    ));
    await expect(router.runApprovalCurrent(item.id, sign)).rejects.toThrow(/account changed/);
    await expect(promise).rejects.toThrow(/account changed/);
    expect(sign).not.toHaveBeenCalled();
  });
});

describe('immutable and single-use wallet review', () => {
  it('freezes the transaction and requested slots at admission, including before async identity checks', async () => {
    const { router, keyring } = setup({approvalTimeoutMs:5000});
    keyring.connected.add(SITE);
    const payload = {txJsonString:'{"amount":"100"}',options:{signInputs:[{index:0,sighashType:1}]}};
    const original = structuredClone(payload);
    const { item, promise } = await park(router, () => {
      const review = router.handleRequest(PAGE_MESSAGES.SIGN_PSKT,payload,SITE);
      payload.txJsonString = '{"amount":"101"}';
      payload.options.signInputs[0].index = 2;
      return review;
    });
    expect(item.payload).toEqual(original);
    expect(() => { item.payload.options.signInputs[0].index = 1; }).toThrow();
    expect(router.pendingList()[0].payload).toEqual(original);
    router.cancelAll();
    await expect(promise).rejects.toThrow();
  });

  it('consumes even a legacy approval exactly once under competing clicks', async () => {
    const {router,keyring} = setup({approvalTimeoutMs:5000});
    keyring.connected.add(SITE);
    const {item,promise} = await park(router, () => router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE,
      {message:'Confirm account'}, SITE));
    const action = vi.fn(() => 'approved');
    const attempts = await Promise.allSettled([router.runApprovalCurrent(item.id,action),router.runApprovalCurrent(item.id,action)]);
    expect(attempts.map(r => r.status)).toEqual(['fulfilled','rejected']);
    expect(action).toHaveBeenCalledOnce();
    await router.settleApproval(item.id,true,'approved');
    await expect(promise).resolves.toBe('approved');
  });

  it('expires signing permission while a send is waiting for storage without racing a dispatched result', async () => {
    let now = 100;
    const {router,keyring} = setup({now:()=>now,approvalTimeoutMs:1000});
    keyring.connected.add(SITE);
    const {item,promise} = await park(router, () => router.handleRequest(PAGE_MESSAGES.SEND_KASPA,
      {toAddress:RECIPIENT,sompi:'100'}, SITE));
    router.beginSendApproval(item.id);
    now += 1001;
    const sign = vi.fn();
    await expect(router.runApprovalCurrent(item.id,sign)).rejects.toThrow(/expired/i);
    expect(sign).not.toHaveBeenCalled();
    router.rejectApproval(item.id,new Error('review expired'));
    await expect(promise).rejects.toThrow(/expired/i);
  });

  it('checks release freshness before signing and the controller after the asynchronous vault check', async () => {
    const check = vi.fn(() => { throw new Error('Wallet update required'); });
    const verifyBuild = vi.fn(async () => check);
    const {router,keyring} = setup({approvalTimeoutMs:5000,verifyBuild});
    keyring.connected.add(SITE);
    const {item,promise} = await park(router, () => router.handleRequest(PAGE_MESSAGES.SIGN_MESSAGE,
      {message:'Confirm account'}, SITE));
    const sign = vi.fn();
    await expect(router.runApprovalCurrent(item.id,sign)).rejects.toThrow(/update required/);
    expect(verifyBuild).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(sign).not.toHaveBeenCalled();
    router.cancelAll();
    await expect(promise).rejects.toThrow();
  });
});
