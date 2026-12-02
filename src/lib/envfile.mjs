// Saves keys from the web UI into <data>/.env, the same file you would edit by hand (layout: .env.example).
// Only the KEY= lines named in a change are rewritten; comments, order and every other line stay byte-for-byte.
// The file is written through a temp file + rename with mode 0600 (on Windows chmod only toggles read-only, so
// there the file is protected by your user folder). Nothing here returns or logs a key value: keyStatus() says
// only which keys are set and where from.
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, rmSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import { root, appRoot } from './paths.mjs';
import { loadEnv, keySource, applySaved } from './wallet.mjs';

export const JWK_FIELDS = ['kty', 'n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'];
const JWK_NAMES = JWK_FIELDS.map((f) => f.toUpperCase());
// UI name -> .env name, with a check that throws a message naming the field only (never the value).
const KEYS = {
  solanaPrivateKey: ['SOLANA_PRIVATE_KEY', (v) => {
    let b; try { b = bs58.decode(v); } catch { throw new Error('Solana private key: not valid base58'); }
    if (b.length !== 64) throw new Error(`Solana private key: must decode to 64 bytes (got ${b.length})`);
  }],
  solanaRpcUrl: ['SOLANA_RPC_URL', (v) => httpUrl(v, 'Solana RPC URL')],
  evmPrivateKey: ['EVM_PRIVATE_KEY', (v) => {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(v)) throw new Error('EVM private key: must be 32 bytes of hex (0x + 64 hex characters)');
  }],
  baseSepoliaRpcUrl: ['BASE_SEPOLIA_RPC_URL', (v) => httpUrl(v, 'Base Sepolia RPC URL')],
  watchAddress: ['ARWEAVE_WATCH_ADDRESS', (v) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(v)) throw new Error('Arweave address: 43 characters of A–Z a–z 0–9 _ -');
  }],
};
function httpUrl(v, label) {
  let u; try { u = new URL(v); } catch { throw new Error(`${label}: not a URL`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${label}: must start with https:// or http://`);
}

export const envPath = () => root('.env');

/** Quote a value for .env when it needs it; refuse anything that would break the line format. */
function encode(v) {
  if (/[\r\n\0]/.test(v)) throw new Error('values must be a single line');
  if (!/[\s#"'`\\]/.test(v)) return v;
  if (v.includes('"')) throw new Error('values must not contain double quotes');
  return `"${v}"`;
}

/** Set (or blank, with '') the given .env names. Returns nothing; never logs. */
export function updateEnv(patch) {
  const file = envPath();
  let text = existsSync(file) ? readFileSync(file, 'utf8')
    : existsSync(appRoot('.env.example')) ? readFileSync(appRoot('.env.example'), 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length ? text.split(/\r?\n/) : [];
  const todo = new Map(Object.entries(patch).map(([k, v]) => [k, encode(String(v ?? '').trim())]));
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*)=/.exec(lines[i]);
    if (!m || !todo.has(m[2])) continue;
    lines[i] = `${m[1]}${m[2]}=${todo.get(m[2])}`;
    todo.delete(m[2]);
  }
  if (todo.size) {
    while (lines.length && lines.at(-1) === '') lines.pop();
    lines.push('', '# saved by the web UI', ...[...todo].map(([k, v]) => `${k}=${v}`));
  }
  if (lines.at(-1) !== '') lines.push('');
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, lines.join(eol), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  } finally { rmSync(tmp, { force: true }); }
  applySaved(patch);
}

/** Public address of an Arweave RSA JWK: base64url(sha256(n)). Offline. */
export const jwkAddress = (jwk) => createHash('sha256').update(Buffer.from(jwk.n, 'base64url')).digest('base64url');

/** Check an Arweave key file (RSA JWK) and save its 9 fields into .env. Returns { address }. */
export function importArweaveJwk(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an Arweave key file (expected a JSON object)');
  if (obj.kty !== 'RSA') throw new Error('not an Arweave key file: "kty" must be "RSA"');
  const missing = JWK_FIELDS.slice(1).filter((f) => typeof obj[f] !== 'string' || !/^[A-Za-z0-9_-]+$/.test(obj[f]));
  if (missing.length) throw new Error(`not an Arweave key file: missing or invalid ${missing.join(', ')}`);
  if (Buffer.from(obj.n, 'base64url').length < 256) throw new Error('not an Arweave key file: the RSA key is too short');
  updateEnv(Object.fromEntries(JWK_FIELDS.map((f) => [f.toUpperCase(), obj[f]])));
  return { address: jwkAddress(obj) };
}

/** Blank the Arweave key in .env. */
export function removeArweave() {
  updateEnv(Object.fromEntries(JWK_NAMES.map((n) => [n, ''])));
}

/** Save keys / URLs / the watch-only address from the UI (camelCase names; '' clears). */
export function saveKeys(patch) {
  if (!patch || typeof patch !== 'object') throw new Error('expected an object');
  const out = {};
  for (const [k, raw] of Object.entries(patch)) {
    if (!KEYS[k]) throw new Error(`unknown field: ${String(k).slice(0, 40)}`);
    const v = String(raw ?? '').trim();
    if (v) KEYS[k][1](v);
    out[KEYS[k][0]] = v;
  }
  if (Object.keys(out).length) updateEnv(out);
}

const strip = (u) => u.replace(/\?.*$/, '').replace(/(api[-_]?key=)[^&]+/i, '$1…');

/** Which keys are set and where from ('environment' | '.env' | null). Never includes a key value. */
export function keyStatus() {
  loadEnv();
  const env = process.env;
  const item = (name) => ({ set: Boolean(env[name]?.trim()), source: env[name]?.trim() ? keySource(name) : null });
  const allJwk = JWK_NAMES.every((n) => env[n]?.trim());
  const anyJwk = JWK_NAMES.some((n) => env[n]?.trim());
  const arweave = env.WALLET ? { set: true, source: 'environment', note: 'WALLET=<path> is set' }
    : { set: allJwk, source: allJwk ? keySource('D') : null, ...(anyJwk && !allJwk ? { note: `.env is missing: ${JWK_NAMES.filter((n) => !env[n]?.trim()).join(', ')}` } : {}) };
  if (arweave.set && !env.WALLET) {
    try { arweave.address = jwkAddress({ n: env.N.trim() }); } catch { /* bad n */ }
  }
  const url = (name) => ({ ...item(name), ...(env[name]?.trim() ? { value: strip(env[name].trim()) } : {}) });
  const watch = item('ARWEAVE_WATCH_ADDRESS');
  if (watch.set) watch.value = env.ARWEAVE_WATCH_ADDRESS.trim();
  return {
    envFile: envPath(), envExists: existsSync(envPath()),
    arweave, watchAddress: watch,
    solanaPrivateKey: item('SOLANA_PRIVATE_KEY'), solanaRpcUrl: url('SOLANA_RPC_URL'),
    evmPrivateKey: item('EVM_PRIVATE_KEY'), baseSepoliaRpcUrl: url('BASE_SEPOLIA_RPC_URL'),
  };
}
