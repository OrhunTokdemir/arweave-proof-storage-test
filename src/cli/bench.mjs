// Benchmark every storage method over 2^k proofs. See README "Benchmark".
//   node src/cli/bench.mjs predict [--min-exp 3] [--max-exp 16] [--concurrency 8] [--proofs mine|random]
//   node src/cli/bench.mjs topup <SOL> [--yes]            devnet SOL → Turbo TEST credits
//   node src/cli/bench.mjs topup-ar <AR> [--yes]          real AR → Turbo MAINNET credits (Arweave wallet)
//   node src/cli/bench.mjs run --methods dev-chunked,mainnet-read[,arlocal,dev-batch] [--min-exp 3] [--max-exp 10] [--concurrency 8] [--proofs mine|random] [--notes "<text>"] [--yes]
//   node src/cli/bench.mjs run --methods mainnet-free --mainnet --yes-permanent [--pay-ar --max-ar <AR>] ...   (permanent, public, opt-in)
//   node src/cli/bench.mjs report <results.json>
//   node src/cli/bench.mjs status <results.json>
// --proofs: mine = the proof files in the proofs folder (<data>/uncompressed-ballots, or BENCH_PROOF_DIR); random =
// generated proofs of real size and compressibility. Without it: mine if the folder holds enough, else run stops
// (predict falls back to random sizes and says so). See src/bench/datasets.mjs.
// Keys come from .env via lib/wallet.mjs; only public addresses are ever printed.
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { TurboFactory, developmentTurboConfiguration } from '@ardrive/turbo-sdk';
import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { loadWallet, loadSolanaKey, solanaAddress, solanaRpcUrl } from '../lib/wallet.mjs';
import { compress, cleanNotes } from '../lib/common.mjs';
import { dataset, datasetSizes, chooseSource } from '../bench/datasets.mjs';
import { pricingSnapshot, itemOverhead, MAIN, DEV } from '../bench/pricing.mjs';
import { METHODS, SAMPLE_TAGS, DEFAULT_SPEED, predict, write, read, lookup, availability, confirmed, mainnetRead, mainnetLookup, GATEWAYS, proofIdOf } from '../bench/methods.mjs';
import { now, rssSampler, sysInfo, mb, rate, round, pct, pollUntil, retry } from '../bench/metrics.mjs';
import { makePayer, evmAddress } from '../bench/x402.mjs';
import { makeArPayer, arWalletWinston, WINSTON_PER_AR } from '../lib/arpay.mjs';
import { writeReports, printTable, PREDICT_COLS, RUN_COLS, READ_COLS, LOOKUP_COLS, MAINNET_LOOKUP_COLS } from '../bench/report.mjs';
import { root } from '../lib/paths.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, def) => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`)); // --name=value: one argv element (the UI passes notes this way)
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const minExp = Number(opt('min-exp', 3));
const concurrency = Number(opt('concurrency', 8));
const proofsOpt = opt('proofs', undefined); // mine | random; see chooseSource()
const RESULTS_DIR = root('bench-results');
// --json: machine-readable lines for the web UI (@@plan, @@quote, @@dir, @@error), next to the normal output.
const JSON_OUT = flag('json');
const emit = (tag, v) => { if (JSON_OUT) console.log(`@@${tag} ${JSON.stringify(v)}`); };
// ar-io.dev's x402 quote: 3167 USDC units (0.003167 USDC) for 31,666,276 bytes ≈ 0.10 USDC per GB.
const X402_USDC_PER_BYTE = 0.003167 / 31_666_276;
const RUN_CAP_EXP = 10;
const DEFAULT_METHODS = 'dev-chunked,mainnet-read'; // one separate item set per proof: the voter use case
// Upload concurrency for n proofs: fewer parallel requests on big runs so the dev service does not rate-limit (429).
const concurrencyFor = (n) => (n >= 1024 ? Math.min(concurrency, 4) : concurrency);
const RECEIPTS_HEADER = 'method,exp,electionId,nullifier,publisher,indexTxId,gateway\n';

// ---------------------------------------------------------------- clients (keys never printed)
function clients() {
  const c = {
    devUnauth: TurboFactory.unauthenticated({ ...developmentTurboConfiguration, token: 'solana' }),
    mainUnauth: TurboFactory.unauthenticated({ paymentServiceConfig: { url: MAIN.payment }, uploadServiceConfig: { url: MAIN.upload }, token: 'arweave' }),
  };
  try {
    c.solanaKey = loadSolanaKey();
    c.solanaAddress = solanaAddress(c.solanaKey);
    c.devTurbo = TurboFactory.authenticated({ privateKey: c.solanaKey, token: 'solana', gatewayUrl: solanaRpcUrl(), ...developmentTurboConfiguration });
  } catch (e) { c.solanaError = e.message; }
  try {
    c.jwk = loadWallet();
    c.mainTurbo = TurboFactory.authenticated({ privateKey: c.jwk, token: 'arweave', uploadServiceConfig: { url: MAIN.upload } });
  } catch (e) { c.arweaveError = e.message; }
  return c;
}

async function overheads() {
  const out = { arweave: {}, solana: {} };
  for (const kind of ['chunk', 'index', 'batch']) {
    const o = await itemOverhead(SAMPLE_TAGS[kind]);
    out.arweave[kind] = o.arweave;
    out.solana[kind] = o.solana;
  }
  return out;
}

/** Measured speeds per method from the newest results file with runs, else defaults. */
function measuredSpeeds() {
  if (!existsSync(RESULTS_DIR)) return {};
  const dirs = readdirSync(RESULTS_DIR).sort().reverse();
  for (const d of dirs) {
    const f = join(RESULTS_DIR, d, 'results.json');
    if (!existsSync(f)) continue;
    const res = JSON.parse(readFileSync(f, 'utf8'));
    if (!res.runs?.length) continue;
    const out = {};
    for (const id of new Set(res.runs.map((r) => r.method))) {
      const rows = res.runs.filter((r) => r.method === id && !r.error);
      if (!rows.length) continue;
      const med = (k) => pct(rows.map((r) => r[k]).filter((x) => x), 50);
      out[id] = {
        upMBps: med('uploadMBps') ?? DEFAULT_SPEED.upMBps, itemMs: med('itemP50') ?? DEFAULT_SPEED.itemMs,
        downMBps: med('downloadMBps') ?? DEFAULT_SPEED.downMBps, reqMs: DEFAULT_SPEED.reqMs, source: f,
      };
    }
    return out;
  }
  return {};
}

function newResults(command) {
  const started = new Date().toISOString();
  const dir = join(RESULTS_DIR, started.replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const res = { schema: 'voter-stark-bench/v1', meta: { started, command, sys: sysInfo(), concurrency }, pricing: null, predict: [], topup: null, runs: [], reads: [] };
  const save = () => { writeFileSync(join(dir, 'results.json'), JSON.stringify(res, null, 2) + '\n'); writeReports(res, dir); };
  return { res, dir, save };
}

function predictAll(methodIds, expRange, ctx) {
  const rows = [];
  for (const exp of expRange) {
    const n = 2 ** exp;
    const sizes = datasetSizes(n, { source: ctx.source });
    const raw = sizes.reduce((a, s) => a + s.raw, 0);
    const z = sizes.reduce((a, s) => a + s.z, 0);
    for (const id of methodIds) {
      const p = predict(id, sizes, { ...ctx, speed: ctx.speeds[id] ?? DEFAULT_SPEED });
      rows.push({ exp, n, data: ctx.source, rawMB: mb(raw), zMB: mb(z), wireMB: mb(p.wireBytes), ...p });
    }
  }
  return rows;
}

// ---------------------------------------------------------------- commands
async function cmdPredict() {
  const maxExp = Number(opt('max-exp', 16));
  const c = clients();
  const { source, note } = chooseSource(proofsOpt, 2 ** maxExp, { fallback: true });
  console.log(`proofs: ${source}${note ? ` (${note})` : ''}`);
  const { res, dir, save } = newResults(`predict --min-exp ${minExp} --max-exp ${maxExp} --proofs ${source}`);
  res.meta.proofs = source;
  console.log(`addresses: solana ${c.solanaAddress ?? `(${c.solanaError})`}; arweave key ${c.jwk ? 'loaded' : `(${c.arweaveError})`}`);
  res.pricing = await pricingSnapshot(c);
  const overhead = await overheads();
  res.meta.overhead = overhead;
  const speeds = measuredSpeeds();
  res.meta.speeds = Object.keys(speeds).length ? speeds : { default: DEFAULT_SPEED };
  const range = Array.from({ length: maxExp - minExp + 1 }, (_, i) => minExp + i);
  res.predict = predictAll(Object.keys(METHODS), range, { pricing: res.pricing, overhead, speeds, concurrency, source });
  res.meta.finished = new Date().toISOString();
  save();
  for (const id of Object.keys(METHODS)) {
    console.log(`\n== ${METHODS[id].label}: pays with ${METHODS[id].pay}${METHODS[id].permanent ? ', PERMANENT' : ''}`);
    printTable(PREDICT_COLS, res.predict.filter((r) => r.method === id));
  }
  // What a default run (up to 2^10) would cost on devnet, with the free tier used up as it goes.
  const runRange = range.filter((e) => e <= RUN_CAP_EXP);
  let free = res.pricing.dev.freeRemaining ?? res.pricing.dev.freeLifetime;
  let winc = 0;
  for (const exp of runRange) for (const id of DEFAULT_METHODS.split(',').filter((x) => METHODS[x])) {
    const p = predict(id, datasetSizes(2 ** exp, { source }), { pricing: res.pricing, overhead, speeds, concurrency, freeLeft: free });
    free = Math.max(0, free - p.freeBytes);
    winc += p.chargedWinc;
  }
  console.log(`\nDefault run (${DEFAULT_METHODS}, 2^${minExp}..2^${Math.min(RUN_CAP_EXP, maxExp)}): ≈ ${winc.toLocaleString()} winc ≈ ${(winc / res.pricing.dev.wincPerSol).toFixed(4)} devnet SOL; dev credits now ${res.pricing.dev.balanceWinc?.toLocaleString() ?? '?'} winc.`);
  console.log(`Reports: ${dir}/report.{md,html}, results.{json,csv}`);
}

async function cmdTopup() {
  const sol = Number(argv[1]);
  if (!(sol > 0)) throw new Error('usage: node src/cli/bench.mjs topup <SOL> [--yes]');
  const c = clients();
  if (!c.devTurbo) throw new Error(`Solana key: ${c.solanaError}`);
  const conn = new Connection(solanaRpcUrl());
  const lamports = Math.round(sol * LAMPORTS_PER_SOL);
  const quote = Number((await c.devTurbo.getWincForToken({ tokenAmount: lamports })).winc);
  console.log(`${c.solanaAddress}: ${sol} devnet SOL ≈ ${quote.toLocaleString()} winc on Turbo dev`);
  emit('quote', { sol, winc: quote, address: c.solanaAddress });
  if (!flag('yes')) { console.log('dry run; add --yes to send it'); return; }
  const { res, dir, save } = newResults(`topup ${sol}`);
  const solBefore = await conn.getBalance(new PublicKey(c.solanaAddress));
  const wincBefore = Number((await c.devTurbo.getBalance()).winc);
  const t0 = now();
  const r = await c.devTurbo.topUpWithTokens({ tokenAmount: lamports });
  const credited = await pollUntil(async () => Number((await c.devTurbo.getBalance()).winc) > wincBefore, { timeoutMs: 300_000, intervalMs: 3_000 });
  const solAfter = await conn.getBalance(new PublicKey(c.solanaAddress));
  const wincAfter = Number((await c.devTurbo.getBalance()).winc);
  res.topup = {
    sol, txId: r.id, status: r.status, solBefore: solBefore / 1e9, solAfter: solAfter / 1e9,
    networkFeeSol: round((solBefore - solAfter - lamports) / 1e9, 9), quotedWinc: quote, wincBefore, wincAfter,
    creditedMs: credited.ok ? round(now() - t0, 0) : null,
  };
  res.meta.finished = new Date().toISOString();
  save();
  printTable([['sol', 'SOL'], ['txId', 'tx'], ['networkFeeSol', 'fee SOL'], ['quotedWinc', 'quoted'], ['wincBefore', 'before'], ['wincAfter', 'after'], ['creditedMs', 'credited ms']], [res.topup]);
  console.log(`saved ${dir}`);
}

async function balances(c, env) {
  const t = env === 'dev' ? c.devTurbo : env === 'main' ? c.mainTurbo : null;
  if (!t) return { winc: null, free: null };
  const winc = Number((await retry(() => t.getBalance(), {}, { tries: 7 })).winc);
  let free = null;
  try { free = (await retry(() => t.getFreeStatus(), {}, { tries: 7 }))?.bytesRemaining ?? null; } catch { /* not available */ }
  return { winc, free };
}

async function cmdRun() {
  const maxExp = Number(opt('max-exp', RUN_CAP_EXP));
  const ids = String(opt('methods', DEFAULT_METHODS)).split(',').map((s) => s.trim()).filter(Boolean);
  for (const id of ids) {
    if (id === 'mainnet-read') continue;
    if (!METHODS[id]) throw new Error(`unknown method ${id}; known: ${Object.keys(METHODS).join(', ')}, mainnet-read`);
    if (!METHODS[id].runnable) throw new Error(`${id} is predict-only (needs AR); see ar-l1.mjs`);
    if (METHODS[id].optIn && !(flag('mainnet') && flag('yes-permanent'))) throw new Error(`${id} uploads PERMANENT public data: add --mainnet --yes-permanent`);
  }
  if (maxExp > RUN_CAP_EXP && !flag('yes-large')) throw new Error(`max-exp above ${RUN_CAP_EXP} needs --yes-large (see the prediction first)`);
  const pay402 = flag('pay-402');
  const maxUsdc = Number(opt('max-usdc', NaN));
  if (pay402) {
    if (!(maxUsdc > 0)) throw new Error('--pay-402 needs --max-usdc <cap>, e.g. --max-usdc 0.05');
    const evm = evmAddress();
    if (evm.error) throw new Error(`x402: ${evm.error}`);
  }
  // --pay-ar: the Arweave wallet buys mainnet Turbo credits when the plan needs more than the balance (capped).
  const payAr = flag('pay-ar');
  const maxAr = Number(opt('max-ar', NaN));
  if (payAr) {
    if (!(maxAr > 0)) throw new Error('--pay-ar needs --max-ar <cap in AR>, e.g. --max-ar 0.05');
    if (!ids.some((id) => METHODS[id]?.env === 'main')) throw new Error('--pay-ar only pays mainnet uploads: add the mainnet-free method');
  }
  const { source, note } = chooseSource(proofsOpt, 2 ** maxExp);
  console.log(`proofs: ${source}${note ? ` (${note})` : ''}`);
  const c = clients();
  if (ids.some((id) => METHODS[id]?.env === 'dev') && !c.devTurbo) throw new Error(`Solana key: ${c.solanaError}`);
  if (ids.some((id) => METHODS[id]?.env === 'main') && !c.mainTurbo) throw new Error(`Arweave key: ${c.arweaveError}`);

  const pricing = await pricingSnapshot(c);
  const overhead = await overheads();
  const speeds = measuredSpeeds();
  const range = Array.from({ length: maxExp - minExp + 1 }, (_, i) => minExp + i);
  const uploadIds = ids.filter((id) => id !== 'mainnet-read');

  // Pre-flight: cumulative prediction with the free tier used up in order.
  const plan = [];
  const free = { dev: pricing.dev.freeRemaining ?? pricing.dev.freeLifetime, main: pricing.main.freeRemaining ?? 0 };
  const need = { dev: 0, main: 0 };
  for (const exp of range) for (const id of uploadIds) {
    const env = METHODS[id].env;
    const p = predict(id, datasetSizes(2 ** exp, { source }), { pricing, overhead, speeds, concurrency: concurrencyFor(2 ** exp), speed: speeds[id] ?? DEFAULT_SPEED, freeLeft: free[env] ?? 0 });
    if (env in free) { free[env] = Math.max(0, free[env] - p.freeBytes); need[env] += p.chargedWinc; }
    plan.push({ method: id, exp, n: 2 ** exp, concurrency: concurrencyFor(2 ** exp), ...p, wireMB: mb(p.wireBytes) });
  }
  console.log(`Plan: ${uploadIds.join(', ')} for 2^${minExp}..2^${maxExp}${ids.includes('mainnet-read') ? ' + mainnet-read' : ''}`);
  printTable([['method', 'method'], ['exp', '2^'], ['concurrency', 'parallel'], ['items', 'items'], ['wireMB', 'wire MB'], ['freeItems', 'free items'], ['chargedWinc', 'charged winc'], ['sol', 'SOL'], ['estUploadS', 'est. up s'], ['estRetrieveS', 'est. read s']], plan);
  console.log(`Needs ≈ ${need.dev.toLocaleString()} winc on dev (have ${pricing.dev.balanceWinc?.toLocaleString() ?? '?'}), ${need.main.toLocaleString()} winc on mainnet (have ${pricing.main.balanceWinc?.toLocaleString() ?? '?'}).`);
  if (need.dev > (pricing.dev.balanceWinc ?? 0) * 0.95 && need.dev > 0) throw new Error('not enough Turbo dev credits for this plan: run `node src/cli/bench.mjs topup <SOL> --yes` first');
  // Upper bound for the test gateway's download fee: every byte of every full restore paid (the first ~30 MB per IP are free).
  const restoreBytes = plan.filter((p) => METHODS[p.method].env === 'dev').reduce((a, p) => a + p.payloadBytes, 0);
  const x402Max = round(restoreBytes * X402_USDC_PER_BYTE, 6);
  console.log(`Test-gateway download fee if every restore byte were charged: ≤ ${x402Max} USDC${pay402 ? `, paying up to ${maxUsdc} USDC (--pay-402)` : ' (not paid: 402s are recorded; add --pay-402 --max-usdc <cap> to pay)'}.`);
  // Mainnet: credits missing after the free tier, the AR that would buy them (+10%), and the wallet's AR.
  const mainShort = Math.max(0, need.main - (pricing.main.balanceWinc ?? 0));
  const arNeeded = mainShort && pricing.main.wincPerAr ? round((mainShort * 1.1) / pricing.main.wincPerAr, 6) : 0;
  let arWallet = null;
  if (need.main > 0 && c.jwk) { try { arWallet = round((await arWalletWinston(c.jwk)) / WINSTON_PER_AR, 6); } catch (e) { console.log(`AR balance lookup failed: ${String(e?.message ?? e).slice(0, 160)}`); } }
  if (need.main > 0) console.log(`Mainnet: needs ≈ ${need.main.toLocaleString()} winc after the free tier; credits ${pricing.main.balanceWinc?.toLocaleString() ?? '?'}; short ${mainShort.toLocaleString()} winc ≈ ${arNeeded} AR (+10%); wallet has ${arWallet ?? '?'} AR${payAr ? `; paying with AR up to ${maxAr} AR (--pay-ar)` : ''}.`);
  const verdict = need.dev > (pricing.dev.balanceWinc ?? 0) * 0.95 && need.dev > 0 ? 'not enough Turbo dev credits for this plan: top up first'
    : !mainShort ? null
      : !payAr ? `mainnet plan needs ≈ ${arNeeded} AR of credits beyond the free tier: add --pay-ar --max-ar <cap> or run \`bench topup-ar <AR> --yes\` first`
        : arNeeded > maxAr ? `mainnet plan needs ≈ ${arNeeded} AR, above --max-ar ${maxAr}`
          : arWallet != null && arNeeded > arWallet ? `not enough AR in the Arweave wallet: needs ≈ ${arNeeded} AR, has ${arWallet} AR` : null;
  emit('plan', {
    methods: ids, minExp, maxExp, concurrency, proofs: source, pay402, maxUsdc: pay402 ? maxUsdc : null, rows: plan,
    need, have: { dev: pricing.dev.balanceWinc ?? null, main: pricing.main.balanceWinc ?? null },
    wincPerSol: pricing.dev.wincPerSol, usdPerWincDev: pricing.dev.usdPerWinc, needSol: round(need.dev / pricing.dev.wincPerSol, 6),
    x402MaxUsdc: x402Max, payAr, maxAr: payAr ? maxAr : null, arNeeded, arWallet, wincPerAr: pricing.main.wincPerAr ?? null,
    error: verdict,
  });
  if (verdict) throw new Error(verdict);
  if (!flag('yes')) { console.log('dry run; add --yes to upload'); return; }

  const payer = pay402 ? await makePayer({ maxUsdc }) : null;
  const { res, dir, save } = newResults(`run ${argv.slice(1).join(' ')}`);
  emit('dir', dir);
  res.pricing = pricing;
  res.meta.overhead = overhead;
  res.meta.proofs = source;
  res.meta.addresses = { solana: c.solanaAddress ?? null, evm: payer?.address ?? null };
  if (payer) res.meta.x402 = { capUsdc: maxUsdc, spentUsdc: 0, payments: 0 };
  const arPayer = payAr ? makeArPayer({ turbo: c.mainTurbo, maxAr, walletWinston: () => arWalletWinston(c.jwk), log: (l) => console.log(l) }) : null;
  const saveAr = () => { if (arPayer) { res.arTopups = arPayer.topups(); res.meta.arPay = { capAr: maxAr, spentAr: round(arPayer.spentAr(), 6) }; } };
  if (arPayer && mainShort) {
    // Before any upload: buy what the plan says is missing (+10%), and wait until Turbo credits it.
    try { await arPayer.ensure(need.main, 'before the run: predicted mainnet cost'); } finally { saveAr(); save(); }
  }
  const notes = cleanNotes(opt('notes', '')); // free text typed by the user (device, network); nothing is detected
  if (notes) res.meta.notes = notes;
  save();

  if (ids.includes('mainnet-read')) {
    const local = existsSync(root('uncompressed-ballots')) ? readdirSync(root('uncompressed-ballots')).filter((f) => f.endsWith('.bin')) : [];
    const file = local.length ? readFileSync(join(root('uncompressed-ballots'), local[0])) : null;
    res.reads = await mainnetRead(file);
    res.lookups = await mainnetLookup(file);
    save();
    console.log('\n== mainnet read');
    printTable(READ_COLS, res.reads);
    console.log('\n== mainnet find by receipt');
    printTable(MAINNET_LOOKUP_COLS, res.lookups);
  }

  for (const exp of range) {
    const n = 2 ** exp;
    const proofs = dataset(n, { source });
    const tc = now();
    const zs = proofs.map((p) => compress(p.bytes).length);
    const compressMs = round(now() - tc, 0);
    const raw = proofs.reduce((a, p) => a + p.bytes.length, 0);
    const z = zs.reduce((a, b) => a + b, 0);
    for (const id of uploadIds) {
      const m = METHODS[id];
      const conc = concurrencyFor(n);
      // One election per row: real proofs repeat across sizes, so the Election-Id keeps each lookup unambiguous.
      const electionId = `bench-${res.meta.started.replace(/[:.]/g, '-')}-${id}-2e${exp}`;
      const row = { method: id, exp, n, data: source, rawMB: mb(raw), zMB: mb(z), compressMs, concurrency: conc, electionId };
      const pred = plan.find((p) => p.method === id && p.exp === exp);
      row.predictedWinc = pred?.chargedWinc ?? null;
      const rss = rssSampler();
      try {
        if (id === 'arlocal') {
          const up = await fetch(`${GATEWAYS.arlocal}/info`).then((r) => r.ok).catch(() => false);
          if (!up) throw new Error('ArLocal not running on :1984 (skipped)');
        }
        const before = await balances(c, m.env);
        const arBefore = arPayer?.spentAr() ?? 0, arTopsBefore = arPayer?.topups().length ?? 0;
        // Turbo still says "insufficient balance" mid-run: buy what the remaining items cost (within the cap).
        const onInsufficient = arPayer && m.env === 'main'
          ? (bytesLeft) => arPayer.ensure(Math.ceil(pricing.main.perByte * bytesLeft + pricing.main.perItem * Math.ceil(bytesLeft / 40_000)), `refill during ${id} 2^${exp}`)
          : undefined;
        const w = await write(id, proofs, { ...c, concurrency: conc, electionId, onInsufficient });
        if (arPayer) { row.arPaid = round(arPayer.spentAr() - arBefore, 6); row.arTopups = arPayer.topups().length - arTopsBefore; saveAr(); }
        Object.assign(row, {
          items: w.items, payloadMB: mb(w.payload), wireMB: mb(w.wire), overheadPct: round(((w.wire - w.payload) / w.payload) * 100, 2),
          signMs: round(w.signMs, 0), uploadMs: round(w.ms, 0), uploadMBps: rate(w.wire, w.ms), itemsPerSec: round(w.items / (w.ms / 1000), 2),
          itemP50: round(pct(w.lat, 50), 0), itemP95: round(pct(w.lat, 95), 0), itemMax: round(Math.max(...w.lat), 0),
          retries: w.stats.retries, throttled: w.stats.throttled, chargedWinc: w.winc, sampleIds: w.sampleIds, owner: w.owner ?? null,
        });
        // What each voter would hold: one receipt line per proof (appended per row, so big runs stream to disk).
        if (m.layout === 'chunked' && w.restore?.[0]?.indexId) {
          const f = join(dir, 'receipts.csv');
          if (!existsSync(f)) writeFileSync(f, RECEIPTS_HEADER);
          const gw = GATEWAYS[m.env === 'main' ? 'main' : m.env] ?? '';
          appendFileSync(f, w.restore.map((r) => [id, exp, electionId, proofIdOf(r.name), w.owner ?? '', r.indexId, gw].join(',')).join('\n') + '\n');
          row.receipts = w.restore.length;
        }
        Object.assign(row, await availability(id, w.sampleIds));
        Object.assign(row, await confirmed(id, w.sampleIds[1]));
        const after = await balances(c, m.env);
        row.balanceDelta = before.winc != null && after.winc != null ? before.winc - after.winc : null;
        row.freeUsed = before.free != null && after.free != null ? before.free - after.free : null;
        const model = pricing[m.env];
        row.usd = model ? round(w.winc * model.usdPerWinc, 4) : 0;
        row.sol = m.env === 'dev' ? round(w.winc / pricing.dev.wincPerSol, 6) : null;
        if (row.available === false) throw new Error('not readable from the gateway within 300 s');
        // The voter use case first (a few small reads), then the full restore of every proof.
        const paidBefore = payer?.spent() ?? 0, paysBefore = payer?.payments() ?? 0;
        Object.assign(row, await lookup(id, w, proofs, { fetch: payer?.fetch }));
        Object.assign(row, await read(id, w, proofs, { concurrency: conc, fetch: payer?.fetch }));
        if (payer) { row.x402Paid = round(payer.spent() - paidBefore, 6); row.x402Payments = payer.payments() - paysBefore; }
      } catch (e) {
        row.error = String(e?.message ?? e).slice(0, 300);
      }
      row.peakRssMB = rss.stop();
      res.runs.push(row);
      if (payer) Object.assign(res.meta.x402, { spentUsdc: round(payer.spent(), 6), payments: payer.payments(), refused: payer.refused() });
      save();
      printTable(RUN_COLS.filter(([k]) => ['method', 'exp', 'items', 'wireMB', 'uploadMs', 'uploadMBps', 'lastAvailMs', 'chargedWinc', 'downloadMs', 'identical', 'readError', 'error'].includes(k)), [row]);
      if (row.lookupN) printTable(LOOKUP_COLS.filter(([k]) => k !== 'electionId'), [row]);
    }
  }
  res.meta.finished = new Date().toISOString();
  save();
  console.log(`\nReports: ${dir}/report.{md,html}, results.{json,csv}`);
}

async function cmdReport() {
  const f = argv[1];
  const res = JSON.parse(readFileSync(f, 'utf8'));
  const dir = dirname(f);
  writeReports(res, dir);
  console.log(`rewrote ${dir}/report.{md,html}, results.csv`);
}

async function cmdStatus() {
  const res = JSON.parse(readFileSync(argv[1], 'utf8'));
  for (const r of res.runs.filter((x) => x.sampleIds)) {
    const env = METHODS[r.method]?.env;
    if (env !== 'dev' && env !== 'main') continue;
    for (const id of r.sampleIds) {
      const s = await fetch(`${(env === 'dev' ? DEV : MAIN).upload}/tx/${id}/status`).then((x) => (x.ok ? x.json() : { status: `HTTP ${x.status}` }));
      console.log(`${r.method} 2^${r.exp} ${id} ${s.status}`);
    }
  }
}

/** Manual: buy mainnet Turbo credits with real AR from the Arweave wallet. Without --yes: quote only. */
async function cmdTopupAr() {
  const ar = Number(argv[1]);
  if (!(ar > 0)) throw new Error('usage: node src/cli/bench.mjs topup-ar <AR> [--yes]');
  const c = clients();
  if (!c.mainTurbo) throw new Error(`Arweave key: ${c.arweaveError}`);
  const winston = Math.round(ar * WINSTON_PER_AR);
  const [quote, walletW, credits] = await Promise.all([
    retry(() => c.mainTurbo.getWincForToken({ tokenAmount: winston }), {}, { tries: 5 }),
    arWalletWinston(c.jwk),
    retry(() => c.mainTurbo.getBalance(), {}, { tries: 5 }),
  ]);
  const walletAr = round(walletW / WINSTON_PER_AR, 6);
  console.log(`${ar} AR ≈ ${Number(quote.winc).toLocaleString()} winc of mainnet Turbo credits; wallet has ${walletAr} AR; credits now ${Number(credits.winc).toLocaleString()} winc`);
  emit('quote', { ar, winc: Number(quote.winc), walletAr, creditsWinc: Number(credits.winc) });
  if (!flag('yes')) { console.log('dry run; add --yes to send real AR'); return; }
  const { res, dir, save } = newResults(`topup-ar ${ar}`);
  const payer = makeArPayer({ turbo: c.mainTurbo, maxAr: ar, walletWinston: () => arWalletWinston(c.jwk), log: (l) => console.log(l) });
  try { await payer.buy(ar); } finally {
    res.arTopups = payer.topups(); res.meta.arPay = { capAr: ar, spentAr: round(payer.spentAr(), 6) }; res.meta.finished = new Date().toISOString(); save();
  }
  console.log(`saved ${dir}`);
}

const commands = { predict: cmdPredict, topup: cmdTopup, 'topup-ar': cmdTopupAr, run: cmdRun, report: cmdReport, status: cmdStatus };
if (!commands[cmd]) {
  console.log('usage: node src/cli/bench.mjs predict | topup <SOL> [--yes] | topup-ar <AR> [--yes] | run --methods <list> [--proofs mine|random] [--pay-ar --max-ar <AR>] [--yes] | report <results.json> | status <results.json>');
  process.exit(1);
}
try {
  await commands[cmd]();
} catch (e) {
  emit('error', String(e?.message ?? e));
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
}
process.exit(0); // open keep-alive sockets would otherwise keep Node running
