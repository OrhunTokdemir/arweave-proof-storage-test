// Offline checks of the bench math (prediction, per-voter, projection) and of the UI's run-parameter validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { predict } from '../bench/methods.mjs';
import { perVoter, projection, PROJECT_VOTERS } from '../bench/report.mjs';
import { runArgs } from '../ui/args.mjs';

const pricing = {
  dev: { perByte: 1, perItem: 10, freeMaxItem: 0, freeRemaining: 0, freeLifetime: 0, usdPerWinc: 0, wincPerSol: 1e6 },
  main: { perByte: 2, perItem: 100, freeMaxItem: 0, freeRemaining: 0, freeLifetime: 0, usdPerWinc: 1e-6, wincPerAr: 1e9 },
};
const overhead = { solana: { chunk: 1000, index: 900, batch: 1000 }, arweave: { chunk: 1500, index: 1400, batch: 1500 } };

test('predict: one 150 KB proof = 2 chunks + 1 index, every byte and item charged when no free tier is left', () => {
  const p = predict('dev-chunked', [{ raw: 150_000, z: 150_000 }], { pricing, overhead, freeLeft: 0 });
  assert.equal(p.items, 3);
  assert.equal(p.freeItems, 0);
  assert.equal(p.wireBytes, p.payloadBytes + 2 * 1000 + 900);
  assert.equal(p.chargedWinc, p.wireBytes * 1 + 3 * 10);
  assert.equal(p.sol, +(p.chargedWinc / 1e6).toFixed(6));
});

test('predict: items under the free size limit are free while the free allowance lasts', () => {
  const free = { ...pricing, dev: { ...pricing.dev, freeMaxItem: 107_520 } };
  const p = predict('dev-chunked', [{ raw: 150_000, z: 150_000 }], { pricing: free, overhead, freeLeft: 10_000_000 });
  assert.equal(p.freeItems, 3);
  assert.equal(p.chargedWinc, 0);
});

const fixture = {
  pricing,
  runs: [
    { method: 'dev-chunked', exp: 3, n: 8, items: 24, wireMB: 0.96, uploadMs: 1600, chargedWinc: 800, itemsPerSec: 15, concurrency: 8, downloadMBps: 1, identical: 8, total: 8, lookupP50: 900 },
    { method: 'dev-chunked', exp: 4, n: 16, items: 48, wireMB: 1.92, uploadMs: 3200, chargedWinc: 1600, itemsPerSec: 15, concurrency: 8, downloadMBps: 0.1, identical: 10, total: 16, lookupP50: 1000 },
    { method: 'dev-chunked', exp: 5, n: 32, error: 'failed' },
  ],
};

test('perVoter: divides each successful row by its voter count and prices it on mainnet', () => {
  const pv = perVoter(fixture);
  assert.equal(pv.length, 2); // the failed row is skipped
  const r = pv[0];
  assert.equal(r.itemsPerVoter, 3);
  assert.equal(r.wireKBPerVoter, 120);
  assert.equal(r.uploadMsPerVoter, 200);
  assert.equal(r.chargedWincPerVoter, 100);
  const winc = 2 * 120_000 + 100 * 3; // mainnet perByte·wire + perItem·items
  assert.equal(r.mainnetUsdPerVoter, +(winc * 1e-6).toFixed(6));
  assert.equal(r.mainnetArPerVoter, +(winc / 1e9).toFixed(8));
});

test('projection: scales the largest row, restore speed only from a complete restore', () => {
  const pr = projection(fixture);
  assert.deepEqual(pr.map((r) => r.voters), PROJECT_VOTERS);
  const r = pr[0]; // 10,000 voters
  assert.equal(r.wireGB, 1.2); // 120 KB × 10k
  assert.equal(r.uploadHours, +((3 * 10_000) / 15 / 3600).toFixed(2));
  assert.equal(r.restoreHours, +(1.2e9 / 1e6 / 3600).toFixed(2)); // 1 MB/s from 2^3 (2^4 was incomplete)
  assert.equal(r.findP50Ms, 1000); // the largest row's find time, unchanged
  assert.match(r.basis, /2\^4/);
});

test('projection: nothing to project without successful rows', () => {
  assert.deepEqual(projection({ runs: [{ error: 'x' }] }), []);
});

const ok = { methods: ['dev-chunked'], minExp: 3, maxExp: 5, concurrency: 8, proofs: 'random' };

test('runArgs: valid input becomes CLI arguments without --yes', () => {
  const a = runArgs(ok);
  assert.deepEqual(a.slice(0, 3), ['run', '--methods', 'dev-chunked']);
  assert.ok(!a.includes('--yes'));
});

test('runArgs: rejects bad sizes, concurrency, unknown methods and missing ticks', () => {
  assert.throws(() => runArgs({ ...ok, methods: ['rm -rf'] }), /at least one method/);
  assert.throws(() => runArgs({ ...ok, minExp: 2 }), /sizes/);
  assert.throws(() => runArgs({ ...ok, maxExp: 17 }), /sizes/);
  assert.throws(() => runArgs({ ...ok, concurrency: 0 }), /parallel/);
  assert.throws(() => runArgs({ ...ok, maxExp: 12 }), /large run/);
  assert.throws(() => runArgs({ ...ok, methods: ['mainnet-free'] }), /permanent/);
  assert.throws(() => runArgs({ ...ok, methods: ['mainnet-l1'] }), /predict-only/);
  assert.throws(() => runArgs({ ...ok, pay402: true, maxUsdc: 6 }), /USDC/);
});

test('runArgs: the proof source must be chosen (mine or random) and is passed on', () => {
  for (const proofs of [undefined, '', 'real', '--yes', ['mine']]) assert.throws(() => runArgs({ ...ok, proofs }), /choose the proofs/);
  for (const proofs of ['mine', 'random']) {
    const a = runArgs({ ...ok, proofs });
    assert.equal(a[a.indexOf('--proofs') + 1], proofs);
  }
});

test('runArgs: notes are capped and passed as one argument, so they can never act as a flag', () => {
  assert.throws(() => runArgs({ ...ok, notes: 'x'.repeat(501) }), /notes/);
  const a = runArgs({ ...ok, notes: '--yes' });
  assert.ok(a.includes('--notes=--yes'));
  assert.ok(!a.includes('--yes'));
});
