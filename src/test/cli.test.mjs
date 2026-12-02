// Offline CLI tests: run the real commands as child processes, with a throwaway data folder (ARWEAVE_TEST_HOME)
// and no .env, so no keys and no network are involved. Run on Linux and Windows in CI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, copyFileSync, rmSync, statSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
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

function run(args, extraEnv = {}) {
  const env = { ...process.env, ARWEAVE_TEST_HOME: home, ...extraEnv };
  delete env.LD_PRELOAD;
  for (const k of Object.keys(env)) if (/^(ARWEAVE_|SOLANA_|EVM_|KTY|WALLET|MAINNET_)/.test(k) && k !== 'ARWEAVE_TEST_HOME') delete env[k]; // never a real key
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
  const upload = run(['upload', '--pay-ar']);
  assert.notEqual(upload.code, 0);
  assert.match(upload.out, /--pay-ar needs --max-ar/);
});
