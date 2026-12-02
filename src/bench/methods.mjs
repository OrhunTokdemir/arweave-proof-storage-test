// Storage methods for bench.mjs: layout (what items get written), prediction, write and read.
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import Arweave from 'arweave';
import { createData, ArweaveSigner, HexSolanaSigner } from '@dha-team/arbundles';
import { APP_NAME, FORMAT, MAX_CHUNK_BYTES, compress, split, sha256, reassemble } from '../lib/common.mjs';
import { packBatchV2, parseBatchV2Header, openBatchV2Entry, BATCH_FORMAT_V2 } from '../lib/batch.mjs';
import { now, pool, retry, retryAfterMs, pollUntil, pct, rate, round } from './metrics.mjs';
import { MAIN, DEV, l1Price } from './pricing.mjs';
import { localConfig, MAINNET_PROOF_MISSING } from '../lib/localconfig.mjs';

export const BATCH_SEGMENT_MAX = 256 * 2 ** 20; // one batch data item holds at most 256 MiB
export const GATEWAYS = { dev: 'https://ar-io.dev', main: 'https://turbo-gateway.com', arlocal: 'http://localhost:1984' };
export const MAINNET_READ_GATEWAYS = ['https://arweave.net', 'https://turbo-gateway.com', 'https://ardrive.net'];
// Your own proof already stored on mainnet (index tx, its nullifier, the publishing wallet's address), from the
// git-ignored local.config.json: these identify your wallet, so they are never written into tracked files.
const LOCAL = localConfig();
export const KNOWN_INDEX_TX = LOCAL.mainnetIndexTx;
export const KNOWN_NULLIFIER = LOCAL.mainnetNullifier;
export const KNOWN_PUBLISHER = LOCAL.mainnetPublisher;
const mainnetProofSet = () => Boolean(KNOWN_INDEX_TX && KNOWN_NULLIFIER && KNOWN_PUBLISHER);
export const LOOKUP_SAMPLE = 32; // voters per size who look up their own proof by receipt

// Defaults for time estimates until a measured run exists (overridden by measured medians).
export const DEFAULT_SPEED = { upMBps: 3, itemMs: 400, downMBps: 8, reqMs: 250 };

export const METHODS = {
  'arlocal':      { label: 'ArLocal L1 (local)',            env: 'arlocal', layout: 'chunked', signer: 'l1',      pay: 'minted test AR',          permanent: false, runnable: true },
  'dev-chunked':  { label: 'Turbo dev, chunked (Solana)',   env: 'dev',     layout: 'chunked', signer: 'solana',  pay: 'free tier, then devnet SOL credits', permanent: false, runnable: true },
  // All proofs packed into one item: not the voter use case (each proof must stay a separate item). Kept for comparison.
  'dev-batch':    { label: 'Turbo dev, batch v2 (Solana)',  env: 'dev',     layout: 'batch',   signer: 'solana',  pay: 'free tier, then devnet SOL credits', permanent: false, runnable: true },
  'mainnet-free': { label: 'Turbo mainnet, chunked (Arweave key)', env: 'main', layout: 'chunked', signer: 'arweave', pay: 'free tier, then AR-bought credits', permanent: true, runnable: true, optIn: true },
  'mainnet-l1':   { label: 'Arweave L1, 1 tx per proof (AR)', env: 'l1',    layout: 'l1-proof', signer: 'l1',     pay: 'AR (winston) per tx',     permanent: true, runnable: false },
};

// Election-Id scopes a lookup to one election (here: one bench row); Proof-Id is the nullifier from the voter's receipt.
const electionTag = (electionId) => (electionId ? [{ name: 'Election-Id', value: electionId }] : []);
const chunkTags = (proofId, i, n, hash, electionId) => [
  { name: 'App-Name', value: APP_NAME }, ...electionTag(electionId), { name: 'Format', value: FORMAT }, { name: 'Proof-Id', value: proofId },
  { name: 'Type', value: 'proof-chunk' }, { name: 'Chunk-Index', value: String(i) }, { name: 'Chunk-Count', value: String(n) },
  { name: 'Chunk-Sha256', value: hash }, { name: 'Content-Type', value: 'application/octet-stream' },
  { name: 'Content-Encoding-Custom', value: 'zstd' }, { name: 'Bench', value: 'true' },
];
const indexTags = (proofId, origHash, electionId) => [
  { name: 'App-Name', value: APP_NAME }, ...electionTag(electionId), { name: 'Format', value: FORMAT }, { name: 'Proof-Id', value: proofId },
  { name: 'Type', value: 'proof-index' }, { name: 'Content-Type', value: 'application/json' },
  { name: 'Original-Sha256', value: origHash }, { name: 'Bench', value: 'true' },
];
const batchTags = (count, hash) => [
  { name: 'App-Name', value: APP_NAME }, { name: 'Format', value: BATCH_FORMAT_V2 }, { name: 'Type', value: 'proof-batch' },
  { name: 'Proof-Count', value: String(count) }, { name: 'Batch-Sha256', value: hash },
  { name: 'Content-Type', value: 'application/octet-stream' }, { name: 'Bench', value: 'true' },
];
const SAMPLE_ELECTION = 'e'.repeat(48); // same length as bench election ids
export const SAMPLE_TAGS = { chunk: chunkTags('x'.repeat(64), 0, 2, 'f'.repeat(64), SAMPLE_ELECTION), index: indexTags('x'.repeat(64), 'f'.repeat(64), SAMPLE_ELECTION), batch: batchTags(1024, 'f'.repeat(64)) };

function buildIndex(proofId, original, compressed, chunks, ids) {
  return {
    format: FORMAT, proofId, compression: 'zstd',
    originalSize: original.length, originalSha256: sha256(original),
    compressedSize: compressed.length, compressedSha256: sha256(compressed),
    chunkCount: chunks.length,
    chunks: chunks.map((c, i) => ({ index: i, size: c.length, sha256: sha256(c), txId: ids[i] })),
  };
}
export const proofIdOf = (name) => name.replace(/\.bin$/, '');
/** Arweave-style owner address of a signed data item (what GraphQL `owners` filters on). */
const ownerAddress = (d) => createHash('sha256').update(d.rawOwner).digest('base64url');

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
async function signChunked(proofs, signer, electionId) {
  const items = [];
  const restore = [];
  let owner = null;
  for (const p of proofs) {
    const proofId = proofIdOf(p.name);
    const z = compress(p.bytes);
    const chunks = split(z);
    const ids = [];
    for (const [i, c] of chunks.entries()) {
      const d = createData(c, signer, { tags: chunkTags(proofId, i, chunks.length, sha256(c), electionId) });
      await d.sign(signer);
      ids.push(d.id);
      items.push({ id: d.id, raw: d.getRaw(), kind: 'chunk', payload: c.length });
    }
    const index = Buffer.from(JSON.stringify(buildIndex(proofId, p.bytes, z, chunks, ids)));
    const d = createData(index, signer, { tags: indexTags(proofId, sha256(p.bytes), electionId) });
    await d.sign(signer);
    items.push({ id: d.id, raw: d.getRaw(), kind: 'index', payload: index.length });
    restore.push({ name: p.name, indexId: d.id });
    owner ??= ownerAddress(d);
  }
  return { items, restore, owner };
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
/** Turbo refuses an upload it can't charge for: HTTP 402 / "insufficient balance". */
export const isInsufficientBalance = (e) => /\b402\b|insufficient/i.test(String(e?.message ?? e));

async function turboUpload(turbo, items, concurrency, stats, onInsufficient) {
  const lat = [];
  let winc = 0;
  const t0 = now();
  let done = 0;
  await pool(items, concurrency, async (it) => {
    const t = now();
    const send = () => retry(() => turbo.uploadSignedDataItem({
      dataItemStreamFactory: () => Readable.from(it.raw),
      dataItemSizeFactory: () => it.raw.length,
    }), stats, { tries: 10 });
    let res;
    try { res = await send(); } catch (e) {
      if (!isInsufficientBalance(e)) throw e;
      if (!onInsufficient) throw new Error(`not enough Turbo credits for this upload (${String(e.message ?? e).slice(0, 120)}); top up first or use --pay-ar`);
      await onInsufficient(items.slice(done).reduce((a, x) => a + x.raw.length, 0)); // bytes still to upload
      res = await send();
    }
    done++;
    if (res.id !== it.id) throw new Error(`upload id mismatch ${res.id} != ${it.id}`);
    lat.push(now() - t);
    winc += Number(res.winc ?? 0);
  });
  return { ms: now() - t0, lat, winc };
}

/** L1 upload to ArLocal (chunk txs + index tx per proof). */
async function arlocalWrite(proofs, concurrency, stats, electionId) {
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
      ids.push(await retry(() => post(c, chunkTags(proofId, i, chunks.length, sha256(c), electionId)), stats));
      lat.push(now() - t); items++; payload += c.length;
    }
    const index = Buffer.from(JSON.stringify(buildIndex(proofId, p.bytes, z, chunks, ids)));
    const t = now();
    const indexId = await retry(() => post(index, indexTags(proofId, sha256(p.bytes), electionId)), stats);
    lat.push(now() - t); items++; payload += index.length;
    restore.push({ name: p.name, indexId });
  });
  const ms = now() - t0;
  await fetch(`${GATEWAYS.arlocal}/mine`);
  return { ms, lat, winc: 0, items, payload, wire: payload, signMs, restore, owner: await arweave.wallets.jwkToAddress(jwk) };
}

export async function write(methodId, proofs, ctx) {
  const m = METHODS[methodId];
  const stats = { retries: 0, throttled: 0 };
  if (methodId === 'arlocal') {
    const r = await arlocalWrite(proofs, ctx.concurrency, stats, ctx.electionId);
    return { ...r, stats, electionId: ctx.electionId, doneAt: now(), sampleIds: [r.restore[0].indexId, r.restore.at(-1).indexId] };
  }
  const signer = m.signer === 'solana' ? new HexSolanaSigner(ctx.solanaKey) : new ArweaveSigner(ctx.jwk);
  const turbo = m.env === 'dev' ? ctx.devTurbo : ctx.mainTurbo;
  const ts = now();
  const { items, restore, owner = null } = m.layout === 'batch' ? await signBatch(proofs, signer) : await signChunked(proofs, signer, ctx.electionId);
  const signMs = now() - ts;
  const up = await turboUpload(turbo, items, ctx.concurrency, stats, ctx.onInsufficient);
  return {
    ...up, stats, signMs, restore, owner, electionId: ctx.electionId, doneAt: now(),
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

/** Gateway asked for payment (HTTP 402, x402 egress fee). Recorded as a finding, never paid. */
export class PaymentRequired extends Error {}
export const PAYMENT_REQUIRED_MSG = 'payment required (gateway download limit, HTTP 402)';

async function httpError(r, what) {
  if (r.status === 402) {
    // x402 bodies list what would be accepted: amount (base units), asset, network.
    let asked = null;
    try { const a = (await r.json())?.accepts?.[0]; if (a) asked = `${a.maxAmountRequired ?? '?'} units of ${a.extra?.name ?? a.asset ?? '?'} on ${a.network ?? '?'}`; } catch { /* not JSON */ }
    return Object.assign(new PaymentRequired(`${what}: ${PAYMENT_REQUIRED_MSG}`), { asked, status: 402 });
  }
  await r.body?.cancel();
  const e = new Error(`${what}: HTTP ${r.status}`);
  e.status = r.status; // retry() decides by this, not by digits in the URL
  e.retryAfterMs = retryAfterMs(r);
  return e;
}

const MAINNET_SET = new Set([...MAINNET_READ_GATEWAYS, GATEWAYS.main]);
/** Gateways to try in order: a mainnet gateway falls back to the other mainnet gateways; others stand alone. */
const gatewayOrder = (base, fallbacks) => fallbacks ?? (MAINNET_SET.has(base) ? [base, ...MAINNET_READ_GATEWAYS.filter((g) => g !== base)] : [base]);

/**
 * Try `once(gateway)` on each gateway in order while the answer is HTTP 402 (payment required). Mainnet reads
 * are never paid (x402 takes USDC, not AR); a 402 is recorded in stats.paywalled and the next gateway is tried.
 */
async function withGatewayFallback(base, stats, fallbacks, once) {
  const order = gatewayOrder(base, fallbacks);
  for (let i = 0; i < order.length; i++) {
    try {
      const out = await once(order[i]);
      if (i) stats.gatewaySwitches = (stats.gatewaySwitches ?? 0) + 1;
      return out;
    } catch (e) {
      if (!(e instanceof PaymentRequired) || order.length === 1) throw e;
      (stats.paywalled ??= {})[order[i]] = e.asked ?? 'payment required';
      if (i === order.length - 1) throw e;
    }
  }
}

export async function getBytes(base, id, stats = {}, range, fetchFn = fetch, { fallbacks } = {}) {
  return withGatewayFallback(base, stats, fallbacks, (gw) => retry(async () => {
    const r = await fetchFn(`${gw}/${id}`, range ? { headers: { Range: range } } : undefined);
    if (!r.ok) throw await httpError(r, `${gw}/${id}`);
    return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), gateway: gw };
  }, stats, { tries: 8 }));
}

/** Readable note for rows: which gateways asked for payment and how many reads switched. */
export const fallbackNote = (stats) => (stats.paywalled ? `payment asked by ${Object.entries(stats.paywalled).map(([g, a]) => `${g.replace('https://', '')} (${a})`).join(', ')}; switched gateway ${stats.gatewaySwitches ?? 0}×` : null);

/** Restore every proof, compare to the originals, measure single-proof latency and tamper rejection. */
export async function read(methodId, written, originals, ctx, base = GATEWAYS[METHODS[methodId].env === 'main' ? 'main' : METHODS[methodId].env]) {
  const stats = { retries: 0, throttled: 0 };
  const byName = new Map(originals.map((p) => [p.name, p.bytes]));
  let downloaded = 0, identical = 0, paywalled = 0, verifyMs = 0, tamperRejected = null, rangeSupported = null, singleRangeMs = null, singleRangeBytes = null;
  const perProof = [];
  const t0 = now();
  if (METHODS[methodId].layout === 'batch') {
    for (const seg of written.restore) {
      const { buf } = await getBytes(base, seg.batchId, stats, undefined, ctx.fetch);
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
      let idx, chunks;
      try {
        idx = JSON.parse((await getBytes(base, r.indexId, stats, undefined, ctx.fetch)).buf.toString('utf8'));
        chunks = await Promise.all(idx.chunks.map(async (c) => (await getBytes(base, c.txId, stats, undefined, ctx.fetch)).buf));
      } catch (e) {
        if (e instanceof PaymentRequired) { paywalled++; return; }
        throw e;
      }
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
    readPaywalled: paywalled, readError: paywalled ? `${paywalled}/${originals.length} proofs: ${PAYMENT_REQUIRED_MSG}` : fallbackNote(stats),
    readGatewaySwitches: stats.gatewaySwitches ?? 0,
  };
}

// ---------------------------------------------------------------- find by receipt

/** POST a GraphQL query to a gateway (retries 429/5xx). */
async function gql(base, query, variables, stats = {}, fallbacks) {
  return withGatewayFallback(base, stats, fallbacks, (gw) => retry(async () => {
    const r = await fetch(`${gw}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
    if (!r.ok) throw await httpError(r, `${gw}/graphql`);
    const j = await r.json();
    if (j.errors?.length) throw new Error(`${gw}/graphql: ${j.errors[0].message}`);
    return j.data;
  }, stats, { tries: 8 }));
}

const FIND_QUERY = `query($owners:[String!],$tags:[TagFilter!]){ transactions(owners:$owners, tags:$tags, first:2){ edges{ node{ id } } } }`;

/**
 * What a voter does with their receipt: find the index item of their own proof by its nullifier, filtered by
 * the publisher's address (so nobody else can plant an item under the same tags). Returns the index ids found.
 */
export async function findByReceipt(base, { owner, electionId, nullifier }, stats = {}, { fallbacks } = {}) {
  const tags = [
    { name: 'App-Name', values: [APP_NAME] }, { name: 'Type', values: ['proof-index'] }, { name: 'Proof-Id', values: [nullifier] },
    ...(electionId ? [{ name: 'Election-Id', values: [electionId] }] : []),
  ];
  const data = await gql(base, FIND_QUERY, { owners: [owner], tags }, stats, fallbacks);
  return data.transactions.edges.map((e) => e.node.id);
}

/** Download a proof from its index id and restore it. Returns { bytes, downloaded }. */
export async function fetchProof(base, indexId, stats = {}, fetchFn = fetch, opts = {}) {
  const first = await getBytes(base, indexId, stats, undefined, fetchFn, opts);
  const idx = JSON.parse(first.buf.toString('utf8'));
  // Chunks come from the gateway that served the index (it may have switched after a 402).
  const gw = first.gateway ?? base;
  const chunks = await Promise.all(idx.chunks.map(async (c) => (await getBytes(gw, c.txId, stats, undefined, fetchFn, opts)).buf));
  return { bytes: reassemble(idx, chunks), downloaded: first.buf.length + chunks.reduce((s, c) => s + c.length, 0), index: idx, gateway: gw };
}

/**
 * Wrong-receipt checks: each query must find nothing. An unknown nullifier, the wrong election id and the wrong
 * publisher (a random address) — so one voter cannot pull up another voter's proof, and items planted by any
 * other wallet under the same tags are never returned. Returns { negUnknown, negWrongElection, negWrongOwner, negOk }.
 */
export async function wrongReceiptChecks(base, { owner, electionId, nullifier }, stats = {}) {
  const randomHex = createHash('sha256').update(String(Math.random()) + now()).digest('hex');
  const randomOwner = createHash('sha256').update(randomHex).digest('base64url');
  const none = async (q) => (await findByReceipt(base, q, stats)).length === 0;
  const out = {
    negUnknown: await none({ owner, electionId, nullifier: randomHex }),
    negWrongElection: await none({ owner, electionId: `${electionId ?? 'election'}-wrong`, nullifier }),
    negWrongOwner: await none({ owner: randomOwner, electionId, nullifier }),
  };
  out.negOk = out.negUnknown && out.negWrongElection && out.negWrongOwner;
  return out;
}

const sample = (arr, k) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, k);
};

/**
 * Voter lookup benchmark for one written row: how long until GraphQL finds the newest proof, then for a
 * random sample of voters, time to find (GraphQL by nullifier) and to download + restore their own proof.
 */
export async function lookup(methodId, written, originals, ctx = {}, base = GATEWAYS[METHODS[methodId].env === 'main' ? 'main' : METHODS[methodId].env]) {
  if (METHODS[methodId].layout !== 'chunked' || !written.owner) return {};
  const stats = { retries: 0, throttled: 0 };
  const byName = new Map(originals.map((p) => [p.name, p.bytes]));
  const who = (r) => ({ owner: written.owner, electionId: written.electionId, nullifier: proofIdOf(r.name) });
  const last = written.restore.at(-1);
  const indexed = await pollUntil(async () => (await findByReceipt(base, who(last), stats)).includes(last.indexId), { timeoutMs: 600_000, intervalMs: 2_000 });
  const out = { lookupN: 0, lookupFound: 0, lookupIdentical: 0, gqlIndexedMs: indexed.ok ? round(now() - written.doneAt, 0) : null, lookupPaywalled: 0, lookupError: null };
  if (!indexed.ok) { out.lookupError = 'GraphQL did not index the newest proof within 600 s'; return out; }
  const find = [], dl = [], total = [], bytes = [];
  const picked = sample(written.restore, LOOKUP_SAMPLE);
  for (const r of picked) {
    out.lookupN++;
    try {
      const t0 = now();
      const ids = await findByReceipt(base, who(r), stats);
      const t1 = now();
      if (ids.length !== 1 || ids[0] !== r.indexId) continue; // not found, or ambiguous
      out.lookupFound++;
      const p = await fetchProof(base, ids[0], stats, ctx.fetch);
      const t2 = now();
      find.push(t1 - t0); dl.push(t2 - t1); total.push(t2 - t0); bytes.push(p.downloaded);
      if (p.bytes.equals(byName.get(r.name))) out.lookupIdentical++;
    } catch (e) {
      if (e instanceof PaymentRequired) { out.lookupPaywalled++; continue; }
      out.lookupError = String(e.message ?? e).slice(0, 200);
    }
  }
  if (out.lookupPaywalled) out.lookupError ??= `${out.lookupPaywalled}/${out.lookupN}: ${PAYMENT_REQUIRED_MSG}`;
  out.lookupError ??= fallbackNote(stats);
  let neg = {};
  try { neg = await wrongReceiptChecks(base, who(picked[0]), stats); } catch (e) { out.lookupError ??= `wrong-receipt checks: ${String(e.message ?? e).slice(0, 160)}`; }
  return {
    ...out, ...neg,
    findP50: round(pct(find, 50), 0), findP95: round(pct(find, 95), 0),
    fetchP50: round(pct(dl, 50), 0), fetchP95: round(pct(dl, 95), 0),
    lookupP50: round(pct(total, 50), 0), lookupP95: round(pct(total, 95), 0),
    lookupKB: bytes.length ? round(pct(bytes, 50) / 1000, 1) : null,
    lookupRetries: stats.retries,
  };
}

// Per-gateway comparison tables pin one gateway: a 402 there is that gateway's result, not a reason to switch.
const PIN = (base) => ({ fallbacks: [base] });
const paidNote = (e) => (e instanceof PaymentRequired ? `${PAYMENT_REQUIRED_MSG}${e.asked ? `: asks ${e.asked}` : ''}` : String(e.message ?? e).slice(0, 200));

/** Read-only: the same receipt lookup for the proof already stored on mainnet, from several gateways. */
export async function mainnetLookup(localFile, reps = 3) {
  if (!mainnetProofSet()) return [{ gateway: '—', reps: 0, found: 0, identical: 0, error: MAINNET_PROOF_MISSING }];
  const rows = [];
  for (const base of MAINNET_READ_GATEWAYS) {
    const find = [], total = [];
    let found = 0, identical = 0, err = null;
    for (let i = 0; i < reps; i++) {
      try {
        const t0 = now();
        const ids = await findByReceipt(base, { owner: KNOWN_PUBLISHER, nullifier: KNOWN_NULLIFIER }, {}, PIN(base));
        const t1 = now();
        if (!ids.includes(KNOWN_INDEX_TX)) continue;
        found++;
        const p = await fetchProof(base, KNOWN_INDEX_TX, {}, fetch, PIN(base));
        find.push(t1 - t0); total.push(now() - t0);
        if (!localFile || p.bytes.equals(localFile)) identical++;
      } catch (e) { err = paidNote(e); }
    }
    let neg = {};
    try { neg = await wrongReceiptChecks(base, { owner: KNOWN_PUBLISHER, nullifier: KNOWN_NULLIFIER }); } catch (e) { err ??= `wrong-receipt checks: ${String(e.message ?? e).slice(0, 160)}`; }
    rows.push({
      gateway: base, reps, found, identical, ...neg,
      findColdMs: find.length ? round(find[0], 0) : null, findWarmMs: find.length > 1 ? round(pct(find.slice(1), 50), 0) : null,
      totalColdMs: total.length ? round(total[0], 0) : null, totalWarmMs: total.length > 1 ? round(pct(total.slice(1), 50), 0) : null,
      error: err,
    });
  }
  return rows;
}

/** Read-only mainnet benchmark: restore the already-uploaded proof from several gateways. */
export async function mainnetRead(localFile, reps = 3) {
  if (!mainnetProofSet()) return [{ gateway: '—', reps: 0, identical: 0, error: MAINNET_PROOF_MISSING }];
  const rows = [];
  for (const base of MAINNET_READ_GATEWAYS) {
    const times = [];
    let ok = 0, bytes = 0, err = null, range = null;
    for (let i = 0; i < reps; i++) {
      try {
        const stats = {};
        const t = now();
        const idx = JSON.parse((await getBytes(base, KNOWN_INDEX_TX, stats, undefined, fetch, PIN(base))).buf.toString('utf8'));
        const tIdx = now() - t;
        const chunks = await Promise.all(idx.chunks.map(async (c) => (await getBytes(base, c.txId, stats, undefined, fetch, PIN(base))).buf));
        const restored = reassemble(idx, chunks);
        times.push({ total: now() - t, index: tIdx });
        bytes = chunks.reduce((s, c) => s + c.length, 0);
        if (!localFile || restored.equals(localFile)) ok++;
        if (range === null) range = (await getBytes(base, idx.chunks[0].txId, stats, 'bytes=0-99', fetch, PIN(base))).status === 206;
      } catch (e) { err = paidNote(e); }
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
