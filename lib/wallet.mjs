// Load the Arweave JWK from .env (vars KTY N E D P Q DP DQ QI, see .env.example).
// Fallback: WALLET=<path to a JWK json file>. Never logs key material.
import { existsSync, readFileSync } from 'node:fs';

const FIELDS = ['kty', 'n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'];

export function loadWallet() {
  if (process.env.WALLET) return JSON.parse(readFileSync(process.env.WALLET, 'utf8'));
  if (existsSync('.env')) process.loadEnvFile('.env');
  const missing = FIELDS.filter((f) => !process.env[f.toUpperCase()]);
  if (missing.length) throw new Error(`.env is missing: ${missing.map((f) => f.toUpperCase()).join(', ')}`);
  const jwk = Object.fromEntries(FIELDS.map((f) => [f, process.env[f.toUpperCase()].trim()]));
  if (jwk.kty !== 'RSA') throw new Error('.env KTY must be RSA (Arweave keys are RSA JWKs)');
  return jwk;
}
