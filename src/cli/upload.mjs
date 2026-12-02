// Upload prepared chunks + index to Arweave (mainnet, permanent) via Turbo's free tier.
// Usage: node src/cli/upload.mjs [outDir] [--allow-paid] [--pay-ar --max-ar <AR>]   (key from .env, or WALLET=/path/to/jwk.json)
//   --allow-paid: spend existing Turbo credits when an item is not free.
//   --pay-ar --max-ar <AR>: also buy missing credits with real AR from the same wallet, up to the cap.
// Resumable: tx ids are saved after every upload, finished items are skipped on re-run.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { TurboFactory } from '@ardrive/turbo-sdk';
import { APP_NAME, UPLOAD_URL, MAX_CHUNK_BYTES } from '../lib/common.mjs';
import { loadWallet } from '../lib/wallet.mjs';
import { root } from '../lib/paths.mjs';
import { makeArPayer, arWalletWinston } from '../lib/arpay.mjs';
import { isInsufficientBalance } from '../bench/methods.mjs';

const args = process.argv.slice(2);
const optAt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const outDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--max-ar') ?? root('out');
const payAr = args.includes('--pay-ar');
const maxAr = Number(optAt('max-ar'));
if (payAr && !(maxAr > 0)) throw new Error('--pay-ar needs --max-ar <cap in AR>, e.g. --max-ar 0.01');
const allowPaid = args.includes('--allow-paid') || payAr;

if (new URL(UPLOAD_URL).host !== 'upload.ardrive.io') throw new Error('refusing: not the Turbo mainnet upload service');

const info = await (await fetch(`${UPLOAD_URL}/info`)).json();
const freeMax = info.freeTier?.maxItemBytes ?? info.freeUploadLimitBytes;
console.log(`Turbo free tier: ≤${freeMax} B per item, ${info.freeTier?.lifetimeBytes ?? '?'} B lifetime per wallet`);
// Signed data item = payload + headers (signature, owner, tags), ~1.1 KB for an Arweave key.
if (MAX_CHUNK_BYTES + 4096 > freeMax) throw new Error(`chunk limit ${MAX_CHUNK_BYTES} too close to free limit ${freeMax}`);

const jwk = loadWallet();
const turbo = TurboFactory.authenticated({
  privateKey: jwk,
  uploadServiceConfig: { url: UPLOAD_URL },
});
const arPayer = payAr ? makeArPayer({ turbo, maxAr, walletWinston: () => arWalletWinston(jwk), log: (l) => console.log(`  ${l}`) }) : null;

// Sizes of every item still to upload (chunks + index per proof), so one AR top-up can cover all of them.
const pending = [];
for (const proofId of readdirSync(outDir).sort()) {
  const ip = join(outDir, proofId, 'index.json');
  const rp = join(outDir, proofId, 'upload.json');
  if (!existsSync(ip) || (existsSync(rp) && JSON.parse(readFileSync(rp, 'utf8')).indexTxId)) continue;
  const idx = JSON.parse(readFileSync(ip, 'utf8'));
  for (const c of idx.chunks) if (!c.txId) pending.push(c.size + 1500); // + signed-item headers and tags
  pending.push(Buffer.byteLength(JSON.stringify(idx)) + 1500);
}
let done = 0;

async function upload(data, tags) {
  try { return await turbo.upload({ data, dataItemOpts: { tags } }); } catch (e) {
    if (!isInsufficientBalance(e)) throw e;
    if (!arPayer) throw new Error(`not enough Turbo credits (${String(e.message ?? e).slice(0, 120)}). Top up (bench topup-ar <AR> --yes) or add --pay-ar --max-ar <cap>.`);
    const costs = await turbo.getUploadCosts({ bytes: pending.slice(done) });
    const winc = costs.reduce((a, x) => a + Number(x.winc), 0);
    await arPayer.ensure(winc, `remaining ${pending.length - done} items`);
    return turbo.upload({ data, dataItemOpts: { tags } });
  }
}

async function put(data, tags, label) {
  const res = await upload(data, tags);
  done++;
  console.log(`  ${label}: ${res.id}  (${data.length} B, winc ${res.winc})`);
  if (res.winc !== '0' && !allowPaid) {
    throw new Error(`${label} was charged ${res.winc} winc (free tier used up?). Stopping; re-run with --allow-paid to continue.`);
  }
  return res;
}

let uploadedBytes = 0;
for (const proofId of readdirSync(outDir).sort()) {
  const dir = join(outDir, proofId);
  const indexPath = join(dir, 'index.json');
  const recordPath = join(dir, 'upload.json');
  if (!existsSync(indexPath)) continue;
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : { receipts: {} };
  if (record.indexTxId) { console.log(`${proofId.slice(0, 16)}… already uploaded: index ${record.indexTxId}`); continue; }
  console.log(`${proofId.slice(0, 16)}…`);

  const common = [
    { name: 'App-Name', value: APP_NAME },
    { name: 'Format', value: index.format },
    { name: 'Proof-Id', value: proofId },
  ];
  for (const c of index.chunks) {
    if (c.txId) continue;
    const data = readFileSync(join(dir, `chunk-${c.index}.bin`));
    const res = await put(data, [
      ...common,
      { name: 'Content-Type', value: 'application/octet-stream' },
      { name: 'Content-Encoding-Custom', value: 'zstd' },
      { name: 'Type', value: 'proof-chunk' },
      { name: 'Chunk-Index', value: String(c.index) },
      { name: 'Chunk-Count', value: String(index.chunkCount) },
      { name: 'Chunk-Sha256', value: c.sha256 },
    ], `chunk ${c.index}`);
    c.txId = res.id;
    record.receipts[res.id] = res;
    uploadedBytes += data.length;
    writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n');
    writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
  }

  const indexBytes = Buffer.from(JSON.stringify(index));
  const res = await put(indexBytes, [
    ...common,
    { name: 'Content-Type', value: 'application/json' },
    { name: 'Type', value: 'proof-index' },
    { name: 'Original-Sha256', value: index.originalSha256 },
  ], 'index');
  record.indexTxId = res.id;
  record.receipts[res.id] = res;
  uploadedBytes += indexBytes.length;
  writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
  console.log(`  → handle for this proof: ${res.id}`);
}
console.log(`Uploaded ${uploadedBytes} B this run. Check permanence with: node src/cli/status.mjs`);
if (arPayer?.topups().length) console.log(`AR spent on credits: ${arPayer.spentAr()} AR in ${arPayer.topups().length} top-up(s): ${arPayer.topups().map((t) => t.txId).join(', ')}`);
