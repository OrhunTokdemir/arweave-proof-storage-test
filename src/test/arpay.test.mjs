// Offline checks of paying mainnet credits with AR (src/lib/arpay.mjs), with a fake Turbo client and wallet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeArPayer, WINSTON_PER_AR } from '../lib/arpay.mjs';

const WINC_PER_AR = 650e9; // fake rate: 1 AR buys 650 B winc

/** A fake Turbo: balance in winc; top-ups are credited after `creditAfterPolls` balance reads (never if Infinity). */
function fakeTurbo({ balance = 0, creditAfterPolls = 1 } = {}) {
  const t = { balance, sent: [], polls: 0, pending: null };
  t.getBalance = async () => {
    if (t.pending && ++t.polls >= creditAfterPolls) { t.balance += t.pending; t.pending = null; }
    return { winc: String(t.balance) };
  };
  t.getWincForToken = async ({ tokenAmount }) => ({ winc: String(Math.floor((Number(tokenAmount) / WINSTON_PER_AR) * WINC_PER_AR)) });
  t.topUpWithTokens = async ({ tokenAmount }) => {
    t.sent.push(Number(tokenAmount));
    t.pending = (t.pending ?? 0) + Math.floor((Number(tokenAmount) / WINSTON_PER_AR) * WINC_PER_AR);
    t.polls = 0;
    return { id: `tx${t.sent.length}`, status: 'pending' };
  };
  return t;
}
const wallet = (ar) => async () => ar * WINSTON_PER_AR;
const fee = async () => 1000; // winston
const opts = (turbo, extra = {}) => ({ turbo, maxAr: 1, walletWinston: wallet(5), feeWinston: fee, pollMs: 1, timeoutMs: 2000, ...extra });

test('no top-up when the credits already cover the cost', async () => {
  const turbo = fakeTurbo({ balance: 1e12 });
  const p = makeArPayer(opts(turbo));
  assert.equal(await p.ensure(5e11), null);
  assert.equal(turbo.sent.length, 0);
  assert.equal(p.spentAr(), 0);
});

test('tops up the shortfall plus 10%, converted at the quoted rate, and waits until credited', async () => {
  const turbo = fakeTurbo({ balance: 1e11, creditAfterPolls: 3 });
  const p = makeArPayer(opts(turbo, { maxAr: 2 })); // ≈ 1.52 AR needed
  const rec = await p.ensure(1e12, 'test');
  const expectedWinston = Math.ceil(((9e11 * 1.1) / WINC_PER_AR) * WINSTON_PER_AR);
  assert.equal(turbo.sent[0], expectedWinston);
  assert.ok(rec.wincAfter >= 1e12, 'balance now covers the need');
  assert.equal(rec.txId, 'tx1');
  assert.ok(rec.creditedMs >= 0);
  assert.equal(p.topups().length, 1);
  assert.ok(Math.abs(p.spentAr() - expectedWinston / WINSTON_PER_AR) < 1e-12);
});

test('refuses a top-up above the cap, and sends nothing', async () => {
  const turbo = fakeTurbo({ balance: 0 });
  const p = makeArPayer(opts(turbo, { maxAr: 0.1 })); // 1e12 winc ≈ 1.69 AR with the margin
  await assert.rejects(p.ensure(1e12), /exceed the cap of 0.1 AR/);
  assert.equal(turbo.sent.length, 0);
});

test('refuses when the wallet has too little AR (top-up + fee), and sends nothing', async () => {
  const turbo = fakeTurbo({ balance: 0 });
  const p = makeArPayer(opts(turbo, { walletWinston: wallet(0.0001) }));
  await assert.rejects(p.ensure(1e11), /not enough AR in the wallet/);
  assert.equal(turbo.sent.length, 0);
});

test('the cap counts everything spent in the run', async () => {
  const turbo = fakeTurbo({ balance: 0 });
  const p = makeArPayer(opts(turbo, { maxAr: 0.2 }));
  await p.ensure(1e11); // ≈ 0.169 AR
  await assert.rejects(p.ensure(2e11), /exceed the cap/); // another ≈ 0.169 AR would pass 0.2
  assert.equal(turbo.sent.length, 1);
});

test('concurrent callers share one top-up', async () => {
  const turbo = fakeTurbo({ balance: 0, creditAfterPolls: 2 });
  const p = makeArPayer(opts(turbo));
  await Promise.all([p.ensure(1e11), p.ensure(1e11), p.ensure(1e11), p.ensure(1e11)]);
  assert.equal(turbo.sent.length, 1);
});

test('a top-up that is not credited in time is reported (and counted as spent)', async () => {
  const turbo = fakeTurbo({ balance: 0, creditAfterPolls: Infinity });
  const p = makeArPayer(opts(turbo, { timeoutMs: 30 }));
  await assert.rejects(p.ensure(1e11), /not credited within/);
  assert.equal(turbo.sent.length, 1);
  assert.ok(p.spentAr() > 0);
});

test('manual buy sends exactly the amount, within the cap', async () => {
  const turbo = fakeTurbo({ balance: 0 });
  const p = makeArPayer(opts(turbo, { maxAr: 0.01 }));
  await p.buy(0.01);
  assert.equal(turbo.sent[0], 0.01 * WINSTON_PER_AR);
  await assert.rejects(p.buy(0.001), /exceed the cap/);
});

test('a cap is required', () => {
  assert.throws(() => makeArPayer({ turbo: fakeTurbo(), maxAr: 0, walletWinston: wallet(1) }), /cap/);
});
