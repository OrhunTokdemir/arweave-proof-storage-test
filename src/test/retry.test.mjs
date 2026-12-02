// Offline: which errors retry() treats as transient. A 3-digit run inside a port, URL or id must never count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyError } from '../bench/metrics.mjs';

const T = (e) => classifyError(e).transient;

test('decides by HTTP status when the error carries one', () => {
  assert.equal(T(Object.assign(new Error('x'), { status: 503 })), true);
  assert.deepEqual(classifyError(Object.assign(new Error('x'), { status: 429 })), { throttled: true, transient: true });
  assert.equal(T(Object.assign(new Error('http://127.0.0.1:45123/a: payment required'), { status: 402 })), false);
  assert.equal(T(Object.assign(new Error('x'), { status: 404 })), false);
});

test('message fallback: standalone codes and network errors are transient', () => {
  assert.equal(T(new Error('https://gw.example/abc: HTTP 502')), true);
  assert.equal(T(new Error('Failed to upload file! Error: 503 Service Unavailable')), true);
  assert.equal(classifyError(new Error('Error: 429 Too Many Requests')).throttled, true);
  assert.equal(T(new Error('read ECONNRESET')), true);
  assert.equal(T(new TypeError('fetch failed')), true);
});

test('message fallback: digits inside ports, URLs and ids are not status codes', () => {
  assert.equal(T(new Error('http://127.0.0.1:45123/abc: HTTP 404')), false); // port 45123
  assert.equal(T(new Error('http://127.0.0.1:5000/x: bad json')), false);
  assert.equal(T(new Error('https://arweave.net/aB500xYz_429-Qq: HTTP 404')), false); // id with 500 and 429
  assert.equal(T(new Error('chunk-500.bin missing')), false);
  assert.equal(T(new Error('not enough AR: needs 0.5001 AR')), false);
});
