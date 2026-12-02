// Markdown, CSV and HTML reports from a bench results object (plain tables, no styling flair).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { METHODS } from './methods.mjs';

const fmt = (v) => (v === null || v === undefined ? '—' : typeof v === 'boolean' ? (v ? '✓' : '✗') : typeof v === 'number' ? (Number.isInteger(v) ? v.toLocaleString('en-US') : String(v)) : String(v));

export const PREDICT_COLS = [
  ['exp', '2^'], ['n', 'proofs'], ['data', 'data'], ['rawMB', 'raw MB'], ['zMB', 'zstd MB'], ['items', 'items'],
  ['wireMB', 'wire MB'], ['overheadPct', 'hdr %'], ['freeItems', 'free items'], ['chargedWinc', 'charged winc'],
  ['usd', 'USD'], ['sol', 'SOL'], ['ar', 'AR'], ['estUploadS', 'est. up s'], ['estRetrieveS', 'est. read s'],
];
export const RUN_COLS = [
  ['method', 'method'], ['exp', '2^'], ['n', 'proofs'], ['data', 'data'], ['zMB', 'zstd MB'], ['items', 'items'],
  ['wireMB', 'wire MB'], ['overheadPct', 'hdr %'], ['compressMs', 'compress ms'], ['signMs', 'sign ms'],
  ['uploadMs', 'upload ms'], ['uploadMBps', 'up MB/s'], ['itemsPerSec', 'items/s'], ['itemP50', 'item p50 ms'],
  ['itemP95', 'item p95 ms'], ['retries', 'retries'], ['firstAvailMs', 'first avail ms'], ['lastAvailMs', 'last avail ms'],
  ['confirmedMs', 'confirmed ms'], ['predictedWinc', 'predicted winc'], ['chargedWinc', 'charged winc'],
  ['balanceDelta', 'balance Δ winc'], ['freeUsed', 'free bytes used'], ['usd', 'USD'], ['sol', 'SOL'],
  ['downloadMs', 'read ms'], ['downloadMBps', 'read MB/s'], ['verifyMs', 'verify ms'], ['singleProofMs', '1 proof p50 ms'],
  ['singleRangeMs', '1 proof via Range ms'], ['rangeSupported', 'Range'], ['identical', 'identical'],
  ['tamperRejected', 'tamper rejected'], ['concurrency', 'parallel'], ['arPaid', 'AR paid'], ['peakRssMB', 'peak RSS MB'], ['readError', 'read note'], ['error', 'error'],
];
// Voter use case: from the receipt (nullifier) + election id + publisher address to the restored proof.
export const LOOKUP_COLS = [
  ['method', 'method'], ['exp', '2^'], ['n', 'proofs'], ['electionId', 'election id'], ['gqlIndexedMs', 'searchable after ms'],
  ['lookupN', 'voters sampled'], ['lookupFound', 'found'], ['lookupIdentical', 'identical'],
  ['findP50', 'find p50 ms'], ['findP95', 'find p95 ms'], ['fetchP50', 'download p50 ms'], ['fetchP95', 'download p95 ms'],
  ['lookupP50', 'total p50 ms'], ['lookupP95', 'total p95 ms'], ['lookupKB', 'KB per voter'], ['lookupRetries', 'retries'],
  ['negUnknown', 'unknown nullifier → none'], ['negWrongElection', 'wrong election → none'], ['negWrongOwner', 'wrong publisher → none'], ['lookupError', 'note'],
];
export const MAINNET_LOOKUP_COLS = [
  ['gateway', 'gateway'], ['reps', 'reps'], ['found', 'found'], ['identical', 'identical'], ['findColdMs', 'find cold ms'],
  ['findWarmMs', 'find warm ms'], ['totalColdMs', 'total cold ms'], ['totalWarmMs', 'total warm ms'],
  ['negUnknown', 'unknown nullifier → none'], ['negWrongElection', 'wrong election → none'], ['negWrongOwner', 'wrong publisher → none'], ['error', 'error'],
];
export const PER_VOTER_COLS = [
  ['method', 'method'], ['exp', '2^'], ['n', 'voters'], ['itemsPerVoter', 'items/voter'], ['wireKBPerVoter', 'wire KB/voter'],
  ['uploadMsPerVoter', 'upload ms/voter'], ['chargedWincPerVoter', 'charged winc/voter'], ['mainnetUsdPerVoter', 'mainnet USD/voter'],
  ['mainnetArPerVoter', 'mainnet AR/voter'],
];
export const PROJECTION_COLS = [
  ['voters', 'voters'], ['wireGB', 'wire GB'], ['mainnetUsd', 'mainnet USD'], ['mainnetAr', 'mainnet AR'],
  ['uploadHours', 'upload h'], ['restoreHours', 'full restore h'], ['findP50Ms', 'find my proof p50 ms'], ['basis', 'based on'],
];
export const PROJECT_VOTERS = [10_000, 100_000, 1_000_000];

const r6 = (x, d = 6) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));

/**
 * Per-voter numbers for each successful chunked run row. Mainnet price = what the same items would cost on
 * mainnet Turbo when paid (free tier ignored): perByte·wire + perItem per item, from res.pricing.main.
 */
export function perVoter(res) {
  const pm = res.pricing?.main;
  return (res.runs ?? []).filter((r) => !r.error && r.items && r.wireMB && r.n).map((r) => {
    const wire = (r.wireMB * 1e6) / r.n, items = r.items / r.n;
    const winc = pm ? pm.perByte * wire + pm.perItem * items : null;
    return {
      method: r.method, exp: r.exp, n: r.n, itemsPerVoter: r6(items, 2), wireKBPerVoter: r6(wire / 1000, 1),
      uploadMsPerVoter: r.uploadMs ? r6(r.uploadMs / r.n, 1) : null,
      chargedWincPerVoter: r.chargedWinc != null ? Math.round(r.chargedWinc / r.n) : null,
      mainnetUsdPerVoter: winc != null && pm.usdPerWinc ? r6(winc * pm.usdPerWinc, 6) : null,
      mainnetArPerVoter: winc != null && pm.wincPerAr ? r6(winc / pm.wincPerAr, 8) : null,
    };
  });
}

/**
 * Extrapolate to election sizes from the largest successful row (upload: its items/s at its concurrency; size and
 * price: its per-voter numbers) and the largest row whose full restore was complete (read MB/s). Find-my-proof is
 * one GraphQL query plus a few small downloads per voter, so the measured p50 is carried over unchanged.
 */
export function projection(res) {
  const pv = perVoter(res);
  const rows = (res.runs ?? []).filter((r) => !r.error && r.items && r.n);
  if (!rows.length || !pv.length) return [];
  const big = rows.reduce((a, b) => (b.n > a.n ? b : a));
  const p = pv.find((x) => x.method === big.method && x.exp === big.exp);
  const fullRead = rows.filter((r) => r.downloadMBps && r.identical === r.total).reduce((a, b) => (!a || b.n > a.n ? b : a), null);
  const finds = rows.filter((r) => r.lookupP50 != null);
  const find = finds.length ? finds.reduce((a, b) => (b.n > a.n ? b : a)).lookupP50 : null;
  const itemsPerSec = big.itemsPerSec;
  return PROJECT_VOTERS.map((voters) => {
    const wire = p.wireKBPerVoter * 1000 * voters;
    return {
      voters, wireGB: r6(wire / 1e9, 2),
      mainnetUsd: p.mainnetUsdPerVoter != null ? r6(p.mainnetUsdPerVoter * voters, 2) : null,
      mainnetAr: p.mainnetArPerVoter != null ? r6(p.mainnetArPerVoter * voters, 4) : null,
      uploadHours: itemsPerSec ? r6((p.itemsPerVoter * voters) / itemsPerSec / 3600, 2) : null,
      restoreHours: fullRead ? r6(wire / (fullRead.downloadMBps * 1e6) / 3600, 2) : null,
      findP50Ms: find,
      basis: `upload ${big.method} 2^${big.exp} @${big.concurrency ?? '?'} parallel${fullRead ? `; restore 2^${fullRead.exp}` : ''}`,
    };
  });
}
export const READ_COLS = [
  ['gateway', 'gateway'], ['reps', 'reps'], ['identical', 'identical'], ['bytes', 'bytes'], ['coldMs', 'cold ms'],
  ['warmMedianMs', 'warm median ms'], ['indexMs', 'index ms'], ['MBps', 'MB/s'], ['rangeSupported', 'Range'], ['error', 'error'],
];
const AR_TOPUP_COLS = [
  ['reason', 'reason'], ['ar', 'AR sent'], ['quotedWinc', 'quoted winc'], ['wincBefore', 'winc before'], ['wincAfter', 'winc after'],
  ['creditedMs', 'credited after ms'], ['txId', 'tx'],
];
const TOPUP_COLS = [
  ['sol', 'SOL sent'], ['txId', 'tx'], ['solBefore', 'SOL before'], ['solAfter', 'SOL after'], ['networkFeeSol', 'network fee SOL'],
  ['quotedWinc', 'quoted winc'], ['wincBefore', 'winc before'], ['wincAfter', 'winc after'], ['creditedMs', 'credited after ms'],
];

function mdTable(cols, rows) {
  const head = `| ${cols.map((c) => c[1]).join(' | ')} |\n|${cols.map(() => '---').join('|')}|\n`;
  return head + rows.map((r) => `| ${cols.map(([k]) => fmt(r[k])).join(' | ')} |`).join('\n') + '\n';
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function htmlTable(cols, rows) {
  return `<table><thead><tr>${cols.map((c) => `<th>${esc(c[1])}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${cols.map(([k]) => `<td>${esc(fmt(r[k]))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function sections(res) {
  const out = [];
  if (res.predict?.length) {
    for (const id of [...new Set(res.predict.map((r) => r.method))]) {
      out.push({ title: `Prediction: ${METHODS[id]?.label ?? id} (${METHODS[id]?.pay ?? ''})`, cols: PREDICT_COLS, rows: res.predict.filter((r) => r.method === id) });
    }
  }
  if (res.topup) out.push({ title: 'Top-up: devnet SOL → Turbo dev credits', cols: TOPUP_COLS, rows: [res.topup] });
  if (res.arTopups?.length) out.push({ title: 'Mainnet top-ups: real AR → Turbo credits (Arweave wallet)', cols: AR_TOPUP_COLS, rows: res.arTopups });
  const looked = (res.runs ?? []).filter((r) => r.lookupN != null);
  if (looked.length) out.push({ title: 'Find my proof by receipt (GraphQL by nullifier, then download)', cols: LOOKUP_COLS, rows: looked });
  if (res.lookups?.length) out.push({ title: 'Mainnet find by receipt (existing proof, read-only)', cols: MAINNET_LOOKUP_COLS, rows: res.lookups });
  const pv = perVoter(res);
  if (pv.length) out.push({ title: 'Per voter (mainnet price = the same items paid on mainnet Turbo, free tier ignored)', cols: PER_VOTER_COLS, rows: pv });
  const proj = projection(res);
  if (proj.length) out.push({ title: 'Election-scale projection (extrapolated from the measured rows, not measured)', cols: PROJECTION_COLS, rows: proj });
  if (res.runs?.length) out.push({ title: 'Measured runs', cols: RUN_COLS, rows: res.runs });
  if (res.reads?.length) out.push({ title: 'Mainnet read (existing proof, read-only)', cols: READ_COLS, rows: res.reads });
  return out;
}

function metaLines(res) {
  const m = res.meta;
  const p = res.pricing;
  return [
    m.notes ? `Run notes (typed by the user): ${m.notes}` : '',
    `Started ${m.started}, finished ${m.finished ?? '—'}. Command: \`${m.command}\`.`,
    `Machine: ${m.sys.cpu} (${m.sys.cores} cores, ${m.sys.ramGiB} GiB), ${m.sys.platform}, Node ${m.sys.node}.`,
    p ? `Prices at ${p.at}: mainnet ${fmt(Math.round(p.main.perByte * 2 ** 30))} winc/GiB + ${fmt(Math.round(p.main.perItem))} winc/item, dev ${fmt(Math.round(p.dev.perByte * 2 ** 30))} winc/GiB; 1 devnet SOL = ${fmt(p.dev.wincPerSol)} winc; 1 AR = ${fmt(p.main.wincPerAr)} winc via Turbo; free tier mainnet ${fmt(p.main.freeMaxItem)} B/item, remaining ${fmt(p.main.freeRemaining)} B; dev ${fmt(p.dev.freeMaxItem)} B/item, remaining ${fmt(p.dev.freeRemaining)} B.` : '',
    'data = mine: the proof files from the proofs folder; random: generated proofs of real size, about as hard to compress as real ones (zstd ≈ 0.96). Older runs: real (up to 2^7) and synthetic (random bytes, ≈ 4% larger after zstd than real proofs). "wire" = signed data items incl. headers and tags. Estimates use measured medians when available, else defaults.',
  ].filter(Boolean);
}

export function writeReports(res, dir) {
  const secs = sections(res);
  const md = `# Storage benchmark\n\n${metaLines(res).map((l) => `- ${l}`).join('\n')}\n\n${secs.map((s) => `## ${s.title}\n\n${mdTable(s.cols, s.rows)}`).join('\n')}`;
  writeFileSync(join(dir, 'report.md'), md);

  const csv = [];
  for (const s of secs) {
    csv.push([s.title, ...s.cols.map((c) => c[1])].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
    for (const r of s.rows) csv.push(['', ...s.cols.map(([k]) => (r[k] ?? ''))].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
    csv.push('');
  }
  writeFileSync(join(dir, 'results.csv'), csv.join('\n'));

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Storage benchmark</title>
<style>
:root{--bg:#fff;--fg:#111;--mut:#555;--line:#ccc;--head:#f0f0f0}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--fg:#eee;--mut:#aaa;--line:#444;--head:#1e1e1e}}
body{background:var(--bg);color:var(--fg);font:14px/1.4 system-ui,sans-serif;margin:16px}
h1{font-size:20px}h2{font-size:16px;margin-top:28px}p,li{color:var(--mut)}
.wrap{overflow-x:auto}table{border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{border:1px solid var(--line);padding:4px 8px;text-align:right;white-space:nowrap}
th{background:var(--head);position:sticky;top:0}td:first-child,th:first-child{text-align:left}
</style></head><body><h1>Storage benchmark</h1><ul>${metaLines(res).map((l) => `<li>${esc(l.replace(/`/g, ''))}</li>`).join('')}</ul>
${secs.map((s) => `<h2>${esc(s.title)}</h2><div class="wrap">${htmlTable(s.cols, s.rows)}</div>`).join('\n')}
<script type="application/json" id="results">${JSON.stringify(res).replace(/</g, '\\u003c')}</script></body></html>`;
  writeFileSync(join(dir, 'report.html'), html);
}

export function printTable(cols, rows) {
  const w = cols.map(([k, h]) => Math.max(h.length, ...rows.map((r) => fmt(r[k]).length)));
  const line = (vals) => vals.map((v, i) => (i === 0 ? v.padEnd(w[i]) : v.padStart(w[i]))).join('  ');
  console.log(line(cols.map((c) => c[1])));
  for (const r of rows) console.log(line(cols.map(([k]) => fmt(r[k]))));
}
