import { describe, expect, it, vi } from 'vitest';
import { historyRows, parseActivity, acceptanceStatus } from '../../../../../wallet/web/walletView.js';
import { boundedWalletAction } from '../../../../../wallet/web/uiLogic.js';
import { parsePaymentText } from '../../../../../wallet/web/walletExtrasLogic.js';

const txid = 'a1'.repeat(32);
const mine = ['main', 'legacy'];
const payee = 'kaspa:qrk9decfnl4rayeegp6gd3tc6605zavclkpud5jp78axat5namppwt050d57j';
const output = (script_public_key_address, amount) => ({ script_public_key_address, amount });
const input = (previous_outpoint_address, previous_outpoint_amount) => ({previous_outpoint_address, previous_outpoint_amount});
const tx = {
  transaction_id: txid,
  is_accepted: true,
  accepting_block_blue_score:'9007199254740993',
  inputs:[input('legacy','9007199254740993'),input('main',10)],
  outputs:[output('main','9007199254740990'),output(payee,9)],
};

describe('wallet activity and acceptance', () => {
  it('consolidates two owned addresses by id with exact net amounts', () => {
    const rows = historyRows([tx,structuredClone(tx)],mine);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ netSompi:'-13', direction:'out', counterparty:payee, accepted:true });
    expect(historyRows([tx],['different'])).toEqual([]);
  });
  it('preserves a self-transfer fee without choosing a recipient', () => {
    const rows = historyRows([{...tx,outputs:[output('main','9007199254740990')]}],mine);
    expect(rows[0]).toMatchObject({ direction:'self', counterparty:'', netSompi:'-13' });
  });
  it('does not present an arbitrary destination as a repeat payment', () => {
    const outputs = [output('a',1),output('b',2),output('main','9007199254740990')];
    expect(historyRows([{...tx,outputs}],mine)[0].counterparty).toBe('');
  });
  it('signals incomplete or inconsistent activity', () => {
    expect(()=>parseActivity('{"error":"unavailable"}')).toThrow();
    expect(()=>historyRows([tx, {...tx,is_accepted:false}],mine)).toThrow(/disagree/);
  });
  it.each([null, '', NaN, -1, 0.1, 1e17, true, '18446744073709551616'])(
    'rejects malformed or inexact amounts (%s)', amount => {
      expect(()=>historyRows([{...tx,outputs:[output('main',amount)]}],mine)).toThrow(/amount/);
    },
  );
  it('reads numeric u64 tokens exactly in runtimes supporting JSON.parse source', () => {
    const rows = parseActivity('[{"amount":9007199254740993}]');
    if (typeof rows[0].amount === 'number') {
      expect(()=>historyRows([{...tx,outputs:[output('main',rows[0].amount)]}],mine)).toThrow();
    } else {
      expect(rows[0].amount).toBe('9007199254740993');
    }
  });
  it('requires a matching id and explicit chain acceptance', () => {
    expect(acceptanceStatus(txid, {...tx,transaction_id:'ee'.repeat(32)})).toBeNull();
    expect(acceptanceStatus(txid, {...tx,is_accepted:'false'})).toBeNull();
    expect(acceptanceStatus(txid, {...tx,is_accepted:false})).toBeNull();
    expect(acceptanceStatus(txid,tx,{blueScore:'9007199254741002'}).advanced).toBe(false);
    expect(acceptanceStatus(txid,tx,{blueScore:'9007199254741003'}).advanced).toBe(true);
    expect(acceptanceStatus(txid,tx,{blueScore:1e18}).advanced).toBe(false);
  });
});

describe('standalone operation deadlines', () => {
  it('aborts a hung read and rejects a response that lands after a suspension', async () => {
    vi.useFakeTimers();
    try {
      let signal;
      const pending = boundedWalletAction(s => { signal = s; return new Promise(()=>{}); },200);
      const rejected = expect(pending).rejects.toMatchObject({walletTimeout:true});
      await vi.advanceTimersByTimeAsync(201);
      await rejected;
      expect(signal.aborted).toBe(true);
      await expect(boundedWalletAction(async (_signal,deadline) => {
        vi.setSystemTime(deadline+1);
        return 'stale';
      },200)).rejects.toMatchObject({walletTimeout:true});
      await expect(boundedWalletAction(async () => 'current')).resolves.toBe('current');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('rejects ambiguous payment requests without changing the amount', () => {
    for (const suffix of ['?amount=1&amount=2','?amount=','?amount=1?amount=2']) {
      expect(parsePaymentText(payee+suffix).error).toMatch(/amount/);
    }
    expect(parsePaymentText(payee+'?amount=1.00000001').amount).toBe('1.00000001');
  });
});
