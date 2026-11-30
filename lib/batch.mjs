// Batch container: many proofs in one zstd blob, used to test paid (> free-tier) uploads.
// Layout (before compression): u32 LE header length | JSON header | proof bytes back to back.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256, compress, decompress } from './common.mjs';

export const BATCH_FORMAT = 'voter-stark-batch/v1';

export function readProofDir(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.bin')).sort()
    .map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));
}

export function packBatch(files) {
  const header = Buffer.from(JSON.stringify({
    format: BATCH_FORMAT,
    files: files.map((f) => ({ name: f.name, size: f.bytes.length, sha256: sha256(f.bytes) })),
  }));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length);
  const raw = Buffer.concat([len, header, ...files.map((f) => f.bytes)]);
  return { raw, packed: compress(raw) };
}

/** Unpack and verify every file's size and SHA-256. Throws on any mismatch. */
export function unpackBatch(packed) {
  const raw = decompress(packed);
  const hlen = raw.readUInt32LE(0);
  const header = JSON.parse(raw.subarray(4, 4 + hlen).toString('utf8'));
  if (header.format !== BATCH_FORMAT) throw new Error(`unknown batch format ${header.format}`);
  let off = 4 + hlen;
  const files = header.files.map((f) => {
    const bytes = raw.subarray(off, off + f.size);
    off += f.size;
    if (bytes.length !== f.size || sha256(bytes) !== f.sha256) throw new Error(`${f.name}: hash mismatch`);
    return { name: f.name, bytes };
  });
  if (off !== raw.length) throw new Error('trailing bytes in batch');
  return files;
}
