// Timing, concurrency, retry, polling and system helpers for bench.mjs.
import os from 'node:os';

export const now = () => performance.now();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

/** Run fn over items with at most `limit` in flight. Results keep input order. */
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Retry on throttling / transient errors with exponential backoff (capped at maxMs).
 * An error carrying `retryAfterMs` (from a Retry-After header) waits at least that long.
 * stats.retries and stats.throttled are incremented.
 */
export async function retry(fn, stats, { tries = 6, baseMs = 500, maxMs = 30_000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e?.message ?? e);
      const throttled = /429|Too Many/i.test(msg);
      const transient = throttled || /5\d\d|ECONNRESET|ETIMEDOUT|fetch failed|socket/i.test(msg);
      if (!transient || attempt >= tries) throw e;
      stats.retries = (stats.retries ?? 0) + 1;
      if (throttled) stats.throttled = (stats.throttled ?? 0) + 1;
      await sleep(Math.max(Math.min(maxMs, baseMs * 2 ** (attempt - 1)), Math.min(e?.retryAfterMs ?? 0, 120_000)));
    }
  }
}

/** Milliseconds from a Retry-After header (seconds or HTTP date), or 0. */
export function retryAfterMs(res) {
  const v = res.headers.get('retry-after');
  if (!v) return 0;
  const s = Number(v);
  if (Number.isFinite(s)) return s * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : 0;
}

/** Poll `check` until it returns a truthy value or the timeout passes. Returns {ok, ms, value}. */
export async function pollUntil(check, { timeoutMs = 300_000, intervalMs = 2_000 } = {}) {
  const t0 = now();
  while (now() - t0 < timeoutMs) {
    try {
      const v = await check();
      if (v) return { ok: true, ms: now() - t0, value: v };
    } catch { /* keep polling */ }
    await sleep(intervalMs);
  }
  return { ok: false, ms: now() - t0, value: null };
}

/** Samples RSS every 200 ms; stop() returns peak MB. */
export function rssSampler() {
  let peak = process.memoryUsage().rss;
  const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 200);
  return { stop: () => { clearInterval(t); return +(peak / 2 ** 20).toFixed(1); } };
}

export function sysInfo() {
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cores: os.cpus().length,
    ramGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
  };
}

export const mb = (bytes) => (bytes == null ? null : +(bytes / 1e6).toFixed(3));
export const rate = (bytes, ms) => (bytes && ms ? +((bytes / 1e6) / (ms / 1000)).toFixed(3) : null);
export const round = (x, d = 1) => (x == null ? null : +x.toFixed(d));
