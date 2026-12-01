// Show Turbo's status for every uploaded tx. FINALIZED = bundle settled on Arweave L1 (permanent).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { UPLOAD_URL } from '../lib/common.mjs';
import { root } from '../lib/paths.mjs';

const outDir = process.argv[2] ?? root('out');
let pending = 0;
for (const proofId of readdirSync(outDir).sort()) {
  const recordPath = join(outDir, proofId, 'upload.json');
  if (!existsSync(recordPath)) continue;
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  console.log(`${proofId.slice(0, 16)}…  index ${record.indexTxId ?? '(not uploaded)'}`);
  for (const id of Object.keys(record.receipts)) {
    const r = await fetch(`${UPLOAD_URL}/tx/${id}/status`);
    const body = r.ok ? await r.json() : { status: `HTTP ${r.status}` };
    if (body.status !== 'FINALIZED') pending++;
    console.log(`  ${id}  ${body.status}${body.bundleId ? `  bundle ${body.bundleId}` : ''}`);
  }
}
console.log(pending ? `${pending} tx not FINALIZED yet (bundling can take hours); re-run later.` : 'All FINALIZED: stored permanently on Arweave.');
