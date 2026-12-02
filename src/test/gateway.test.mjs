// Offline: a read that gets HTTP 402 (payment required) switches to the next gateway and records what was asked.
// Two throwaway HTTP servers on 127.0.0.1 stand in for gateways.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getBytes, fallbackNote, PaymentRequired, isInsufficientBalance } from '../bench/methods.mjs';

const ASK = { x402Version: 1, accepts: [{ network: 'base', maxAmountRequired: '1234', asset: '0xabc', extra: { name: 'USDC' } }] };
let paywall, free;
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });
const url = (s) => `http://127.0.0.1:${s.address().port}`;

before(async () => {
  paywall = await listen((req, res) => { res.writeHead(402, { 'content-type': 'application/json' }); res.end(JSON.stringify(ASK)); });
  free = await listen((req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(`data for ${req.url}`); });
});
after(() => { for (const s of [paywall, free]) { s.closeAllConnections(); s.close(); } });

test('402 on the first gateway → served by the next one, payment ask recorded', async () => {
  const stats = {};
  const r = await getBytes(url(paywall), 'abc', stats, undefined, fetch, { fallbacks: [url(paywall), url(free)] });
  assert.equal(r.buf.toString(), 'data for /abc');
  assert.equal(r.gateway, url(free));
  assert.equal(stats.gatewaySwitches, 1);
  assert.match(stats.paywalled[url(paywall)], /1234 units of USDC on base/);
  assert.match(fallbackNote(stats), /payment asked by http:\/\/127\.0\.0\.1:\d+ \(1234 units of USDC on base\); switched gateway 1×/);
});

test('no switch needed → no note', async () => {
  const stats = {};
  await getBytes(url(free), 'x', stats, undefined, fetch, { fallbacks: [url(free), url(paywall)] });
  assert.equal(stats.gatewaySwitches, undefined);
  assert.equal(fallbackNote(stats), null);
});

test('a pinned gateway (one entry) reports the 402 instead of switching', async () => {
  await assert.rejects(getBytes(url(paywall), 'x', {}, undefined, fetch, { fallbacks: [url(paywall)] }), (e) => e instanceof PaymentRequired && /1234/.test(e.asked));
});

test('every gateway asking for payment → PaymentRequired', async () => {
  const stats = {};
  await assert.rejects(getBytes(url(paywall), 'x', stats, undefined, fetch, { fallbacks: [url(paywall), url(paywall)] }), PaymentRequired);
});

test('Turbo "insufficient balance" errors are recognised', () => {
  assert.ok(isInsufficientBalance(new Error('Failed to upload file! Error: 402 Insufficient balance')));
  assert.ok(isInsufficientBalance('Insufficient balance for upload'));
  assert.ok(!isInsufficientBalance(new Error('HTTP 429 Too Many Requests')));
});
