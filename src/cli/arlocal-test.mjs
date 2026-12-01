// Offline integration test against a running ArLocal node (fake local Arweave; nothing leaves the machine).
// Start ArLocal first, e.g. `sudo docker run --rm -p 1984:1984 textury/arlocal`, then:
//   node src/cli/arlocal-test.mjs            (ARLOCAL_URL overrides http://localhost:1984)
// Uses a throwaway in-memory key and minted test AR. Uploads the prepared chunks + index from out/
// as L1 transactions, mines, restores byte-for-byte, finds the index by GraphQL tags, and checks
// that a tampered chunk is rejected.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Arweave from 'arweave';
import { APP_NAME, reassemble } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';

const url = new URL(process.env.ARLOCAL_URL ?? 'http://localhost:1984');
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('refusing: ArLocal must be local');
const arweave = Arweave.init({ host: url.hostname, port: Number(url.port || 1984), protocol: url.protocol.replace(':', '') });
const base = url.origin;

try { await fetch(`${base}/info`); } catch { throw new Error(`ArLocal is not running at ${base}`); }

const jwk = await arweave.wallets.generate(); // throwaway, never written to disk
const addr = await arweave.wallets.jwkToAddress(jwk);
await fetch(`${base}/mint/${addr}/1000000000000000`); // 1000 test AR
const mine = () => fetch(`${base}/mine`);

async function post(data, tags) {
  const tx = await arweave.createTransaction({ data }, jwk);
  for (const [k, v] of tags) tx.addTag(k, v);
  await arweave.transactions.sign(tx, jwk);
  const up = await arweave.transactions.getUploader(tx);
  while (!up.isComplete) await up.uploadChunk();
  return tx.id;
}
async function get(id) {
  const r = await fetch(`${base}/${id}`);
  if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

let failures = 0;
const check = (ok, msg) => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failures++; };

for (const proofId of readdirSync(root('out')).sort()) {
  const dir = join(root('out'), proofId);
  if (!existsSync(join(dir, 'index.json'))) continue;
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  console.log(`${proofId.slice(0, 16)}… (${index.chunkCount} chunks)`);

  const common = [['App-Name', APP_NAME], ['Format', index.format], ['Proof-Id', proofId]];
  const local = { ...index, chunks: [] };
  for (const c of index.chunks) {
    const data = readFileSync(join(dir, `chunk-${c.index}.bin`));
    const txId = await post(data, [...common, ['Type', 'proof-chunk'], ['Chunk-Index', String(c.index)], ['Chunk-Count', String(index.chunkCount)]]);
    local.chunks.push({ ...c, txId });
  }
  const indexTx = await post(Buffer.from(JSON.stringify(local)), [...common, ['Type', 'proof-index'], ['Content-Type', 'application/json']]);
  await mine();

  // 1. restore by index tx id
  const idx = JSON.parse((await get(indexTx)).toString('utf8'));
  const chunks = await Promise.all(idx.chunks.map((c) => get(c.txId)));
  const original = readFileSync(join(root('uncompressed-ballots'), `${proofId}.bin`));
  check(reassemble(idx, chunks).equals(original), 'restored proof is byte-identical to the original');

  // 2. discover the index by tags (GraphQL)
  const q = `{ transactions(tags: [{name: "Type", values: ["proof-index"]}, {name: "Proof-Id", values: ["${proofId}"]}]) { edges { node { id } } } }`;
  const gql = await (await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: q }) })).json();
  check(gql.data?.transactions?.edges?.some((e) => e.node.id === indexTx), 'GraphQL tag query finds the index tx');

  // 3. tampering is detected
  const bad = chunks.map((c) => Buffer.from(c));
  bad[0][100] ^= 1;
  let rejected = false;
  try { reassemble(idx, bad); } catch { rejected = true; }
  check(rejected, 'a chunk with one flipped bit is rejected');
}
console.log(failures ? `${failures} check(s) FAILED` : 'all ArLocal checks passed');
process.exit(failures ? 1 : 0);
