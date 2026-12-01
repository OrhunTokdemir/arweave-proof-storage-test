// Turbo credits paid with Solana DEVNET SOL, on Turbo's dev service (data is NOT permanent).
// Usage:
//   node src/cli/sol-devnet.mjs whoami
//   node src/cli/sol-devnet.mjs topup <SOL> --yes        (devnet SOL -> Turbo dev credits)
//   node src/cli/sol-devnet.mjs upload [proofDir]        (one batch data item; > 5 MiB is charged)
//   node src/cli/sol-devnet.mjs status <txId>
//   node src/cli/sol-devnet.mjs fetch <txId> [proofDir]  (download, verify every proof, byte-compare)
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { TurboFactory, developmentTurboConfiguration } from '@ardrive/turbo-sdk';
import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { loadSolanaKey, solanaAddress, solanaRpcUrl } from '../lib/wallet.mjs';
import { readProofDir, packBatch, unpackBatch, BATCH_FORMAT } from '../lib/batch.mjs';
import { APP_NAME, sha256 } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';

const UPLOAD = developmentTurboConfiguration.uploadServiceConfig.url; // https://upload.services.ar-io.dev
const PAYMENT = developmentTurboConfiguration.paymentServiceConfig.url;
const DEV_GATEWAY = 'https://ar-io.dev';
const OUT = root('out-dev');
const [cmd, arg, arg2] = process.argv.slice(2);
const yes = process.argv.includes('--yes');

const rpc = solanaRpcUrl();
if (/mainnet/i.test(rpc) || /ardrive\.io/.test(UPLOAD)) throw new Error('refusing: this script is for devnet / Turbo dev only');

const key = loadSolanaKey();
const address = solanaAddress(key);
const turbo = TurboFactory.authenticated({
  privateKey: key,
  token: 'solana',
  gatewayUrl: rpc,
  paymentServiceConfig: { url: PAYMENT },
  uploadServiceConfig: { url: UPLOAD },
});
const winc = async () => (await turbo.getBalance()).winc;
const sol = async () => (await new Connection(rpc).getBalance(new PublicKey(address))) / LAMPORTS_PER_SOL;

switch (cmd) {
  case 'whoami': {
    console.log(`solana address : ${address}  (${rpc})`);
    console.log(`devnet SOL     : ${await sol()}`);
    console.log(`turbo dev winc : ${await winc()}  (${UPLOAD})`);
    const info = await (await fetch(`${UPLOAD}/info`)).json();
    console.log(`dev free tier  : ${info.freeTier?.maxItemBytes} B per item, ${info.freeTier?.lifetimeBytes} B lifetime`);
    break;
  }
  case 'topup': {
    const amount = Number(arg);
    if (!(amount > 0)) throw new Error('usage: topup <SOL> --yes');
    const lamports = BigInt(Math.round(amount * LAMPORTS_PER_SOL));
    const quote = await turbo.getWincForToken({ tokenAmount: lamports.toString() });
    console.log(`${amount} devnet SOL ≈ ${quote.winc} winc`);
    if (!yes) { console.log('dry run; add --yes to send the devnet SOL'); break; }
    const before = await winc();
    const res = await turbo.topUpWithTokens({ tokenAmount: lamports.toString() });
    console.log(`top-up tx ${res.id}  status ${res.status}`);
    console.log(`turbo dev winc: ${before} → ${await winc()} (crediting can take a minute; re-run whoami)`);
    break;
  }
  case 'upload': {
    const dir = arg ?? root('uncompressed-ballots');
    const files = readProofDir(dir);
    const { raw, packed } = packBatch(files);
    const cost = (await turbo.getUploadCosts({ bytes: [packed.length] }))[0].winc;
    console.log(`${files.length} proofs, raw ${raw.length} B → zstd ${packed.length} B, list price ${cost} winc`);
    const before = await winc();
    const res = await turbo.upload({
      data: packed,
      dataItemOpts: { tags: [
        { name: 'App-Name', value: APP_NAME },
        { name: 'Format', value: BATCH_FORMAT },
        { name: 'Type', value: 'proof-batch' },
        { name: 'Content-Type', value: 'application/octet-stream' },
        { name: 'Content-Encoding-Custom', value: 'zstd' },
        { name: 'Proof-Count', value: String(files.length) },
        { name: 'Batch-Sha256', value: sha256(packed) },
      ] },
    });
    const after = await winc();
    console.log(`uploaded ${res.id}  charged winc ${res.winc}  balance ${before} → ${after}`);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, `${res.id}.json`), JSON.stringify({ dir, proofs: files.length, bytes: packed.length, receipt: res }, null, 2) + '\n');
    break;
  }
  case 'status': {
    const r = await fetch(`${UPLOAD}/tx/${arg}/status`);
    console.log(r.ok ? await r.json() : `HTTP ${r.status}`);
    break;
  }
  case 'fetch': {
    if (!arg) throw new Error('usage: fetch <txId> [proofDir]');
    const r = await fetch(`${DEV_GATEWAY}/${arg}`);
    if (!r.ok) throw new Error(`${DEV_GATEWAY}/${arg}: HTTP ${r.status} (may not be available yet)`);
    const packed = Buffer.from(await r.arrayBuffer());
    const files = unpackBatch(packed); // verifies every proof's hash
    const outDir = join(root('post-processing-dev'), arg);
    mkdirSync(outDir, { recursive: true });
    let same = 0;
    for (const f of files) {
      writeFileSync(join(outDir, f.name), f.bytes);
      const src = arg2 && join(arg2, f.name);
      if (src && existsSync(src) && readFileSync(src).equals(f.bytes)) same++;
    }
    console.log(`restored ${files.length} proofs to ${outDir} (all hashes OK)` + (arg2 ? `; byte-identical to ${arg2}: ${same}/${files.length}` : ''));
    break;
  }
  default:
    console.log('usage: node src/cli/sol-devnet.mjs whoami | topup <SOL> [--yes] | upload [dir] | status <txId> | fetch <txId> [dir]');
}
