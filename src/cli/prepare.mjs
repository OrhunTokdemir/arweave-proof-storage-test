// Offline: compress each proof with zstd-19, split into <=100,000-byte chunks, write index.json.
import { readdirSync, readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { FORMAT, MAX_CHUNK_BYTES, sha256, compress, split, reassemble } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';

const inDir = process.argv[2] ?? root('uncompressed-ballots');
const outDir = process.argv[3] ?? root('out');

const files = readdirSync(inDir).filter((f) => f.endsWith('.bin')).sort();
if (files.length === 0) throw new Error(`no .bin files in ${inDir}`);

for (const file of files) {
  const original = readFileSync(join(inDir, file));
  const proofId = basename(file, '.bin');
  const compressed = compress(original);
  const chunks = split(compressed);

  const index = {
    format: FORMAT,
    proofId,
    compression: 'zstd',
    originalSize: original.length,
    originalSha256: sha256(original),
    compressedSize: compressed.length,
    compressedSha256: sha256(compressed),
    chunkCount: chunks.length,
    chunks: chunks.map((c, i) => ({ index: i, size: c.length, sha256: sha256(c), txId: null })),
  };

  // Self-checks before anything is written.
  for (const c of chunks) if (c.length > MAX_CHUNK_BYTES) throw new Error(`chunk too big: ${c.length}`);
  if (!reassemble(index, chunks).equals(original)) throw new Error('round-trip mismatch');

  const dir = join(outDir, proofId);
  if (existsSync(join(dir, 'upload.json'))) {
    console.log(`${proofId.slice(0, 16)}…  already uploaded (out/${proofId}/upload.json), keeping its tx records`);
    continue;
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  chunks.forEach((c, i) => writeFileSync(join(dir, `chunk-${i}.bin`), c));
  writeFileSync(join(dir, 'index.json'), JSON.stringify(index, null, 2) + '\n');

  const pct = ((1 - compressed.length / original.length) * 100).toFixed(1);
  console.log(
    `${proofId.slice(0, 16)}…  raw ${original.length} → zstd ${compressed.length} (-${pct}%)  ` +
      `→ ${chunks.length} chunks [${chunks.map((c) => c.length).join(', ')}]  round-trip OK`,
  );
}
