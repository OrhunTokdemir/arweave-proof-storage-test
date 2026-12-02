// Saving keys from the UI into <data>/.env (src/lib/envfile.mjs). Uses a throwaway data folder and a throwaway RSA key
// generated here; no real key, no network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { generateKeyPairSync, createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import bs58 from 'bs58';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'arweave-test-envfile-'));
for (const k of Object.keys(process.env)) if (/^(ARWEAVE_|SOLANA_|EVM_|BASE_SEPOLIA_|KTY$|N$|E$|D$|P$|Q$|DP$|DQ$|QI$|WALLET$)/.test(k)) delete process.env[k];
process.env.ARWEAVE_TEST_HOME = home;
const ENV = join(home, '.env');
const jwk = generateKeyPairSync('rsa', { modulusLength: 4096, publicExponent: 65537 }).privateKey.export({ format: 'jwk' });
const address = createHash('sha256').update(Buffer.from(jwk.n, 'base64url')).digest('base64url');
let ef;

before(async () => {
  writeFileSync(ENV, '# my notes\nKTY=\nN=\n# keep me\nOTHER=untouched value\nexport SOLANA_PRIVATE_KEY=\n');
  ef = await import(pathToFileURL(join(REPO, 'src', 'lib', 'envfile.mjs')).href);
});
after(() => rmSync(home, { recursive: true, force: true }));

test('a file that is not an Arweave key is refused, and .env is left alone', () => {
  const before = readFileSync(ENV, 'utf8');
  assert.throws(() => ef.importArweaveJwk({ ...jwk, kty: 'EC' }), /kty/);
  assert.throws(() => ef.importArweaveJwk({ ...jwk, d: undefined }), /missing or invalid d/);
  assert.throws(() => ef.importArweaveJwk({ ...jwk, qi: 'not base64url!' }), /qi/);
  assert.throws(() => ef.importArweaveJwk([1, 2]), /JSON object/);
  assert.throws(() => ef.importArweaveJwk(null), /JSON object/);
  assert.equal(readFileSync(ENV, 'utf8'), before);
});

test('import writes the 9 fields, keeps comments and other lines, and loadWallet() reads the same key back', () => {
  const r = ef.importArweaveJwk({ ...jwk, extra: 'ignored' });
  assert.equal(r.address, address);
  const text = readFileSync(ENV, 'utf8');
  assert.match(text, /^# my notes$/m);
  assert.match(text, /^# keep me$/m);
  assert.match(text, /^OTHER=untouched value$/m);
  assert.match(text, /^export SOLANA_PRIVATE_KEY=$/m);
  assert.ok(text.indexOf('KTY=RSA') < text.indexOf('# keep me'), 'existing line edited in place');
  assert.match(text, /# saved by the web UI\nE=/);
  assert.doesNotMatch(text, /extra/);
  // A fresh process loads .env the normal way (process.loadEnvFile) and gets the same key.
  const env = { ...process.env, ARWEAVE_TEST_HOME: home };
  delete env.LD_PRELOAD;
  const code = `const { loadWallet } = await import(${JSON.stringify(pathToFileURL(join(REPO, 'src', 'lib', 'wallet.mjs')).href)}); console.log(JSON.stringify(loadWallet()));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const back = JSON.parse(out.stdout);
  for (const f of ef.JWK_FIELDS) assert.equal(back[f], jwk[f], f);
});

test('this process sees saved values at once (no restart), and status never contains a key', () => {
  assert.equal(process.env.D, jwk.d);
  const sol = bs58.encode(randomBytes(64));
  const evm = `0x${randomBytes(32).toString('hex')}`;
  ef.saveKeys({ solanaPrivateKey: sol, evmPrivateKey: evm, solanaRpcUrl: 'https://rpc.example/?api-key=secret123', watchAddress: address });
  const st = ef.keyStatus();
  const json = JSON.stringify(st);
  for (const v of [jwk.d, jwk.p, jwk.q, jwk.n, sol, evm, 'secret123']) assert.ok(!json.includes(v), 'status leaks a value');
  assert.doesNotMatch(json, /"d"/);
  assert.equal(st.arweave.set, true);
  assert.equal(st.arweave.source, '.env');
  assert.equal(st.arweave.address, address);
  assert.equal(st.solanaPrivateKey.set, true);
  assert.equal(st.evmPrivateKey.source, '.env');
  assert.equal(st.solanaRpcUrl.value, 'https://rpc.example/');
  assert.equal(st.watchAddress.value, address);
  assert.equal(process.env.SOLANA_PRIVATE_KEY, sol);
  assert.match(readFileSync(ENV, 'utf8'), new RegExp(`^export SOLANA_PRIVATE_KEY=${sol}$`, 'm'));
});

test('bad values are refused with the field name only', () => {
  const secret = 'zzzz-not-a-key-zzzz';
  for (const [patch, re] of [
    [{ solanaPrivateKey: secret }, /Solana private key/],
    [{ evmPrivateKey: secret }, /EVM private key/],
    [{ solanaRpcUrl: 'ftp://x' }, /Solana RPC URL/],
    [{ watchAddress: 'short' }, /Arweave address/],
    [{ nope: 'x' }, /unknown field/],
    [{ baseSepoliaRpcUrl: 'https://a\nb' }, /./],
  ]) {
    assert.throws(() => ef.saveKeys(patch), (e) => re.test(e.message) && !e.message.includes(secret));
  }
});

test('clear and remove blank the lines', () => {
  ef.saveKeys({ evmPrivateKey: '' });
  assert.match(readFileSync(ENV, 'utf8'), /^EVM_PRIVATE_KEY=$/m);
  assert.equal(process.env.EVM_PRIVATE_KEY, undefined);
  assert.equal(ef.keyStatus().evmPrivateKey.set, false);
  ef.removeArweave();
  const text = readFileSync(ENV, 'utf8');
  for (const n of ['KTY', 'N', 'E', 'D', 'P', 'Q', 'DP', 'DQ', 'QI']) assert.match(text, new RegExp(`^${n}=$`, 'm'));
  assert.equal(ef.keyStatus().arweave.set, false);
});

test('a variable set in the environment overrides .env, and a UI save does not change it in memory', () => {
  const env = { ...process.env, ARWEAVE_TEST_HOME: home, SOLANA_RPC_URL: 'https://from-env.example/' };
  delete env.LD_PRELOAD;
  const code = `const ef = await import(${JSON.stringify(pathToFileURL(join(REPO, 'src', 'lib', 'envfile.mjs')).href)});
ef.saveKeys({ solanaRpcUrl: 'https://from-ui.example/' });
const s = ef.keyStatus().solanaRpcUrl;
console.log(JSON.stringify({ source: s.source, value: s.value, mem: process.env.SOLANA_RPC_URL }));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { source: 'environment', value: 'https://from-env.example/', mem: 'https://from-env.example/' });
  assert.match(readFileSync(ENV, 'utf8'), /^SOLANA_RPC_URL=https:\/\/from-ui\.example\/$/m);
});

test('.env is readable by the owner only (POSIX) and no temp files are left', { skip: process.platform === 'win32' && 'chmod only toggles read-only on Windows' }, () => {
  assert.equal(statSync(ENV).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(home).filter((f) => f.includes('.tmp-')), []);
});

test('a missing .env starts from .env.example, comments included', async () => {
  rmSync(ENV);
  ef.saveKeys({ watchAddress: address });
  const text = readFileSync(ENV, 'utf8');
  assert.match(text, /^# ---- Arweave wallet/m);
  assert.match(text, new RegExp(`^ARWEAVE_WATCH_ADDRESS=${address}$`, 'm'));
  assert.doesNotMatch(text, /# saved by the web UI/);
});
