import { describe, it, expect } from 'vitest';
import {
  formatKas, middleTruncate, groupAddress, historyRows, historyTitle,
  parseAddressBook, addContact, removeContact, contactName, connectedSites, siteLabel, shortTime,
} from '../../../../../wallet/web/walletView.js';

const ME = 'kaspa:qpamkvhgh0kzx50gwvvp5xs8ktmqutcy3dfs9dc3w7lm9rq0zs76vf959mmrp';
const OTHER = 'kaspa:qrk9decfnl4rayeegp6gd3tc6605zavclkpud5jp78axat5namppwt050d57j';
const txid = (c) => c.repeat(64);

describe('wallet view: amounts and addresses', () => {
  it('formats sompi exactly, grouped, with an optional sign', () => {
    expect(formatKas(0)).toBe('0 KAS');
    expect(formatKas('123456789000')).toBe('1,234.56789 KAS');
    expect(formatKas(150000000n, { sign: true })).toBe('+1.5 KAS');
    expect(formatKas(-1n)).toBe('-0.00000001 KAS');
    expect(formatKas('nonsense')).toBe('0 KAS');
  });
  it('truncates in the middle and keeps both ends', () => {
    const t = middleTruncate(ME, 12, 8);
    expect(t.startsWith('kaspa:qpamkv')).toBe(true);
    expect(t.endsWith(ME.slice(-8))).toBe(true);
    expect(t).toContain('…');
    expect(middleTruncate('short')).toBe('short');
  });
  it('groups an address body in fours after the prefix', () => {
    expect(groupAddress('kaspa:abcdefghij')).toBe('kaspa:abcd efgh ij');
  });
});

describe('wallet view: history rows', () => {
  const txs = [
    { transaction_id: txid('a'), is_accepted: true, block_time: 1000, inputs: [{ previous_outpoint_address: OTHER, previous_outpoint_amount: 500 }], outputs: [{ script_public_key_address: ME, amount: 300 }, { script_public_key_address: OTHER, amount: 190 }] },
    { transaction_id: txid('b'), is_accepted: true, block_time: 3000, inputs: [{ previous_outpoint_address: ME, previous_outpoint_amount: 1000 }], outputs: [{ script_public_key_address: OTHER, amount: 600 }, { script_public_key_address: ME, amount: 390 }] },
    { transaction_id: txid('c'), is_accepted: false, block_time: 2000, inputs: [{ previous_outpoint_address: ME, previous_outpoint_amount: 1000 }], outputs: [{ script_public_key_address: ME, amount: 990 }] },
    { transaction_id: 'not-a-txid', inputs: [], outputs: [] },
    { transaction_id: txid('d'), is_accepted: true, block_time: 500, inputs: null, outputs: [{ script_public_key_address: ME, amount: 7, covenant_id: 'ff' }] },
  ];
  const rows = historyRows(txs, [ME]);
  it('drops malformed rows and sorts newest first', () => {
    expect(rows.map((r) => r.txid[0])).toEqual(['b', 'c', 'a', 'd']);
  });
  it('computes the net change and the direction for this wallet', () => {
    const byId = Object.fromEntries(rows.map((r) => [r.txid[0], r]));
    expect(byId.a).toMatchObject({ direction: 'in', netSompi: '300', counterparty: OTHER, accepted: true });
    expect(byId.b).toMatchObject({ direction: 'out', netSompi: '-610', counterparty: OTHER });
    expect(byId.c).toMatchObject({ direction: 'self', netSompi: '-10', counterparty: '', accepted: false });
    expect(byId.d.covenant).toBe(true);
    expect(historyTitle(byId.a)).toBe('Received');
    expect(historyTitle(byId.b)).toBe('Sent');
    expect(historyTitle(byId.c)).toBe('Moved within this wallet');
    expect(historyTitle(byId.d)).toBe('Received from a covenant');
  });
  it('reads a non-list answer as no history', () => {
    expect(historyRows(null, [ME])).toEqual([]);
  });
  it('labels today with the clock and older days with the date', () => {
    const now = new Date(2026, 10, 23, 13, 0).getTime();
    expect(shortTime(new Date(2026, 10, 23, 9, 5).getTime(), now)).toBe('Today 09:05');
    expect(shortTime(new Date(2026, 9, 2, 18, 30).getTime(), now)).toBe('2 Oct 18:30');
    expect(shortTime(0, now)).toBe('Pending');
  });
});

describe('wallet view: address book', () => {
  it('adds, renames by address, sorts and removes contacts', () => {
    let book = addContact([], { name: 'Zed', address: OTHER });
    book = addContact(book, { name: 'Ann', address: ME });
    book = addContact(book, { name: 'Zoe', address: OTHER });
    expect(book.map((e) => e.name)).toEqual(['Ann', 'Zoe']);
    expect(contactName(book, OTHER)).toBe('Zoe');
    expect(removeContact(book, ME)).toEqual([{ name: 'Zoe', address: OTHER }]);
  });
  it('refuses a contact without a name or with a bad address', () => {
    expect(() => addContact([], { name: '', address: ME })).toThrow(/name/);
    expect(() => addContact([], { name: 'x', address: 'kaspa:nope' })).toThrow(/Kaspa address/);
  });
  it('parses stored JSON defensively', () => {
    expect(parseAddressBook('not json')).toEqual([]);
    expect(parseAddressBook(JSON.stringify([{ name: 'A', address: ME }, { name: 'B', address: ME }, { name: 'C', address: 'bad' }]))).toEqual([{ name: 'A', address: ME }]);
  });
});

describe('wallet view: connected sites', () => {
  it('lists live grants only, newest first', () => {
    const sites = connectedSites(JSON.stringify({
      'https://covex.studio': { connectedAt: 10, accountFingerprint: 'abc', generation: 1 },
      'https://old.example': { generation: 2, revokedAt: 20 },
      'https://new.example': { connectedAt: 30, accountFingerprint: 'abc', generation: 0 },
      'not an origin': { connectedAt: 40, accountFingerprint: 'abc' },
    }));
    expect(sites.map((s) => s.origin)).toEqual(['https://new.example', 'https://covex.studio']);
    expect(siteLabel('https://covex.studio')).toBe('covex.studio');
    expect(connectedSites('{')).toEqual([]);
  });
});
