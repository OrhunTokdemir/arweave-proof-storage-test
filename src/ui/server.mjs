// Local web UI for the benchmark: `npm run ui` → http://127.0.0.1:8787
// Plain node:http, no framework. Listens on 127.0.0.1 only and rejects foreign Host/Origin headers
// (DNS rebinding, cross-site requests). Keys stay in this process: the page only ever gets public addresses.
// Uploads and top-ups run the bench CLI as a child process, and only after a dry run whose confirm token matches.
// The Wallets setup card saves keys into <data>/.env (src/lib/envfile.mjs): /api/keys* accept loopback requests only,
// never echo a key back and never log one.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, existsSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, extname, basename } from 'node:path';
import bs58 from 'bs58';
import Arweave from 'arweave';
import { Connection, PublicKey } from '@solana/web3.js';
import { TurboFactory, developmentTurboConfiguration } from '@ardrive/turbo-sdk';
import { root, ROOT, appRoot } from '../lib/paths.mjs';
import { sha256 } from '../lib/common.mjs';
import { loadWallet, loadSolanaKey, solanaAddress, solanaRpcUrl } from '../lib/wallet.mjs';
import { MAIN } from '../bench/pricing.mjs';
import { METHODS, GATEWAYS, MAINNET_READ_GATEWAYS, KNOWN_NULLIFIER, KNOWN_PUBLISHER, findByReceipt, fetchProof } from '../bench/methods.mjs';
import { listProofs, syntheticNullifier } from '../bench/datasets.mjs';
import { retry, now, round } from '../bench/metrics.mjs';
import { evmAddress, usdcBalance, makePayer } from '../bench/x402.mjs';
import { perVoter, projection } from '../bench/report.mjs';
import { runArgs, RUN_CAP_EXP, AR_CAP_MAX } from './args.mjs';
import { arWalletWinston, arAddressWinston, WINSTON_PER_AR } from '../lib/arpay.mjs';
import { importArweaveJwk, removeArweave, saveKeys, keyStatus } from '../lib/envfile.mjs';
import { proofStatus, saveProof, removeProof, openProofDir, PROOF_MAX_BYTES } from '../lib/proofstore.mjs';

const PORT = Number(process.env.UI_PORT ?? 8787);
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const PUBLIC = appRoot('src/ui/public');
const RESULTS = root('bench-results');
const BENCH = appRoot('src/cli/bench.mjs');
const SECRET = randomBytes(32); // signs confirm tokens; new on every server start

// ---------------------------------------------------------------- helpers
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
};
const bad = (res, msg, code = 400) => send(res, code, { error: msg });
async function body(req, max = 100_000) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > max) throw new Error('body too large'); }
  // Generic message: JSON.parse errors quote the input, which may be key material.
  try { return s ? JSON.parse(s) : {}; } catch { throw new Error('invalid JSON'); }
}
/** Raw request body (a proof file), at most `max` bytes. */
async function rawBody(req, max) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw Object.assign(new Error(`the file is larger than ${max / 1024 / 1024} MB`), { code: 413 });
    parts.push(c);
  }
  return Buffer.concat(parts);
}
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const publisherOf = (solAddr) => createHash('sha256').update(bs58.decode(solAddr)).digest('base64url');
const token = (obj) => createHash('sha256').update(SECRET).update(JSON.stringify(obj)).digest('hex');
const DIR_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+Z$/;

// ---------------------------------------------------------------- jobs (one at a time) + console
const sse = new Set();
const log = [];
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const r of sse) r.write(msg);
}
function logLine(line, stream = 'out') {
  const entry = { at: new Date().toISOString(), stream, line };
  log.push(entry);
  if (log.length > 3000) log.shift();
  broadcast('log', entry);
}

let job = null; // { id, kind, args, status, startedAt, endedAt, dir, exitCode, child, error }
const jobView = (j) => j && { id: j.id, kind: j.kind, args: j.args, status: j.status, startedAt: j.startedAt, endedAt: j.endedAt ?? null, dir: j.dir ?? null, exitCode: j.exitCode ?? null, error: j.error ?? null, pid: j.child?.pid ?? null };

/** Run the bench CLI. Resolves with { code, tags } where tags holds the @@ lines; streams output to the console. */
function runBench(args, onTag) {
  const env = { ...process.env };
  delete env.LD_PRELOAD; // editor-injected addons crash child Node processes
  const child = spawn(process.execPath, [BENCH, ...args, '--json'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tags = {};
  const pump = (stream, name) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (/^bigint: Failed to load bindings/.test(line)) continue;
        const m = /^@@(\w+) (.*)$/.exec(line);
        if (m) { try { tags[m[1]] = JSON.parse(m[2]); onTag?.(m[1], tags[m[1]]); } catch { /* ignore */ } continue; }
        logLine(line, name);
      }
    });
  };
  pump(child.stdout, 'out');
  pump(child.stderr, 'err');
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, tags })));
  return { child, done };
}

function startJob(kind, args) {
  if (job?.status === 'running') throw Object.assign(new Error(`a ${job.kind} is already running`), { code: 409 });
  const j = { id: randomBytes(6).toString('hex'), kind, args, status: 'running', startedAt: new Date().toISOString() };
  logLine(`$ node src/cli/bench.mjs ${args.join(' ')}`, 'cmd');
  const { child, done } = runBench(args, (tag, v) => { if (tag === 'dir') { j.dir = basename(v); broadcast('job', jobView(j)); } if (tag === 'error') j.error = v; });
  j.child = child;
  job = j;
  broadcast('job', jobView(j));
  done.then(({ code }) => {
    j.exitCode = code;
    j.endedAt = new Date().toISOString();
    if (j.status === 'running') j.status = code === 0 ? 'done' : 'error';
    j.child = null;
    logLine(`${kind} ${j.status} (exit ${code})`, 'cmd');
    broadcast('job', jobView(j));
  });
  return j;
}

function stopJob() {
  if (job?.status !== 'running' || !job.child) return false;
  job.status = 'stopped';
  const c = job.child;
  c.kill('SIGTERM');
  setTimeout(() => { if (c.exitCode === null) c.kill('SIGKILL'); }, 5000).unref();
  return true;
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stopJob(); setTimeout(() => process.exit(0), 300); });
process.on('exit', () => job?.child?.kill('SIGKILL'));

// ---------------------------------------------------------------- data for the tabs
async function wallets() {
  const R = (fn) => retry(fn, {}, { tries: 4 });
  const out = { solana: {}, arweave: {}, evm: {} };
  try {
    const key = loadSolanaKey();
    const addr = solanaAddress(key);
    out.solana = { address: addr, publisher: publisherOf(addr), rpc: solanaRpcUrl().replace(/\?.*$/, '').replace(/(api[-_]?key=)[^&]+/i, '$1…') };
    const conn = new Connection(solanaRpcUrl());
    out.solana.sol = (await R(() => conn.getBalance(new PublicKey(addr)))) / 1e9;
    const t = TurboFactory.authenticated({ privateKey: key, token: 'solana', gatewayUrl: solanaRpcUrl(), ...developmentTurboConfiguration });
    out.solana.turboWinc = Number((await R(() => t.getBalance())).winc);
    out.solana.wincPerSol = Number((await R(() => t.getWincForToken({ tokenAmount: 1e9 }))).winc);
    try { out.solana.freeBytes = (await R(() => t.getFreeStatus()))?.bytesRemaining ?? null; } catch { out.solana.freeBytes = null; }
  } catch (e) { out.solana.error = String(e.message ?? e); }
  let jwk = null;
  try { jwk = loadWallet(); } catch (e) { out.arweave.error = String(e.message ?? e); }
  const watch = process.env.ARWEAVE_WATCH_ADDRESS?.trim();
  if (jwk) {
    try {
      out.arweave.address = await Arweave.init({}).wallets.jwkToAddress(jwk);
      try { out.arweave.ar = (await R(() => arWalletWinston(jwk))) / WINSTON_PER_AR; } catch { out.arweave.ar = null; }
      const t = TurboFactory.authenticated({ privateKey: jwk, token: 'arweave', uploadServiceConfig: { url: MAIN.upload } });
      out.arweave.turboWinc = Number((await R(() => t.getBalance())).winc);
      try { out.arweave.freeBytes = (await R(() => t.getFreeStatus()))?.bytesRemaining ?? null; } catch { out.arweave.freeBytes = null; }
    } catch (e) { out.arweave.error = String(e.message ?? e); }
  } else if (watch && /^[A-Za-z0-9_-]{43}$/.test(watch)) {
    // Watch-only: balances of an address without its key. Nothing can be uploaded or paid from here.
    out.arweave = { address: watch, watchOnly: true, note: 'watch-only: import the key to upload' };
    try { out.arweave.ar = (await R(() => arAddressWinston(watch))) / WINSTON_PER_AR; } catch { out.arweave.ar = null; }
    try { out.arweave.turboWinc = Number((await R(() => TurboFactory.unauthenticated({ uploadServiceConfig: { url: MAIN.upload } }).getBalance(watch))).winc); } catch { out.arweave.turboWinc = null; }
  }
  const evm = evmAddress();
  if (evm.error) out.evm.error = evm.error;
  else {
    out.evm.address = evm.address;
    try { out.evm.usdc = await R(() => usdcBalance(evm.address)); } catch (e) { out.evm.error = `balance: ${e.message}`; }
  }
  return out;
}

function listResults() {
  if (!existsSync(RESULTS)) return [];
  return readdirSync(RESULTS).filter((d) => DIR_RE.test(d) && existsSync(join(RESULTS, d, 'results.json'))).sort().reverse().map((d) => {
    try {
      const r = JSON.parse(readFileSync(join(RESULTS, d, 'results.json'), 'utf8'));
      const exps = (r.runs ?? []).map((x) => x.exp);
      const kind = r.runs?.length ? 'run' : r.topup ? 'topup' : r.arTopups?.length ? 'topup-ar' : r.predict?.length ? 'predict' : 'empty';
      return {
        dir: d, kind, started: r.meta?.started, finished: r.meta?.finished ?? null, command: r.meta?.command,
        rows: r.runs?.length ?? 0, minExp: exps.length ? Math.min(...exps) : null, maxExp: exps.length ? Math.max(...exps) : null,
        errors: (r.runs ?? []).filter((x) => x.error).length, methods: [...new Set((r.runs ?? []).map((x) => x.method))],
        notes: r.meta?.notes ?? null, receipts: existsSync(join(RESULTS, d, 'receipts.csv')),
      };
    } catch { return { dir: d, kind: 'unreadable' }; }
  });
}

/** Prefill values for "Find a proof": per row of the newest run, its election id and a few voter nullifiers. */
function findExamples(solPublisher) {
  const latest = listResults().find((r) => r.kind === 'run' && r.rows);
  // The mainnet example comes from the git-ignored local.config.json; null when it is not set up.
  const out = { mainnet: KNOWN_NULLIFIER && KNOWN_PUBLISHER ? { network: 'main', nullifier: KNOWN_NULLIFIER, owner: KNOWN_PUBLISHER, electionId: '' } : null, rows: [] };
  if (!latest) return out;
  const res = JSON.parse(readFileSync(join(RESULTS, latest.dir, 'results.json'), 'utf8'));
  for (const r of res.runs ?? []) {
    if (!r.electionId || r.error || METHODS[r.method]?.layout !== 'chunked') continue;
    let names = [];
    // Older runs say real/synthetic (real up to 2^7); newer ones mine/random.
    const mine = r.data ? r.data === 'mine' || r.data === 'real' : r.exp <= 7;
    try { names = mine ? listProofs().slice(0, 3).map((p) => p.name.replace(/\.bin$/, '')) : [0, 1, 2].map((i) => syntheticNullifier(i)); } catch { /* proof dir unreadable */ }
    out.rows.push({ network: 'dev', exp: r.exp, electionId: r.electionId, owner: r.owner ?? solPublisher ?? '', nullifiers: names, run: latest.dir });
  }
  return out;
}

/** Page through a run's receipts.csv (streamed, so 2^16 lines are fine). q = nullifier prefix, exp = one size. */
async function receipts(dir, qs) {
  const f = join(RESULTS, dir, 'receipts.csv');
  if (!existsSync(f)) return { total: 0, rows: [], note: 'this run has no receipts file (runs before 2026-12-02 did not write one)' };
  const offset = Math.max(0, Number(qs.get('offset')) || 0), limit = Math.min(200, Math.max(1, Number(qs.get('limit')) || 50));
  const q = String(qs.get('q') ?? '').toLowerCase().replace(/[^0-9a-z_-]/g, '');
  const exp = qs.get('exp') ? Number(qs.get('exp')) : null;
  const rows = [];
  let total = 0, header = null;
  for await (const line of createInterface({ input: createReadStream(f), crlfDelay: Infinity })) {
    if (!line) continue;
    const cells = line.split(',');
    if (!header) { header = cells; continue; }
    const r = Object.fromEntries(header.map((h, i) => [h, cells[i]]));
    if (q && !r.nullifier.toLowerCase().startsWith(q)) continue;
    if (exp != null && Number(r.exp) !== exp) continue;
    if (total >= offset && rows.length < limit) rows.push({ ...r, exp: Number(r.exp) });
    total++;
  }
  return { total, offset, rows };
}

const proofCache = new Map(); // indexId -> { bytes, name } for "Download proof", last 20
async function find(p) {
  const nullifier = String(p.nullifier ?? '').trim();
  const owner = String(p.owner ?? '').trim();
  const electionId = String(p.electionId ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(nullifier)) throw new Error('nullifier: 1–128 characters of A–Z a–z 0–9 _ -');
  if (!/^[A-Za-z0-9_-]{43}$/.test(owner)) throw new Error('publisher address: 43 characters (Arweave-style address)');
  if (electionId && !/^[A-Za-z0-9_.:-]{1,128}$/.test(electionId)) throw new Error('election id: up to 128 characters of A–Z a–z 0–9 _ . : -');
  const gateways = p.network === 'main' ? MAINNET_READ_GATEWAYS : [GATEWAYS.dev];
  const base = gateways.includes(p.gateway) ? p.gateway : gateways[0];
  let payer = null;
  if (p.pay402) {
    const cap = Number(p.maxUsdc);
    if (!(cap > 0 && cap <= 1)) throw new Error('max USDC must be > 0 and ≤ 1');
    payer = await makePayer({ maxUsdc: cap });
  }
  const t0 = now();
  const stats = {}; // a mainnet 402 switches to the next mainnet gateway; recorded here
  const ids = await findByReceipt(base, { owner, electionId: electionId || null, nullifier }, stats);
  const t1 = now();
  const out = { gateway: base, found: ids, findMs: round(t1 - t0, 0) };
  if (ids.length !== 1) {
    out.note = ids.length ? 'more than one proof matches: add the election id'
      : p.network === 'dev' ? 'no proof found. Test-service uploads are never mined, so ar-io.dev only keeps them searchable for a limited time (hours); the files still download by id'
        : 'no proof found for this receipt';
    return out;
  }
  const pr = await fetchProof(base, ids[0], stats, payer?.fetch);
  out.gateway = pr.gateway ?? base;
  if (stats.paywalled) out.paymentAsked = stats.paywalled; // { gateway: what it asked }
  out.downloadMs = round(now() - t1, 0);
  out.totalMs = round(now() - t0, 0);
  out.indexId = ids[0];
  out.size = pr.bytes.length;
  out.downloadedBytes = pr.downloaded;
  out.chunks = pr.index.chunkCount;
  out.sha256 = sha256(pr.bytes);
  const local = root('uncompressed-ballots', `${nullifier}.bin`);
  const local2 = existsSync(local) ? local : null;
  out.matchesLocal = local2 ? pr.bytes.equals(readFileSync(local2)) : null;
  if (payer) out.paidUsdc = payer.spent();
  proofCache.set(ids[0], { bytes: pr.bytes, name: `${nullifier}.bin` });
  if (proofCache.size > 20) proofCache.delete(proofCache.keys().next().value);
  return out;
}

// ---------------------------------------------------------------- routes
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const plans = new Map(); // token -> { args, at }

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const M = req.method;

  if (M === 'GET' && (path === '/' || path === '/app.js' || path === '/style.css')) {
    const f = join(PUBLIC, path === '/' ? 'index.html' : path.slice(1));
    return send(res, 200, readFileSync(f), TYPES[extname(f)]);
  }
  if (M === 'GET' && path === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ job: jobView(job), log: log.slice(-500) })}\n\n`);
    sse.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => { clearInterval(ping); sse.delete(res); });
    return;
  }
  if (M === 'GET' && path === '/api/meta') {
    let publisher = null;
    try { publisher = publisherOf(solanaAddress(loadSolanaKey())); } catch { /* no key */ }
    return send(res, 200, {
      methods: METHODS, runCapExp: RUN_CAP_EXP, gateways: { dev: [GATEWAYS.dev], main: MAINNET_READ_GATEWAYS },
      evm: evmAddress().address ? true : false, examples: findExamples(publisher),
    });
  }
  if (M === 'GET' && path === '/api/wallets') return send(res, 200, await wallets());
  if (M === 'GET' && path === '/guide') {
    const f = appRoot('docs', 'USER_GUIDE.html');
    if (!existsSync(f)) return send(res, 404, 'The user guide is not rendered here. Run: npm run guide', 'text/plain; charset=utf-8');
    return send(res, 200, readFileSync(f), TYPES['.html']);
  }
  if (path.startsWith('/api/keys')) {
    // Key endpoints: this machine only (on top of the Host/Origin checks); responses never contain a key.
    if (!LOOPBACK.has(req.socket.remoteAddress)) return bad(res, 'forbidden', 403);
    if (M === 'GET' && path === '/api/keys/status') return send(res, 200, keyStatus());
    if (M === 'DELETE' && path === '/api/keys/arweave') { removeArweave(); return send(res, 200, { ok: true, status: keyStatus() }); }
    if (M === 'POST' && path === '/api/keys/arweave') {
      const p = await body(req, 64 * 1024);
      const { address } = importArweaveJwk(p.jwk);
      return send(res, 200, { ok: true, address, status: keyStatus() });
    }
    if (M === 'POST' && path === '/api/keys') {
      saveKeys(await body(req, 16 * 1024));
      return send(res, 200, { ok: true, status: keyStatus() });
    }
    return bad(res, 'not found', 404);
  }
  if (path.startsWith('/api/proofs')) {
    // The proofs folder: this machine only. Names are checked in proofstore.mjs (no paths), the folder is fixed.
    if (!LOOPBACK.has(req.socket.remoteAddress)) return bad(res, 'forbidden', 403);
    if (M === 'GET' && path === '/api/proofs') return send(res, 200, proofStatus());
    if (M === 'POST' && path === '/api/proofs/open') { openProofDir(); return send(res, 200, { ok: true }); }
    if (path === '/api/proofs' && (M === 'POST' || M === 'DELETE')) {
      if (job?.status === 'running') return bad(res, `a ${job.kind} is running; change the proofs when it is done`, 409);
      const name = url.searchParams.get('name') ?? '';
      if (M === 'DELETE') { removeProof(name); return send(res, 200, { ok: true, status: proofStatus() }); }
      const result = saveProof(name, await rawBody(req, PROOF_MAX_BYTES));
      return send(res, 200, { ok: true, result });
    }
    return bad(res, 'not found', 404);
  }
  if (M === 'GET' && path === '/api/job') {
    let results = null;
    if (job?.dir && existsSync(join(RESULTS, job.dir, 'results.json'))) results = JSON.parse(readFileSync(join(RESULTS, job.dir, 'results.json'), 'utf8'));
    return send(res, 200, { job: jobView(job), results });
  }
  if (M === 'GET' && path === '/api/results') return send(res, 200, listResults());
  let m;
  if (M === 'GET' && (m = /^\/api\/results\/([^/]+)$/.exec(path))) {
    if (!DIR_RE.test(m[1]) || !existsSync(join(RESULTS, m[1], 'results.json'))) return bad(res, 'no such run', 404);
    const r = JSON.parse(readFileSync(join(RESULTS, m[1], 'results.json'), 'utf8'));
    // Derived tables (also in report.md): computed here so older runs get them too.
    return send(res, 200, { ...r, perVoter: perVoter(r), projection: projection(r), hasReceipts: existsSync(join(RESULTS, m[1], 'receipts.csv')) });
  }
  if (M === 'GET' && (m = /^\/api\/results\/([^/]+)\/receipts$/.exec(path))) {
    if (!DIR_RE.test(m[1])) return bad(res, 'no such run', 404);
    return send(res, 200, await receipts(m[1], url.searchParams));
  }
  if (M === 'GET' && (m = /^\/reports\/([^/]+)\/receipts\.csv$/.exec(path))) {
    const f = join(RESULTS, m[1], 'receipts.csv');
    if (!DIR_RE.test(m[1]) || !existsSync(f)) return bad(res, 'this run has no receipts file', 404);
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="receipts-${m[1]}.csv"`, 'cache-control': 'no-store' });
    return createReadStream(f).pipe(res);
  }
  if (M === 'GET' && (m = /^\/reports\/([^/]+)\/report\.html$/.exec(path))) {
    const f = join(RESULTS, m[1], 'report.html');
    if (!DIR_RE.test(m[1]) || !existsSync(f)) return bad(res, 'no such report', 404);
    return send(res, 200, readFileSync(f), TYPES['.html']);
  }
  if (M === 'GET' && (m = /^\/api\/proof\/([A-Za-z0-9_-]{43})$/.exec(path))) {
    const p = proofCache.get(m[1]);
    if (!p) return bad(res, 'look the proof up first', 404);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${p.name}"`, 'cache-control': 'no-store' });
    return res.end(p.bytes);
  }

  if (M !== 'POST') return bad(res, 'not found', 404);
  const p = await body(req);

  if (path === '/api/plan') {
    if (job?.status === 'running') return bad(res, `a ${job.kind} is running; wait or stop it`, 409);
    const args = runArgs(p);
    logLine(`$ node src/cli/bench.mjs ${args.join(' ')}   (dry run)`, 'cmd');
    const { done } = runBench(args);
    const { code, tags } = await done;
    if (!tags.plan) return bad(res, tags.error ?? `dry run failed (exit ${code}); see the console`);
    const tk = token({ args, need: tags.plan.need });
    plans.set(tk, { args, at: Date.now() });
    return send(res, 200, { plan: tags.plan, token: tags.plan.error ? null : tk, error: tags.plan.error ?? tags.error ?? null });
  }
  if (path === '/api/run') {
    const args = runArgs(p);
    const saved = plans.get(String(p.token ?? ''));
    if (!saved || JSON.stringify(saved.args) !== JSON.stringify(args) || Date.now() - saved.at > 15 * 60_000) return bad(res, 'run the dry run again and confirm its cost (missing, changed or expired confirmation)');
    plans.delete(p.token);
    return send(res, 200, { job: jobView(startJob('run', [...args, '--yes'])) });
  }
  if (path === '/api/stop') return send(res, 200, { stopped: stopJob() });
  if (path === '/api/topup/quote') {
    const sol = Number(p.sol);
    if (!(sol > 0 && sol <= 5)) return bad(res, 'SOL must be > 0 and ≤ 5');
    if (job?.status === 'running') return bad(res, `a ${job.kind} is running`, 409);
    const { done } = runBench(['topup', String(sol)]);
    const { tags } = await done;
    if (!tags.quote) return bad(res, tags.error ?? 'quote failed; see the console');
    const tk = token({ topup: sol });
    plans.set(tk, { args: ['topup', String(sol)], at: Date.now() });
    return send(res, 200, { quote: tags.quote, token: tk });
  }
  if (path === '/api/topup') {
    const sol = Number(p.sol);
    const saved = plans.get(String(p.token ?? ''));
    if (!saved || saved.args[0] !== 'topup' || saved.args[1] !== String(sol) || Date.now() - saved.at > 15 * 60_000) return bad(res, 'get a fresh quote and confirm it');
    plans.delete(p.token);
    return send(res, 200, { job: jobView(startJob('topup', ['topup', String(sol), '--yes'])) });
  }
  if (path === '/api/topup-ar/quote') {
    const ar = Number(p.ar);
    if (!(ar > 0 && ar <= AR_CAP_MAX)) return bad(res, `AR must be > 0 and ≤ ${AR_CAP_MAX}`);
    if (job?.status === 'running') return bad(res, `a ${job.kind} is running`, 409);
    const { done } = runBench(['topup-ar', String(ar)]);
    const { tags } = await done;
    if (!tags.quote) return bad(res, tags.error ?? 'quote failed; see the console');
    const tk = token({ topupAr: ar });
    plans.set(tk, { args: ['topup-ar', String(ar)], at: Date.now() });
    return send(res, 200, { quote: tags.quote, token: tk });
  }
  if (path === '/api/topup-ar') {
    const ar = Number(p.ar);
    const saved = plans.get(String(p.token ?? ''));
    if (!saved || saved.args[0] !== 'topup-ar' || saved.args[1] !== String(ar) || Date.now() - saved.at > 15 * 60_000) return bad(res, 'get a fresh quote and confirm it');
    plans.delete(p.token);
    return send(res, 200, { job: jobView(startJob('topup-ar', ['topup-ar', String(ar), '--yes'])) });
  }
  if (path === '/api/find') return send(res, 200, await find(p));
  return bad(res, 'not found', 404);
}

const server = http.createServer(async (req, res) => {
  // Only this machine, only this page: blocks DNS rebinding and cross-site requests from other tabs.
  if (!HOSTS.has(req.headers.host ?? '')) return bad(res, 'forbidden host', 403);
  if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return bad(res, 'forbidden origin', 403);
  // POST bodies are JSON, except a proof file (octet-stream): neither type can be sent cross-site without a preflight.
  const type = String(req.headers['content-type'] ?? '');
  const proofUpload = req.method === 'POST' && new URL(req.url, 'http://x').pathname === '/api/proofs';
  if (req.method === 'POST' && !type.startsWith(proofUpload ? 'application/octet-stream' : 'application/json')) return bad(res, proofUpload ? 'send the file as application/octet-stream' : 'JSON only', 415);
  try { await route(req, res); } catch (e) {
    if (!res.headersSent) bad(res, String(e?.message ?? e), [404, 409, 413].includes(e?.code) ? e.code : 400);
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`Benchmark UI: http://127.0.0.1:${PORT}  (Ctrl+C stops it and any running job)`));
