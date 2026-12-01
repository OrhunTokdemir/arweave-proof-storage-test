// Benchmark datasets: real ballot proofs up to 2^7, seeded synthetic proofs from 2^8 up.
// Synthetic proofs copy the real size distribution and are AES-CTR keystream bytes (deterministic
// from the seed), generated in memory and never written to disk. Random bytes do not compress,
// so synthetic rows are ~6% larger after zstd than real proofs would be (conservative).
import { createCipheriv, createHash } from 'node:crypto';
import { readProofDir } from '../lib/batch.mjs';
import { compress } from '../lib/common.mjs';

export const REAL_MAX_EXP = 7;
export const DEFAULT_PROOF_DIR = '/home/dogan/Desktop/zkp project related/wasm test/plonky3 test/proofs/ballots';

let realCache = null;
export function realProofs(dir = process.env.BENCH_PROOF_DIR ?? DEFAULT_PROOF_DIR) {
  if (!realCache) {
    realCache = readProofDir(dir);
    if (realCache.length < 2 ** REAL_MAX_EXP) throw new Error(`need ≥ ${2 ** REAL_MAX_EXP} real proofs in ${dir}, found ${realCache.length}`);
  }
  return realCache;
}

export const isSynthetic = (n) => n > 2 ** REAL_MAX_EXP;

function syntheticSize(i) {
  const real = realProofs();
  return real[(i * 7919) % real.length].bytes.length;
}

function syntheticBytes(i, seed) {
  const key = createHash('sha256').update(`voter-stark-bench:${seed}`).digest().subarray(0, 16);
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(i, 12);
  return createCipheriv('aes-128-ctr', key, iv).update(Buffer.alloc(syntheticSize(i)));
}

/** 64-hex pseudo-nullifier, shaped like the real receipt value that names each real proof file. */
export const syntheticNullifier = (i, seed = 1) => createHash('sha256').update(`voter-stark-bench-nullifier:${seed}:${i}`).digest('hex');

/** The n proofs of a dataset: [{ name, bytes }]. */
export function dataset(n, seed = 1) {
  if (!isSynthetic(n)) return realProofs().slice(0, n).map((p) => ({ name: p.name, bytes: p.bytes }));
  return Array.from({ length: n }, (_, i) => ({ name: `${syntheticNullifier(i, seed)}.bin`, bytes: syntheticBytes(i, seed) }));
}

/** Sizes only (raw and zstd), cheap enough for 2^16 without generating data. */
let zCache = null;
export function datasetSizes(n) {
  if (!zCache) {
    const real = realProofs();
    zCache = new Map(real.map((p) => [p.name, compress(p.bytes).length]));
    const sample = syntheticBytes(0, 1);
    zCache.syntheticOverhead = compress(sample).length - sample.length; // zstd frame on incompressible data
  }
  if (!isSynthetic(n)) {
    return realProofs().slice(0, n).map((p) => ({ raw: p.bytes.length, z: zCache.get(p.name) }));
  }
  return Array.from({ length: n }, (_, i) => {
    const raw = syntheticSize(i);
    return { raw, z: raw + zCache.syntheticOverhead };
  });
}
