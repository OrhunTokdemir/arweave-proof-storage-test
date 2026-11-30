// Storage methods for bench.mjs: layout (what items get written), prediction, write and read.
import { Readable } from 'node:stream';
import Arweave from 'arweave';
import { createData, ArweaveSigner, HexSolanaSigner } from '@dha-team/arbundles';
import { APP_NAME, FORMAT, MAX_CHUNK_BYTES, compress, split, sha256, reassemble } from '../common.mjs';
import { packBatchV2, parseBatchV2Header, openBatchV2Entry, BATCH_FORMAT_V2 } from '../batch.mjs';
import { now, pool, retry, pollUntil, pct, rate, round } from './metrics.mjs';
import { MAIN, DEV, l1Price } from './pricing.mjs';

export const BATCH_SEGMENT_MAX = 256 * 2 ** 20; // one batch data item holds at most 256 MiB
export const GATEWAYS = { dev: 'https://ar-io.dev', main: 'https://turbo-gateway.com', arlocal: 'http://localhost:1984' };
export const MAINNET_READ_GATEWAYS = ['https://arweave.net', 'https://turbo-gateway.com', 'https://ardrive.net'];
export const KNOWN_INDEX_TX = '<index-tx-id>';

// Defaults for time estimates until a measured run exists (overridden by measured medians).
export const DEFAULT_SPEED = { upMBps: 3, itemMs: 400, downMBps: 8, reqMs: 250 };

export const METHODS = {
  'arlocal':      { label: 'ArLocal L1 (local)',            env: 'arlocal', layout: 'chunked', signer: 'l1',      pay: 'minted test AR',          permanent: false, runnable: true },
  'dev-chunked':  { label: 'Turbo dev, chunked (Solana)',   env: 'dev',     layout: 'chunked', signer: 'solana',  pay: 'free tier, then devnet SOL credits', permanent: false, runnable: true },
  'dev-batch':    { label: 'Turbo dev, batch v2 (Solana)',  env: 'dev',     layout: 'batch',   signer: 'solana',  pay: 'free tier, then devnet SOL credits', permanent: false, runnable: true },
  'mainnet-free': { label: 'Turbo mainnet, chunked (Arweave key)', env: 'main', layout: 'chunked', signer: 'arweave', pay: 'free tier, then AR-bought credits', permanent: true, runnable: true, optIn: true },
  'mainnet-l1':   { label: 'Arweave L1, 1 tx per proof (AR)', env: 'l1',    layout: 'l1-proof', signer: 'l1',     pay: 'AR (winston) per tx',     permanent: true, runnable: false },
};

const chunkTags = (proofId, i, n, hash) => [
  { name: 'App-Name', value: APP_NAME }, { name: 'Format', value: FORMAT }, { name: 'Proof-Id', value: proofId },
  { name: 'Type', value: 'proof-chunk' }, { name: 'Chunk-Index', value: String(i) }, { name: 'Chunk-Count', value: String(n) },
  { name: 'Chunk-Sha256', value: hash }, { name: 'Content-Type', value: 'application/octet-stream' },
  { name: 'Content-Encoding-Custom', value: 'zstd' }, { name: 'Bench', value: 'true' },
];
const indexTags = (proofId, origHash) => [
  { name: 'App-Name', value: APP_NAME }, { name: 'Format', value: FORMAT }, { name: 'Proof-Id', value: proofId },
  { name: 'Type', value: 'proof-index' }, { name: 'Content-Type', value: 'application/json' },
  { name: 'Original-Sha256', value: origHash }, { name: 'Bench', value: 'true' },
];
const batchTags = (count, hash) => [
  { name: 'App-Name', value: APP_NAME }, { name: 'Format', value: BATCH_FORMAT_V2 }, { name: 'Type', value: 'proof-batch' },
  { name: 'Proof-Count', value: String(count) }, { name: 'Batch-Sha256', value: hash },
  { name: 'Content-Type', value: 'application/octet-stream' }, { name: 'Bench', value: 'true' },
];
export const SAMPLE_TAGS = { chunk: chunkTags('x'.repeat(64), 0, 2, 'f'.repeat(64)), index: indexTags('x'.repeat(64), 'f'.repeat(64)), batch: batchTags(1024, 'f'.repeat(64)) };

function buildIndex(proofId, original, compressed, chunks, ids) {
  return {
    format: FORMAT, proofId, compression: 'zstd',
    originalSize: original.length, originalSha256: sha256(original),
    compressedSize: compressed.length, compressedSha256: sha256(compressed),
    chunkCount: chunks.length,
    chunks: chunks.map((c, i) => ({ index: i, size: c.length, sha256: sha256(c), txId: ids[i] })),
  };
}
const proofIdOf = (name) => name.replace(/\.bin$/, '');

// ---------------------------------------------------------------- prediction

/** Payload sizes of every item a method writes for a dataset with these zstd sizes. */
function layoutItems(layout, sizes) {
  if (layout === 'l1-proof') return sizes.map((s) => ({ payload: s.z, kind: 'proof' }));
  if (layout === 'chunked') {
    const items = [];
    for (const s of sizes) {
      const n = Math.max(1, Math.ceil(s.z / MAX_CHUNK_BYTES));
      const each = Math.ceil(s.z / n);
      for (let i = 0; i < n; i++) items.push({ payload: Math.min(each, s.z - i * each), kind: 'chunk' });
      // index JSON with real-length placeholders (43-char ids, 64-char hashes)
      const fake = { format: FORMAT, proofId: 'x'.repeat(64), compression: 'zstd', originalSize: s.raw, originalSha256: 'f'.repeat(64), compressedSize: s.z, compressedSha256: 'f'.repeat(64), chunkCount: n, chunks: Array.from({ length: n }, (_, i) => ({ index: i, size: each, sha256: 'f'.repeat(64), txId: 'x'.repeat(43) })) };
      items.push({ payload: Buffer.byteLength(JSON.stringify(fake)), kind: 'index' });
    }
    return items;
  }
  // batch v2: segments of <= 256 MiB; header ~ (name+sha+numbers) per entry
  const items = [];
  let cur = 0, entries = 0;
  const entryBytes = 150; // {"name":"<64>.bin","size":N,"sha256":"<64>","zsize":N,"offset":N}
  const flush = () => { if (entries) items.push({ payload: 4 + 40 + entries * entryBytes + cur, kind: 'batch' }); cur = 0; entries = 0; };
  for (const s of sizes) {
    if (cur + s.z > BATCH_SEGMENT_MAX) flush();
    cur += s.z; entries++;
  }
  flush();
  return items;
}

/** Predict one method for one dataset. `speed` = measured or default throughput. */
export function predict(methodId, sizes, { pricing, overhead, speed = DEFAULT_SPEED, concurrency = 8, freeLeft }) {
  const m = METHODS[methodId];
  const items = layoutItems(m.layout, sizes);
  const ov = m.signer === 'l1' ? 0 : overhead[m.signer][items[0]?.kind ?? 'chunk'];
  const wire = items.map((it) => it.payload + (m.signer === 'l1' ? 0 : overhead[m.signer][it.kind]));
  const payloadBytes = items.reduce((a, it) => a + it.payload, 0);
  const wireBytes = wire.reduce((a, b) => a + b, 0);
  let freeBytes = 0, chargedWinc = 0, winston = 0, freeItems = 0;
  if (m.env === 'dev' || m.env === 'main') {
    const model = pricing[m.env];
    let left = freeLeft ?? model.freeRemaining ?? model.freeLifetime ?? 0;
    for (const w of wire) {
      if (w <= model.freeMaxItem && left >= w) { left -= w; freeBytes += w; freeItems++; }
      else chargedWinc += model.perByte * w + model.perItem;
    }
  } else if (m.env === 'l1') {
    winston = items.reduce((a, it) => a + l1Price(pricing.l1, it.payload), 0);
  }
  const model = pricing[m.env === 'l1' ? 'main' : m.env] ?? null;
  const upS = Math.max(wireBytes / 1e6 / speed.upMBps, (items.length * speed.itemMs) / 1000 / concurrency);
  const reqs = m.layout === 'batch' ? items.length : items.length; // every item is fetched once on restore
  const downS = Math.max(payloadBytes / 1e6 / speed.downMBps, (reqs * speed.reqMs) / 1000 / concurrency);
  const usd = m.env === 'l1' ? (winston / 1e12) * (model.wincPerAr ? (model.usdPerWinc * model.wincPerAr) : 0)
    : model ? chargedWinc * model.usdPerWinc : 0;
  return {
    method: methodId, items: items.length, payloadBytes, wireBytes, headerOverheadPerItem: ov,
    overheadPct: round(((wireBytes - payloadBytes) / payloadBytes) * 100, 2),
    freeItems, freeBytes, chargedWinc: Math.round(chargedWinc), winston: Math.round(winston),
    usd: round(usd, 4),
    sol: m.env === 'dev' && pricing.dev.wincPerSol ? round(chargedWinc / pricing.dev.wincPerSol, 6) : null,
    ar: m.env === 'main' && pricing.main.wincPerAr ? round(chargedWinc / pricing.main.wincPerAr, 6) : m.env === 'l1' ? round(winston / 1e12, 6) : null,
    estUploadS: round(upS, 1), estRetrieveS: round(downS, 1),
  };
}

// ---------------------------------------------------------------- write

/** Sign every item locally (exact wire bytes), returns { items:[{id, raw, kind, payload}], restore }. */
async function signChunked(proofs, signer) {
  const items = [];
  const restore = [];
  for (const p of proofs) {
    const proofId = proofIdOf(p.name);
    const z = compress(p.bytes);
    const chunks = split(z);
    const ids = [];
    for (const [i, c] of chunks.entries()) {
      const d = createData(c, signer, { tags: chunkTags(proofId, i, chunks.length, sha256(c)) });
      await d.sign(signer);
      ids.push(d.id);
      items.push({ id: d.id, raw: d.getRaw(), kind: 'chunk', payload: c.length });
    }
    const index = Buffer.from(JSON.stringify(buildIndex(proofId, p.bytes, z, chunks, ids)));
    const d = createData(index, signer, { tags: indexTags(proofId, sha256(p.bytes)) });
    await d.sign(signer);
    items.push({ id: d.id, raw: d.getRaw(), kind: 'index', payload: index.length });
    restore.push({ name: p.name, indexId: d.id });
  }
  return { items, restore };
}

async function signBatch(proofs, signer) {
  const compressed = proofs.map((p) => compress(p.bytes));
  const segments = [];
  let cur = [];
  let size = 0;
  proofs.forEach((p, i) => {
    if (size + compressed[i].length > BATCH_SEGMENT_MAX && cur.length) { segments.push(cur); cur = []; size = 0; }
    cur.push(i); size += compressed[i].length;
  });
  if (cur.length) segments.push(cur);
  const items = [];
  const restore = [];
  for (const seg of segments) {
    const { blob } = packBatchV2(seg.map((i) => proofs[i]), seg.map((i) => compressed[i]));
    const d = createData(blob, signer, { tags: batchTags(seg.length, sha256(blob)) });
    await d.sign(signer);
    items.push({ id: d.id, raw: d.getRaw(), kind: 'batch', payload: blob.length });
    restore.push({ batchId: d.id, names: seg.map((i) => proofs[i].name) });
  }
  return { items, restore };
}

/** Upload pre-signed items to Turbo. Returns per-item stats and total winc charged. */
async function turboUpload(turbo, items, concurrency, stats) {
  const lat = [];
  let winc = 0;
  const t0 = now();
  await pool(items, concurrency, async (it) => {
    const t = now();
    const res = await retry(() => turbo.uploadSignedDataItem({
      dataItemStreamFactory: () => Readable.from(it.raw),
      dataItemSizeFactory: () => it.raw.length,
    }), stats);
    if (res.id !== it.id) throw new Error(`upload id mismatch ${res.id} != ${it.id}`);
    lat.push(now() - t);
    winc += Number(res.winc ?? 0);
  });
  return { ms: now() - t0, lat, winc };
}

/** L1 upload to ArLocal (chunk txs + index tx per proof). */
async function arlocalWrite(proofs, concurrency, stats) {
  const url = new URL(GATEWAYS.arlocal);
  const arweave = Arweave.init({ host: url.hostname, port: Number(url.port), protocol: 'http' });
  const jwk = await arweave.wallets.generate();
  await fetch(`${GATEWAYS.arlocal}/mint/${await arweave.wallets.jwkToAddress(jwk)}/1000000000000000000`);
  const post = async (data, tags) => {
    const tx = await arweave.createTransaction({ data }, jwk);
    for (const t of tags) tx.addTag(t.name, t.value);
    await arweave.transactions.sign(tx, jwk);
    const up = await arweave.transactions.getUploader(tx);
    while (!up.isComplete) await up.uploadChunk();
    return tx.id;
  };
  const lat = [];
  const restore = [];
  let items = 0, payload = 0, signMs = 0;
  const t0 = now();
  await pool(proofs, concurrency, async (p) => {
    const proofId = proofIdOf(p.name);
    const z = compress(p.bytes);
    const chunks = split(z);
    const ids = [];
    for (const [i, c] of chunks.entries()) {
      const t = now();
      ids.push(await retry(() => post(c, chunkTags(proofId, i, chunks.length, sha256(c))), stats));
      lat.push(now() - t); items++; payload += c.length;
    }
    const index = Buffer.from(JSON.stringify(buildIndex(proofId, p.bytes, z, chunks, ids)));
    const t = now();
    const indexId = await retry(() => post(index, indexTags(proofId, sha256(p.bytes))), stats);
    lat.push(now() - t); items++; payload += index.length;
    restore.push({ name: p.name, indexId });
  });
  const ms = now() - t0;
  await fetch(`${GATEWAYS.arlocal}/mine`);
  return { ms, lat, winc: 0, items, payload, wire: payload, signMs, restore };
}

export async function write(methodId, proofs, ctx) {
  const m = METHODS[methodId];
  const stats = { retries: 0, throttled: 0 };
  if (methodId === 'arlocal') {
    const r = await arlocalWrite(proofs, ctx.concurrency, stats);
    return { ...r, stats, sampleIds: [r.restore[0].indexId, r.restore.at(-1).indexId] };
  }
  const signer = m.signer === 'solana' ? new HexSolanaSigner(ctx.solanaKey) : new ArweaveSigner(ctx.jwk);
  const turbo = m.env === 'dev' ? ctx.devTurbo : ctx.mainTurbo;
  const ts = now();
  const { items, restore } = m.layout === 'batch' ? await signBatch(proofs, signer) : await signChunked(proofs, signer);
  const signMs = now() - ts;
  const up = await turboUpload(turbo, items, ctx.concurrency, stats);
  return {
    ...up, stats, signMs, restore,
    items: items.length,
    payload: items.reduce((a, it) => a + it.payload, 0),
    wire: items.reduce((a, it) => a + it.raw.length, 0),
    sampleIds: [items[0].id, items.at(-1).id],
  };
}

// ---------------------------------------------------------------- availability / status

async function gatewayHas(base, id) {
  const r = await fetch(`${base}/${id}`, { headers: { Range: 'bytes=0-0' } });
  await r.body?.cancel();
  return r.status === 200 || r.status === 206;
}

export async function availability(methodId, ids) {
  const base = GATEWAYS[METHODS[methodId].env === 'main' ? 'main' : METHODS[methodId].env];
  const first = await pollUntil(() => gatewayHas(base, ids[0]), { timeoutMs: 300_000 });
  const last = ids[1] === ids[0] ? first : await pollUntil(() => gatewayHas(base, ids[1]), { timeoutMs: 300_000 });
  return { firstAvailMs: first.ok ? round(first.ms, 0) : null, lastAvailMs: last.ok ? round(last.ms, 0) : null, available: first.ok && last.ok };
}

export async function confirmed(methodId, id) {
  const env = METHODS[methodId].env;
  if (env !== 'dev' && env !== 'main') return { confirmedMs: null, status: null };
  const url = `${(env === 'dev' ? DEV : MAIN).upload}/tx/${id}/status`;
  const r = await pollUntil(async () => {
    const res = await fetch(url);
    if (!res.ok) return null;
    const j = await res.json();
    return ['CONFIRMED', 'FINALIZED'].includes(j.status) ? j.status : null;
  }, { timeoutMs: 180_000, intervalMs: 3_000 });
  return { confirmedMs: r.ok ? round(r.ms, 0) : null, status: r.value };
}

// ---------------------------------------------------------------- read

async function getBytes(base, id, stats, range) {
  return retry(async () => {
    const r = await fetch(`${base}/${id}`, range ? { headers: { Range: range } } : undefined);
    if (!r.ok) throw new Error(`${base}/${id}: HTTP ${r.status}`);
    return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
  }, stats);
}

/** Restore every proof, compare to the originals, measure single-proof latency and tamper rejection. */
export async function read(methodId, written, originals, ctx, base = GATEWAYS[METHODS[methodId].env === 'main' ? 'main' : METHODS[methodId].env]) {
  const stats = { retries: 0, throttled: 0 };
  const byName = new Map(originals.map((p) => [p.name, p.bytes]));
  let downloaded = 0, identical = 0, verifyMs = 0, tamperRejected = null, rangeSupported = null, singleRangeMs = null, singleRangeBytes = null;
  const perProof = [];
  const t0 = now();
  if (METHODS[methodId].layout === 'batch') {
    for (const seg of written.restore) {
      const { buf } = await getBytes(base, seg.batchId, stats);
      downloaded += buf.length;
      const tv = now();
      const { header } = parseBatchV2Header(buf);
      for (const e of header.files) {
        const bytes = openBatchV2Entry(e, buf.subarray(e.offset, e.offset + e.zsize));
        if (bytes.equals(byName.get(e.name))) identical++;
      }
      verifyMs += now() - tv;
      if (tamperRejected === null) {
        const e = header.files[0];
        const bad = Buffer.from(buf.subarray(e.offset, e.offset + e.zsize));
        bad[Math.floor(bad.length / 2)] ^= 1;
        try { openBatchV2Entry(e, bad); tamperRejected = false; } catch { tamperRejected = true; }
      }
    }
    // Single proof via Range: 4-byte length, header, then one entry.
    const seg = written.restore[0];
    const ts = now();
    const a = await getBytes(base, seg.batchId, stats, 'bytes=0-3');
    rangeSupported = a.status === 206;
    const hlen = a.buf.readUInt32LE(0);
    const h = await getBytes(base, seg.batchId, stats, `bytes=0-${3 + hlen}`);
    const { header } = parseBatchV2Header(h.buf);
    const e = header.files[Math.floor(header.files.length / 2)];
    const p = await getBytes(base, seg.batchId, stats, `bytes=${e.offset}-${e.offset + e.zsize - 1}`);
    const zb = p.status === 206 ? p.buf : p.buf.subarray(e.offset, e.offset + e.zsize);
    openBatchV2Entry(e, zb);
    singleRangeMs = round(now() - ts, 0);
    singleRangeBytes = (rangeSupported ? 4 + h.buf.length + p.buf.length : a.buf.length + h.buf.length + p.buf.length);
  } else {
    await pool(written.restore, ctx.concurrency, async (r) => {
      const t = now();
      const idx = JSON.parse((await getBytes(base, r.indexId, stats)).buf.toString('utf8'));
      const chunks = await Promise.all(idx.chunks.map(async (c) => (await getBytes(base, c.txId, stats)).buf));
      downloaded += chunks.reduce((s, c) => s + c.length, 0) + JSON.stringify(idx).length;
      const tv = now();
      const bytes = reassemble(idx, chunks);
      verifyMs += now() - tv;
      if (bytes.equals(byName.get(r.name))) identical++;
      perProof.push(now() - t);
      if (tamperRejected === null) {
        const bad = chunks.map((c) => Buffer.from(c));
        bad[0][Math.floor(bad[0].length / 2)] ^= 1;
        try { reassemble(idx, bad); tamperRejected = false; } catch { tamperRejected = true; }
      }
    });
  }
  const ms = now() - t0;
  return {
    downloadMs: round(ms, 0), downloadBytes: downloaded, downloadMBps: rate(downloaded, ms),
    verifyMs: round(verifyMs, 0), identical, total: originals.length, tamperRejected,
    singleProofMs: perProof.length ? round(pct(perProof, 50), 0) : null,
    singleProofP95Ms: perProof.length ? round(pct(perProof, 95), 0) : null,
    rangeSupported, singleRangeMs, singleRangeBytes, readRetries: stats.retries, readThrottled: stats.throttled,
  };
}

/** Read-only mainnet benchmark: restore the already-uploaded proof from several gateways. */
export async function mainnetRead(localFile, reps = 3) {
  const rows = [];
  for (const base of MAINNET_READ_GATEWAYS) {
    const times = [];
    let ok = 0, bytes = 0, err = null, range = null;
    for (let i = 0; i < reps; i++) {
      try {
        const stats = {};
        const t = now();
        const idx = JSON.parse((await getBytes(base, KNOWN_INDEX_TX, stats)).buf.toString('utf8'));
        const tIdx = now() - t;
        const chunks = await Promise.all(idx.chunks.map(async (c) => (await getBytes(base, c.txId, stats)).buf));
        const restored = reassemble(idx, chunks);
        times.push({ total: now() - t, index: tIdx });
        bytes = chunks.reduce((s, c) => s + c.length, 0);
        if (!localFile || restored.equals(localFile)) ok++;
        if (range === null) range = (await getBytes(base, idx.chunks[0].txId, stats, 'bytes=0-99')).status === 206;
      } catch (e) { err = String(e.message ?? e); }
    }
    const totals = times.map((x) => x.total);
    rows.push({
      gateway: base, reps, identical: ok, bytes,
      coldMs: totals.length ? round(totals[0], 0) : null,
      warmMedianMs: totals.length > 1 ? round(pct(totals.slice(1), 50), 0) : null,
      indexMs: times.length ? round(times[0].index, 0) : null,
      MBps: totals.length ? rate(bytes, pct(totals, 50)) : null,
      rangeSupported: range, error: err,
    });
  }
  return rows;
}
