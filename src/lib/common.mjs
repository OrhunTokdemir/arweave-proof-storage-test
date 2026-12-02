import { createHash } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib';

export const FORMAT = 'voter-stark-chunks/v1';
export const MAX_CHUNK_BYTES = 100_000; // safety margin under Turbo's 100 KiB free tier
export const APP_NAME = 'voter-stark';
// Mainnet only: data uploaded here is bundled onto Arweave L1 and permanent.
export const UPLOAD_URL = 'https://upload.ardrive.io';
export const GATEWAY_URL = process.env.GATEWAY_URL ?? 'https://arweave.net';

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export const compress = (buf) =>
  zstdCompressSync(buf, {
    params: {
      [constants.ZSTD_c_compressionLevel]: 19,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  });

export const decompress = (buf) => zstdDecompressSync(buf);

/** Split into the fewest equal-sized chunks that are each <= max bytes. */
export function split(buf, max = MAX_CHUNK_BYTES) {
  const n = Math.max(1, Math.ceil(buf.length / max));
  const size = Math.ceil(buf.length / n);
  const chunks = [];
  for (let i = 0; i < n; i++) chunks.push(buf.subarray(i * size, Math.min((i + 1) * size, buf.length)));
  return chunks;
}

/** Reassemble chunks, check every hash, decompress, check the original hash. */
export function reassemble(index, chunkBufs) {
  if (index.format !== FORMAT) throw new Error(`unknown format ${index.format}`);
  if (chunkBufs.length !== index.chunkCount) throw new Error('chunk count mismatch');
  chunkBufs.forEach((b, i) => {
    if (sha256(b) !== index.chunks[i].sha256) throw new Error(`chunk ${i} hash mismatch`);
  });
  const compressed = Buffer.concat(chunkBufs);
  if (sha256(compressed) !== index.compressedSha256) throw new Error('compressed hash mismatch');
  const original = decompress(compressed);
  if (original.length !== index.originalSize || sha256(original) !== index.originalSha256)
    throw new Error('original hash mismatch');
  return original;
}

/** Run notes the user types (device, network): control characters become spaces, at most 500 characters. */
export const cleanNotes = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500);
