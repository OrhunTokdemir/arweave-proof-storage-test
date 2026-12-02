// Wallet loaders. Keys come from the environment or <data>/.env (see .env.example; the web UI's Wallets panel
// writes the same file through src/lib/envfile.mjs) and are never logged.
import { existsSync, readFileSync } from 'node:fs';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { root } from './paths.mjs';

const FIELDS = ['kty', 'n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'];
let envLoaded = false;
const fromEnvironment = new Set(); // names set before .env was loaded: they win over .env
export function loadEnv() {
  if (envLoaded) return;
  for (const [k, v] of Object.entries(process.env)) if (v?.trim()) fromEnvironment.add(k);
  if (existsSync(root('.env'))) process.loadEnvFile(root('.env'));
  envLoaded = true;
}

/** Where a set variable comes from: 'environment' (set before .env loaded, so it overrides .env) or '.env'. */
export function keySource(name) {
  loadEnv();
  return fromEnvironment.has(name) ? 'environment' : '.env';
}

/** After .env was rewritten (envfile.mjs): make this process see the new values, unless the environment overrides. */
export function applySaved(patch) {
  loadEnv();
  for (const [k, v] of Object.entries(patch)) {
    if (fromEnvironment.has(k)) continue;
    const s = String(v ?? '').trim();
    if (s) process.env[k] = s; else delete process.env[k];
  }
}

const HINT = "set it in the UI's Wallets panel or in .env";

/** Arweave RSA JWK from the environment / .env (KTY N E D P Q DP DQ QI), or WALLET=<path to jwk.json>. */
export function loadWallet() {
  if (process.env.WALLET) return JSON.parse(readFileSync(process.env.WALLET, 'utf8'));
  loadEnv();
  const missing = FIELDS.filter((f) => !process.env[f.toUpperCase()]);
  if (missing.length === FIELDS.length) throw new Error(`no Arweave key: import your key file in the UI's Wallets panel, or set KTY, N, E, D, P, Q, DP, DQ, QI in .env`);
  if (missing.length) throw new Error(`.env is missing: ${missing.map((f) => f.toUpperCase()).join(', ')} (import the key file again in the UI's Wallets panel)`);
  const jwk = Object.fromEntries(FIELDS.map((f) => [f, process.env[f.toUpperCase()].trim()]));
  if (jwk.kty !== 'RSA') throw new Error('.env KTY must be RSA (Arweave keys are RSA JWKs)');
  return jwk;
}

/** Solana secret key (base58, as exported by Phantom) from .env SOLANA_PRIVATE_KEY. */
export function loadSolanaKey() {
  loadEnv();
  const raw = process.env.SOLANA_PRIVATE_KEY?.trim();
  if (!raw) throw new Error(`.env is missing: SOLANA_PRIVATE_KEY (${HINT})`);
  let bytes;
  try { bytes = bs58.decode(raw); } catch { throw new Error('SOLANA_PRIVATE_KEY is not valid base58'); }
  if (bytes.length !== 64) throw new Error(`SOLANA_PRIVATE_KEY must decode to 64 bytes (got ${bytes.length})`);
  return raw;
}

export function solanaAddress(secretBase58) {
  return Keypair.fromSecretKey(bs58.decode(secretBase58)).publicKey.toBase58();
}

export function solanaRpcUrl() {
  loadEnv();
  return process.env.SOLANA_RPC_URL?.trim() || 'https://api.devnet.solana.com';
}

/** EVM private key (0x + 64 hex) from .env EVM_PRIVATE_KEY, used only to pay x402 download fees on Base Sepolia. */
export function loadEvmKey() {
  loadEnv();
  const raw = process.env.EVM_PRIVATE_KEY?.trim();
  if (!raw) throw new Error(`.env is missing: EVM_PRIVATE_KEY (${HINT})`);
  const k = raw.startsWith('0x') ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error('EVM_PRIVATE_KEY must be 32 bytes of hex (0x + 64 hex characters)');
  return k;
}

export function baseSepoliaRpcUrl() {
  loadEnv();
  return process.env.BASE_SEPOLIA_RPC_URL?.trim() || 'https://sepolia.base.org';
}
