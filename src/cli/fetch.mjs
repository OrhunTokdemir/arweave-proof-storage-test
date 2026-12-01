// Download a proof by its index tx id, verify all hashes, and restore the original file.
// Usage: node src/cli/fetch.mjs <indexTxId> [outDir]   (GATEWAY_URL env overrides https://arweave.net)
// Writes <outDir>/<proofId>/{index.json, chunk-<i>.bin, compressed.zst, <proofId>.bin}.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GATEWAY_URL, reassemble } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';

const [indexTx, outDir = root('post-processing')] = process.argv.slice(2);
if (!indexTx) throw new Error('usage: node src/cli/fetch.mjs <indexTxId> [outDir]');

async function get(id) {
  const r = await fetch(`${GATEWAY_URL}/${id}`);
  if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

console.log(`gateway: ${GATEWAY_URL}`);
const indexBytes = await get(indexTx);
const index = JSON.parse(indexBytes.toString('utf8'));
console.log(`index ${indexTx}: ${index.chunkCount} chunks, proof ${index.proofId.slice(0, 16)}…`);
const chunks = await Promise.all(index.chunks.map((c) => get(c.txId)));
chunks.forEach((c, i) => console.log(`  chunk ${i} ${index.chunks[i].txId}: ${c.length} B`));

const dir = join(outDir, index.proofId);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'index.json'), indexBytes);
chunks.forEach((c, i) => writeFileSync(join(dir, `chunk-${i}.bin`), c));
writeFileSync(join(dir, 'compressed.zst'), Buffer.concat(chunks));

const original = reassemble(index, chunks); // throws on any hash mismatch
const path = join(dir, `${index.proofId}.bin`);
writeFileSync(path, original);
console.log(`restored ${path} (${original.length} B) — chunk, compressed and original hashes all OK`);
