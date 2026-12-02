// Benchmark datasets. Every run uses ONE source, chosen by the user (`bench --proofs mine|random`, UI radio):
//   mine:   the first n proof files (*.bin) in the proofs folder, proofDir() = BENCH_PROOF_DIR, else
//           <data>/uncompressed-ballots/ (the UI's Proofs card imports files there);
//   random: n generated proofs, deterministic from a seed, built in memory and never written to disk. Sizes come
//           from the measured range of real ballot proofs, and the bytes are made about as hard to compress as
//           real proofs (zstd-19 → ≈ 0.96 of the size), so sizes, chunk counts and costs match real ones.
import { createCipheriv, createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readProofDir } from '../lib/batch.mjs';
import { compress } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';
import { loadEnv } from '../lib/wallet.mjs';

export const SOURCES = ['mine', 'random'];
// Measured on 222 real Plonky3 ballot proofs: 120,176 … 125,864 bytes, zstd-19 ratio 0.959.
export const RANDOM_MIN_BYTES = 120_176;
export const RANDOM_MAX_BYTES = 125_864;
export const REAL_ZSTD_RATIO = 0.959;
// In every 1,000 bytes, the first COPY_BYTES repeat earlier bytes of the same proof: zstd finds those matches and
// nothing else, which brings random bytes (ratio ≈ 1.0) down to ≈ 0.96. Tuned once; checked by datasets.test.mjs.
const COPY_EVERY = 1000;
const COPY_BYTES = 45;

/** The proofs folder ("my proofs"). */
export function proofDir() {
  loadEnv(); // BENCH_PROOF_DIR may be set in .env
  return process.env.BENCH_PROOF_DIR ? resolve(process.env.BENCH_PROOF_DIR) : root('uncompressed-ballots');
}

/** Proof files in the folder, without reading them: [{ name, size }] sorted by name. */
export function listProofs(dir = proofDir()) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.bin')).sort()
    .map((name) => ({ name, size: statSync(join(dir, name)).size }))
    .filter((f) => f.size > 0);
}

let mineCache = null;
function myProofs(n) {
  const dir = proofDir();
  const have = listProofs(dir).length;
  if (n > have) {
    throw new Error(`${n} proofs needed, but the proofs folder has ${have} (${dir}): import more proofs, lower the size, or choose random proofs (--proofs random)`);
  }
  if (!mineCache || mineCache.length < n) mineCache = readProofDir(dir).filter((p) => p.bytes.length > 0);
  return mineCache.slice(0, n);
}

const keyFor = (seed, what) => createHash('sha256').update(`voter-stark-bench:${what}:${seed}`).digest().subarray(0, 16);
const stream = (key, i, len) => {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(i, 12);
  return createCipheriv('aes-128-ctr', key, iv).update(Buffer.alloc(len));
};

/** Size of generated proof i: seeded, uniform over the measured range. */
export function randomSize(i, seed = 1) {
  const r = stream(keyFor(seed, 'size'), i, 4).readUInt32BE(0) / 2 ** 32;
  return RANDOM_MIN_BYTES + Math.floor(r * (RANDOM_MAX_BYTES - RANDOM_MIN_BYTES + 1));
}

/** Generated proof i: random bytes, made about as compressible as a real proof. */
export function randomProof(i, seed = 1, size = randomSize(i, seed)) {
  const b = stream(keyFor(seed, 'bytes'), i, size);
  for (let s = COPY_EVERY; s + COPY_BYTES <= size; s += COPY_EVERY) {
    const from = (b[s] * 256 + b[s + 1]) % (s - COPY_BYTES); // seeded position earlier in this proof
    b.copy(b, s, from, from + COPY_BYTES);
  }
  return b;
}

/** 64-hex pseudo-nullifier, shaped like the real receipt value that names each real proof file. */
export const syntheticNullifier = (i, seed = 1) => createHash('sha256').update(`voter-stark-bench-nullifier:${seed}:${i}`).digest('hex');

const checkSource = (source) => {
  if (!SOURCES.includes(source)) throw new Error(`proof source must be ${SOURCES.join(' or ')}, got ${source}`);
};

/** The n proofs of a dataset: [{ name, bytes }]. */
export function dataset(n, { source, seed = 1 } = {}) {
  checkSource(source);
  if (source === 'mine') return myProofs(n).map((p) => ({ name: p.name, bytes: p.bytes }));
  return Array.from({ length: n }, (_, i) => ({ name: `${syntheticNullifier(i, seed)}.bin`, bytes: randomProof(i, seed) }));
}

let ratioCache = null;
/** zstd ratio of generated proofs, measured once on 8 of them. */
function randomRatio() {
  if (ratioCache == null) {
    let raw = 0, z = 0;
    for (let i = 0; i < 8; i++) { const b = randomProof(i); raw += b.length; z += compress(b).length; }
    ratioCache = z / raw;
  }
  return ratioCache;
}

/** Sizes only (raw and zstd), cheap enough for 2^16: [{ raw, z }]. */
const zCache = new Map();
export function datasetSizes(n, { source, seed = 1 } = {}) {
  checkSource(source);
  if (source === 'mine') {
    return myProofs(n).map((p) => {
      if (!zCache.has(p.name)) zCache.set(p.name, compress(p.bytes).length);
      return { raw: p.bytes.length, z: zCache.get(p.name) };
    });
  }
  const ratio = randomRatio();
  return Array.from({ length: n }, (_, i) => {
    const raw = randomSize(i, seed);
    return { raw, z: Math.ceil(raw * ratio) };
  });
}

/**
 * The source for a bench command: the one asked for, else "mine" when the folder holds enough proofs.
 * Returns { source, note } or throws with what to do; `fallback` (predict only) uses random sizes instead of
 * throwing, and says so in `note`.
 */
export function chooseSource(asked, need, { fallback = false } = {}) {
  if (asked != null) checkSource(asked);
  if (asked === 'random') return { source: 'random', note: null };
  const have = listProofs().length;
  if (have >= need) return { source: 'mine', note: `using your ${have} proofs (${proofDir()})` };
  if (asked === 'mine') throw new Error(`${need} proofs needed, but the proofs folder has ${have} (${proofDir()}): import more proofs, lower the size, or choose random proofs (--proofs random)`);
  const why = `the proofs folder has ${have} proofs, ${need} needed (${proofDir()})`;
  if (fallback) return { source: 'random', note: `${why}: predicting with random proofs of real size` };
  throw new Error(`${why}: import proofs, or choose generated ones with --proofs random`);
}
