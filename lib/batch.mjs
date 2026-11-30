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

// ---- v2: per-proof zstd + uncompressed header with offsets, so ONE proof can be fetched with an
// HTTP Range request without downloading the whole batch. Layout:
//   u32 LE header length | JSON header | zstd(proof 0) | zstd(proof 1) | ...
// header.files[i] = { name, size, sha256, offset (from start of blob), zsize }
export const BATCH_FORMAT_V2 = 'voter-stark-batch/v2';

export function packBatchV2(files, compressed = files.map((f) => compress(f.bytes))) {
  const entries = files.map((f, i) => ({ name: f.name, size: f.bytes.length, sha256: sha256(f.bytes), zsize: compressed[i].length, offset: 0 }));
  // Offsets depend on the header length, which depends on the offsets' digits: iterate to a fixpoint.
  let hlen = 0;
  for (let k = 0; k < 5; k++) {
    let off = 4 + hlen;
    for (const e of entries) { e.offset = off; off += e.zsize; }
    const next = Buffer.byteLength(JSON.stringify({ format: BATCH_FORMAT_V2, files: entries }));
    if (next === hlen) break;
    hlen = next;
  }
  const header = Buffer.from(JSON.stringify({ format: BATCH_FORMAT_V2, files: entries }));
  if (header.length !== hlen) throw new Error('batch v2 header did not converge');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length);
  return { blob: Buffer.concat([len, header, ...compressed]), header: JSON.parse(header), headerBytes: 4 + header.length };
}

export function parseBatchV2Header(prefix) {
  const hlen = prefix.readUInt32LE(0);
  if (prefix.length < 4 + hlen) return { needed: 4 + hlen };
  const header = JSON.parse(prefix.subarray(4, 4 + hlen).toString('utf8'));
  if (header.format !== BATCH_FORMAT_V2) throw new Error(`unknown batch format ${header.format}`);
  return { header, needed: 4 + hlen };
}

/** Decompress and verify one entry from its zstd bytes. */
export function openBatchV2Entry(entry, zbytes) {
  const bytes = decompress(zbytes);
  if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) throw new Error(`${entry.name}: hash mismatch`);
  return bytes;
}

/** Unpack a whole v2 blob, verifying every proof. */
export function unpackBatchV2(blob) {
  const { header } = parseBatchV2Header(blob);
  return header.files.map((e) => ({ name: e.name, bytes: openBatchV2Entry(e, blob.subarray(e.offset, e.offset + e.zsize)) }));
}
