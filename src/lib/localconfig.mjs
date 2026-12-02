// Machine-local settings that must not be committed: identifiers of your own mainnet proof (the wallet address
// that published it, its index tx id and its nullifier). They live in the git-ignored local.config.json at the
// repo root (layout: local.config.example.json); env vars override them. Missing values = mainnet steps skipped.
import { readFileSync, existsSync } from 'node:fs';
import { root } from './paths.mjs';

let cached = null;
export function localConfig() {
  if (cached) return cached;
  let file = {};
  const f = root('local.config.json');
  if (existsSync(f)) {
    try { file = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new Error(`local.config.json: ${e.message}`); }
  }
  const pick = (env, key) => String(process.env[env] ?? file[key] ?? '').trim() || null;
  cached = {
    mainnetPublisher: pick('MAINNET_PUBLISHER', 'mainnetPublisher'),
    mainnetIndexTx: pick('MAINNET_INDEX_TX', 'mainnetIndexTx'),
    mainnetNullifier: pick('MAINNET_NULLIFIER', 'mainnetNullifier'),
  };
  return cached;
}

export const MAINNET_PROOF_MISSING = 'no mainnet proof configured: set mainnetPublisher, mainnetIndexTx and mainnetNullifier in local.config.json (see local.config.example.json)';
