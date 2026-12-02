// Offline CLI tests: run the real commands as child processes, with a throwaway data folder (ARWEAVE_TEST_HOME)
// and no .env, so no keys and no network are involved. Run on Linux and Windows in CI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, copyFileSync, rmSync, statSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative } from 'node:path';
import { randomBytes, generateKeyPairSync, createHash } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
// CLI_APP=<app folder> runs the same tests against a release bundle. A bundle inside the repo is copied to a temp
// folder first: there Node could otherwise fall back to the repo's node_modules and hide a missing dependency.
const APP = isolate(process.env.CLI_APP ? resolve(REPO, process.env.CLI_APP) : REPO);
function isolate(app) {
  if (app === REPO || relative(REPO, app).startsWith('..')) return app;
  const copy = join(mkdtempSync(join(tmpdir(), 'arweave-test-app-')), 'app');
  cpSync(app, copy, { recursive: true });
  return copy;
}
const MAIN = join(APP, 'src', 'cli', 'main.mjs');
let home, tmp;

function cleanEnv(extraEnv = {}) {
  const env = { ...process.env, ARWEAVE_TEST_HOME: home, ...extraEnv };
  delete env.LD_PRELOAD;
  for (const k of Object.keys(env)) if (/^(ARWEAVE_|SOLANA_|EVM_|BASE_SEPOLIA_|KTY$|N$|E$|D$|P$|Q$|DP$|DQ$|QI$|WALLET|MAINNET_)/.test(k) && k !== 'ARWEAVE_TEST_HOME') delete env[k]; // never a real key
  return env;
}

function run(args, extraEnv = {}) {
  const env = cleanEnv(extraEnv);
  const r = spawnSync(process.execPath, [MAIN, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'arweave-test-cli-'));
  home = join(tmp, 'data');
});
after(() => rmSync(tmp, { recursive: true, force: true }));

test('no command: usage lists the commands and the data folder', () => {
  const r = run([]);
  assert.equal(r.code, 0);
  for (const c of ['ui', 'bench', 'prepare', 'upload', 'fetch']) assert.match(r.out, new RegExp(`\\b${c}\\b`));
  assert.ok(r.out.includes(home), 'shows the data folder');
});

test('the data folder is created and gets the example files', () => {
  run([]);
  assert.ok(existsSync(join(home, '.env.example')));
  assert.ok(existsSync(join(home, 'local.config.example.json')));
  assert.match(readFileSync(join(home, 'uncompressed-ballots', 'README.txt'), 'utf8'), /Put your proof files here/);
});

test('version matches package.json', () => {
  const r = run(['version']);
  assert.equal(r.out.trim(), JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')).version);
});

test('unknown command: exit 2 with usage', () => {
  const r = run(['nope']);
  assert.equal(r.code, 2);
  assert.match(r.out, /unknown command: nope/);
});

test('bench without a subcommand prints its usage', () => {
  const r = run(['bench']);
  assert.match(r.out, /usage: .*predict .*topup-ar .*report/);
});

test('prepare: compresses, splits into ≤ 100,000-byte chunks and verifies the round trip', () => {
  const inDir = join(tmp, 'in'), outDir = join(tmp, 'out');
  mkdirSync(inDir, { recursive: true });
  const id = 'ab'.repeat(32);
  writeFileSync(join(inDir, `${id}.bin`), randomBytes(150_000));
  const r = run(['prepare', inDir, outDir]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /round-trip OK/);
  const files = readdirSync(join(outDir, id));
  assert.ok(files.includes('index.json'));
  const chunks = files.filter((f) => f.startsWith('chunk-'));
  assert.equal(chunks.length, 2);
  for (const c of chunks) assert.ok(statSync(join(outDir, id, c)).size <= 100_000);
});

test('prepare uses the data folder by default', () => {
  const id = 'cd'.repeat(32);
  mkdirSync(join(home, 'uncompressed-ballots'), { recursive: true });
  writeFileSync(join(home, 'uncompressed-ballots', `${id}.bin`), randomBytes(50_000));
  const r = run(['prepare']);
  assert.equal(r.code, 0, r.out);
  assert.ok(existsSync(join(home, 'out', id, 'index.json')));
});

test('bench report rebuilds report.md, report.html and results.csv (incl. AR top-ups) from results.json', () => {
  const dir = join(tmp, 'run1');
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(REPO, 'src', 'test', 'fixtures', 'results.json'), join(dir, 'results.json'));
  const r = run(['bench', 'report', join(dir, 'results.json')]);
  assert.equal(r.code, 0, r.out);
  for (const f of ['report.md', 'report.html', 'results.csv']) assert.ok(existsSync(join(dir, f)), f);
  const md = readFileSync(join(dir, 'report.md'), 'utf8');
  assert.match(md, /Mainnet top-ups: real AR/);
  assert.match(md, /Per voter/i);
});

test('paid flags are refused without their caps, before any network call', () => {
  const noCap = run(['bench', 'run', '--methods', 'mainnet-free', '--mainnet', '--yes-permanent', '--pay-ar']);
  assert.equal(noCap.code, 1);
  assert.match(noCap.out, /--pay-ar needs --max-ar/);
  const notMain = run(['bench', 'run', '--methods', 'dev-chunked', '--pay-ar', '--max-ar', '0.1']);
  assert.equal(notMain.code, 1);
  assert.match(notMain.out, /only pays mainnet uploads/);
  const mine = run(['bench', 'run', '--methods', 'dev-chunked', '--proofs', 'mine', '--min-exp', '3', '--max-exp', '10']);
  assert.equal(mine.code, 1);
  assert.match(mine.out, /1024 proofs needed, but the proofs folder has \d+/);
  const bad = run(['bench', 'run', '--methods', 'dev-chunked', '--proofs', 'real', '--max-exp', '3']);
  assert.match(bad.out, /proof source must be mine or random/);
  const upload = run(['upload', '--pay-ar']);
  assert.notEqual(upload.code, 0);
  assert.match(upload.out, /--pay-ar needs --max-ar/);
});

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

async function startUi() {
  const port = await freePort();
  const ui = spawn(process.execPath, [MAIN, 'ui'], { env: cleanEnv({ UI_PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`UI did not start: ${out}`)), 30_000);
      const on = (d) => { out += d; if (out.includes('Benchmark UI:')) { clearTimeout(t); res(); } };
      ui.stdout.on('data', on); ui.stderr.on('data', on);
      ui.on('exit', (c) => { clearTimeout(t); rej(new Error(`UI exited ${c}: ${out}`)); });
    });
  } catch (e) { ui.kill(); throw e; }
  return { ui, port };
}
const rawGet = (port, path, host) => new Promise((res) => {
  const c = connect({ host: '127.0.0.1', port }, () => c.end(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
  let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => res(b));
});

test('UI: proof files imported in the Proofs card land in the proofs folder; names are checked', async () => {
  const { ui, port } = await startUi();
  try {
    const base = `http://127.0.0.1:${port}`;
    const before = await (await fetch(`${base}/api/proofs`)).json();
    assert.equal(before.dir, join(home, 'uncompressed-ballots'));
    const id = 'ef'.repeat(32);
    const bytes = randomBytes(2000);
    const up = (name, body, type = 'application/octet-stream') => fetch(`${base}/api/proofs?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': type }, body });
    let r = await up(`${id}.bin`, bytes);
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await r.json()).result, 'imported');
    assert.ok(readFileSync(join(home, 'uncompressed-ballots', `${id}.bin`)).equals(bytes));
    assert.equal((await (await up(`${id}.bin`, bytes)).json()).result, 'skipped');
    assert.equal((await up(`${id}.bin`, randomBytes(10))).status, 409);
    for (const bad of ['../evil.bin', '..\\evil.bin', 'evil.txt', '.env']) assert.equal((await up(bad, bytes)).status, 400, bad);
    assert.ok(!existsSync(join(home, 'evil.bin')));
    assert.equal((await up('x.bin', bytes, 'text/plain')).status, 415);
    const st = await (await fetch(`${base}/api/proofs`)).json();
    assert.equal(st.count, before.count + 1);
    assert.ok(st.files.some((f) => f.name === `${id}.bin` && f.size === 2000));
    assert.match(await rawGet(port, '/api/proofs', `evil.example:${port}`), /^HTTP\/1\.1 403/);
    const del = await fetch(`${base}/api/proofs?name=${id}.bin`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).status.count, before.count);
  } finally {
    ui.kill();
  }
});

test('UI: a key file imported in the Wallets panel lands in .env; no response ever contains the key', async () => {
  const { ui, port } = await startUi();
  try {
    const base = `http://127.0.0.1:${port}`;
    const jwk = generateKeyPairSync('rsa', { modulusLength: 4096, publicExponent: 65537 }).privateKey.export({ format: 'jwk' });
    const address = createHash('sha256').update(Buffer.from(jwk.n, 'base64url')).digest('base64url');
    const post = await fetch(`${base}/api/keys/arweave`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jwk }) });
    const postText = await post.text();
    assert.equal(post.status, 200, postText);
    assert.equal(JSON.parse(postText).address, address);
    const status = await fetch(`${base}/api/keys/status`);
    const statusText = await status.text();
    const st = JSON.parse(statusText);
    assert.equal(st.arweave.set, true);
    assert.equal(st.arweave.source, '.env');
    assert.equal(st.arweave.address, address);
    for (const t of [postText, statusText]) {
      assert.doesNotMatch(t, /"d"/);
      for (const v of [jwk.d, jwk.p, jwk.q]) assert.ok(!t.includes(v), 'a response contains key material');
    }
    assert.match(readFileSync(join(home, '.env'), 'utf8'), /^KTY=RSA$/m);
    // Broken JSON: the error must not quote the body back.
    const broken = await fetch(`${base}/api/keys/arweave`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: `{"jwk": ${jwk.d}` });
    assert.equal(broken.status, 400);
    assert.ok(!(await broken.text()).includes(jwk.d.slice(0, 20)));
    // Foreign Host header (DNS rebinding) is refused.
    const foreign = await new Promise((res) => {
      const c = connect({ host: '127.0.0.1', port }, () => c.end(`GET /api/keys/status HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`));
      let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => res(b));
    });
    assert.match(foreign, /^HTTP\/1\.1 403/);
    const del = await fetch(`${base}/api/keys/arweave`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(JSON.parse(await del.text()).status.arweave.set, false);
    assert.match(readFileSync(join(home, '.env'), 'utf8'), /^D=$/m);
  } finally {
    ui.kill();
  }
});

