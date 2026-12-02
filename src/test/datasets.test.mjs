// Proof sources for the benchmark (src/bench/datasets.mjs) and the proofs folder the UI imports into
// (src/lib/proofstore.mjs). Throwaway data folder; no network, no .env.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'arweave-test-datasets-'));
delete process.env.BENCH_PROOF_DIR;
process.env.ARWEAVE_TEST_HOME = home; // before the imports: paths.mjs reads it once
const ds = await import(pathToFileURL(join(REPO, 'src', 'bench', 'datasets.mjs')).href);
const ps = await import(pathToFileURL(join(REPO, 'src', 'lib', 'proofstore.mjs')).href);
const { compress, MAX_CHUNK_BYTES } = await import(pathToFileURL(join(REPO, 'src', 'lib', 'common.mjs')).href);
after(() => rmSync(home, { recursive: true, force: true }));

test('generated proofs: deterministic, real size, and about as hard to compress as real proofs', () => {
  const a = ds.dataset(8, { source: 'random' });
  const b = ds.dataset(8, { source: 'random' });
  let raw = 0, z = 0;
  for (const [i, p] of a.entries()) {
    assert.ok(p.bytes.equals(b[i].bytes), 'same seed, same bytes');
    assert.equal(p.name, b[i].name);
    assert.match(p.name, /^[0-9a-f]{64}\.bin$/);
    assert.ok(p.bytes.length >= ds.RANDOM_MIN_BYTES && p.bytes.length <= ds.RANDOM_MAX_BYTES, `size ${p.bytes.length}`);
    raw += p.bytes.length;
    z += compress(p.bytes).length;
  }
  const ratio = z / raw;
  assert.ok(ratio > 0.95 && ratio < 0.97, `zstd ratio ${ratio.toFixed(4)} should be close to real proofs' ${ds.REAL_ZSTD_RATIO}`);
  // Like a real proof, each one needs 2 chunks of at most 100,000 bytes.
  assert.equal(Math.ceil(compress(a[0].bytes).length / MAX_CHUNK_BYTES), 2);
  assert.ok(!ds.dataset(1, { source: 'random', seed: 2 })[0].bytes.equals(a[0].bytes), 'another seed, other bytes');
  assert.equal(new Set(a.map((p) => p.name)).size, 8);
});

test('sizes without the data: random estimates match the generated proofs', () => {
  const sizes = ds.datasetSizes(8, { source: 'random' });
  const real = ds.dataset(8, { source: 'random' });
  for (const [i, s] of sizes.entries()) {
    assert.equal(s.raw, real[i].bytes.length);
    assert.ok(Math.abs(s.z - compress(real[i].bytes).length) / s.z < 0.01, 'estimate within 1 %');
  }
  assert.equal(ds.datasetSizes(1024, { source: 'random' }).length, 1024);
});

test('the source must be named; "mine" needs enough files and says what to do', () => {
  assert.throws(() => ds.dataset(4, {}), /mine or random/);
  assert.throws(() => ds.dataset(4, { source: 'real' }), /mine or random/);
  assert.equal(ds.proofDir(), join(home, 'uncompressed-ballots'));
  assert.throws(() => ds.dataset(4, { source: 'mine' }), /4 proofs needed, but the proofs folder has 0.*--proofs random/);
  assert.throws(() => ds.chooseSource(undefined, 4), /has 0 proofs, 4 needed.*--proofs random/);
  assert.equal(ds.chooseSource(undefined, 4, { fallback: true }).source, 'random');
  assert.equal(ds.chooseSource('random', 4).source, 'random');
  assert.throws(() => ds.chooseSource('mine', 4, { fallback: true }), /4 proofs needed/, 'an explicit choice never falls back');
  assert.throws(() => ds.chooseSource('--yes', 4), /mine or random/);
});

test('the proofs folder: created with a README, files imported, checked and removed', () => {
  const dir = ps.ensureProofDir();
  assert.equal(dir, join(home, 'uncompressed-ballots'));
  assert.match(readFileSync(join(dir, 'README.txt'), 'utf8'), /Import proof files/);
  const files = Array.from({ length: 4 }, (_, i) => ({ name: `${String(i).repeat(64)}.bin`, bytes: randomBytes(1000 + i) }));
  for (const f of files) assert.equal(ps.saveProof(f.name, f.bytes), 'imported');
  assert.equal(ps.saveProof(files[0].name, files[0].bytes), 'skipped', 'the same file again');
  assert.throws(() => ps.saveProof(files[0].name, randomBytes(10)), (e) => e.code === 409);
  for (const bad of ['../x.bin', 'a/b.bin', 'a\\b.bin', '.hidden.bin', 'x.txt', 'x.bin.exe', '', 'x'.repeat(130) + '.bin']) {
    assert.throws(() => ps.saveProof(bad, Buffer.from('x')), (e) => e.code === 400, bad);
  }
  assert.throws(() => ps.saveProof('empty.bin', Buffer.alloc(0)), /empty/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), [], 'no temp files left');
  assert.ok(!existsSync(join(home, 'x.bin')));

  const st = ps.proofStatus();
  assert.equal(st.count, 4);
  assert.equal(st.bytes, files.reduce((a, f) => a + f.bytes.length, 0));
  assert.deepEqual(st.files.map((f) => f.name), files.map((f) => f.name));

  // "mine" reads exactly these files, in name order.
  const mine = ds.dataset(4, { source: 'mine' });
  assert.deepEqual(mine.map((p) => p.name), files.map((f) => f.name));
  assert.ok(mine[2].bytes.equals(files[2].bytes));
  assert.deepEqual(ds.datasetSizes(4, { source: 'mine' }).map((s) => s.raw), files.map((f) => f.bytes.length));
  assert.equal(ds.chooseSource(undefined, 4).source, 'mine');
  assert.throws(() => ds.dataset(8, { source: 'mine' }), /8 proofs needed, but the proofs folder has 4/);

  ps.removeProof(files[3].name);
  assert.equal(ps.proofStatus().count, 3);
  assert.throws(() => ps.removeProof(files[3].name), (e) => e.code === 404);
  assert.throws(() => ps.removeProof('../.env'), (e) => e.code === 400);
});

test('BENCH_PROOF_DIR (environment or .env) points "mine" at another folder', () => {
  const other = join(home, 'elsewhere');
  mkdirSync(other);
  writeFileSync(join(other, 'a.bin'), randomBytes(500));
  const h2 = mkdtempSync(join(tmpdir(), 'arweave-test-datasets-env-'));
  try {
    writeFileSync(join(h2, '.env'), `BENCH_PROOF_DIR=${other}\n`);
    const env = { ...process.env, ARWEAVE_TEST_HOME: h2 };
    delete env.BENCH_PROOF_DIR;
    const code = `const ds = await import(${JSON.stringify(pathToFileURL(join(REPO, 'src', 'bench', 'datasets.mjs')).href)});
console.log(JSON.stringify({ dir: ds.proofDir(), n: ds.listProofs().length }));`;
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), { dir: other, n: 1 });
  } finally { rmSync(h2, { recursive: true, force: true }); }
});
