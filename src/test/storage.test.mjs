// Offline checks of the storage format: compress → split → restore, and that tampering is caught.
// No network, no .env. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { FORMAT, MAX_CHUNK_BYTES, compress, split, reassemble, sha256, cleanNotes } from '../lib/common.mjs';
import { packBatchV2, unpackBatchV2 } from '../lib/batch.mjs';
import { syntheticNullifier } from '../bench/datasets.mjs';

/** Build the index exactly like prepare.mjs / the bench do (tx ids are placeholders here). */
function prepare(original) {
  const z = compress(original);
  const chunks = split(z);
  const index = {
    format: FORMAT, proofId: 'test', compression: 'zstd',
    originalSize: original.length, originalSha256: sha256(original),
    compressedSize: z.length, compressedSha256: sha256(z),
    chunkCount: chunks.length,
    chunks: chunks.map((c, i) => ({ index: i, size: c.length, sha256: sha256(c), txId: 'x'.repeat(43) })),
  };
  return { index, chunks: chunks.map((c) => Buffer.from(c)) };
}

test('a ~120 KB proof round-trips byte for byte, every chunk ≤ 100,000 B', () => {
  const proof = randomBytes(122_410); // STARK proofs are close to random: same size class as a real one
  const { index, chunks } = prepare(proof);
  assert.equal(chunks.length, 2);
  for (const c of chunks) assert.ok(c.length <= MAX_CHUNK_BYTES, `chunk of ${c.length} B`);
  assert.ok(reassemble(index, chunks).equals(proof));
});

test('small and large inputs split into the fewest equal chunks', () => {
  assert.equal(split(Buffer.alloc(10)).length, 1);
  assert.equal(split(Buffer.alloc(MAX_CHUNK_BYTES)).length, 1);
  assert.equal(split(Buffer.alloc(MAX_CHUNK_BYTES + 1)).length, 2);
  const parts = split(Buffer.alloc(250_000));
  assert.equal(parts.length, 3);
  assert.equal(parts.reduce((a, p) => a + p.length, 0), 250_000);
});

test('a flipped byte in a chunk is rejected', () => {
  const { index, chunks } = prepare(randomBytes(122_410));
  chunks[1][100] ^= 0x01;
  assert.throws(() => reassemble(index, chunks), /chunk 1 hash mismatch/);
});

test('a wrong hash in the index is rejected', () => {
  const { index, chunks } = prepare(randomBytes(50_000));
  index.originalSha256 = 'f'.repeat(64);
  assert.throws(() => reassemble(index, chunks), /original hash mismatch/);
});

test('missing chunks and unknown formats are rejected', () => {
  const { index, chunks } = prepare(randomBytes(150_000));
  assert.throws(() => reassemble(index, chunks.slice(0, 1)), /chunk count mismatch/);
  assert.throws(() => reassemble({ ...index, format: 'other/v9' }, chunks), /unknown format/);
});

test('batch v2 packs and unpacks many proofs, and catches tampering', () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ name: `${syntheticNullifier(i)}.bin`, bytes: randomBytes(1000 + i) }));
  const { blob } = packBatchV2(files);
  const out = unpackBatchV2(blob);
  assert.equal(out.length, 5);
  out.forEach((f, i) => { assert.equal(f.name, files[i].name); assert.ok(f.bytes.equals(files[i].bytes)); });
  const bad = Buffer.from(blob);
  bad[bad.length - 10] ^= 0xff;
  assert.throws(() => unpackBatchV2(bad));
});

test('synthetic nullifiers are deterministic 64-hex values', () => {
  assert.equal(syntheticNullifier(0), syntheticNullifier(0));
  assert.notEqual(syntheticNullifier(0), syntheticNullifier(1));
  assert.notEqual(syntheticNullifier(0, 1), syntheticNullifier(0, 2));
  assert.match(syntheticNullifier(123), /^[0-9a-f]{64}$/);
});

test('run notes lose control characters and are capped at 500 characters', () => {
  assert.equal(cleanNotes('laptop\nwifi\t5 GHz'), 'laptop wifi 5 GHz');
  assert.equal(cleanNotes('x'.repeat(600)).length, 500);
  assert.equal(cleanNotes(null), '');
});
