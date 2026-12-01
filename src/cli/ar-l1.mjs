// Native Arweave L1 uploads paid in AR (no Turbo, no free tier, no chunking needed). MAINNET, permanent.
// Usage:
//   node src/cli/ar-l1.mjs quote [proofDir]           balance + price per compressed proof (read-only)
//   node src/cli/ar-l1.mjs upload [proofDir] --yes    one L1 tx per proof; spends real AR
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import Arweave from 'arweave';
import { loadWallet } from '../lib/wallet.mjs';
import { readProofDir } from '../lib/batch.mjs';
import { APP_NAME, compress, sha256 } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';

const [cmd, dirArg] = process.argv.slice(2);
const dir = dirArg && !dirArg.startsWith('--') ? dirArg : root('uncompressed-ballots');
const yes = process.argv.includes('--yes');

const arweave = Arweave.init({ host: 'arweave.net', port: 443, protocol: 'https' });
const jwk = loadWallet();
const address = await arweave.wallets.jwkToAddress(jwk);
const balance = BigInt(await arweave.wallets.getBalance(address));
const ar = (w) => arweave.ar.winstonToAr(w.toString());

const proofs = readProofDir(dir).map((f) => ({ ...f, packed: compress(f.bytes) }));
let total = 0n;
for (const p of proofs) {
  p.price = BigInt(await arweave.transactions.getPrice(p.packed.length));
  total += p.price;
}
console.log(`wallet ${address}: ${ar(balance)} AR`);
for (const p of proofs) console.log(`  ${p.name.slice(0, 16)}…  ${p.packed.length} B  ${ar(p.price)} AR`);
console.log(`total for ${proofs.length} proofs: ${ar(total)} AR`);

if (cmd === 'upload') {
  if (!yes) { console.log('dry run; add --yes to spend AR (permanent, public, irreversible)'); process.exit(0); }
  if (balance < total) throw new Error(`balance ${ar(balance)} AR < needed ${ar(total)} AR`);
  mkdirSync(root('out-l1'), { recursive: true });
  for (const p of proofs) {
    const tx = await arweave.createTransaction({ data: p.packed }, jwk);
    for (const [k, v] of [
      ['App-Name', APP_NAME], ['Type', 'proof-l1'], ['Proof-Id', basename(p.name, '.bin')],
      ['Content-Type', 'application/octet-stream'], ['Content-Encoding-Custom', 'zstd'],
      ['Original-Sha256', sha256(p.bytes)],
    ]) tx.addTag(k, v);
    await arweave.transactions.sign(tx, jwk);
    const uploader = await arweave.transactions.getUploader(tx);
    while (!uploader.isComplete) await uploader.uploadChunk();
    console.log(`  ${p.name.slice(0, 16)}… → ${tx.id}  (fee ${ar(tx.reward)} AR)`);
    writeFileSync(join(root('out-l1'), `${basename(p.name, '.bin')}.json`), JSON.stringify({ txId: tx.id, reward: tx.reward, size: p.packed.length }, null, 2) + '\n');
  }
  console.log('done. L1 txs confirm in ~2–20 min; fetch with https://arweave.net/<txId> then zstd -d.');
} else if (cmd !== 'quote') {
  console.log('usage: node src/cli/ar-l1.mjs quote [dir] | upload [dir] --yes');
}
