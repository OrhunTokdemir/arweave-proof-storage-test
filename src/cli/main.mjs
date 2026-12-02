// One entry point for every command: `arweave-test <command> [args]` (release launchers call this file).
// It picks the data folder, then runs src/cli/<command>.mjs (or the UI server) with the remaining args.
//
// Data folder (where .env, local.config.json, uncompressed-ballots/ (your proofs), out/, bench-results/ live):
//   1. ARWEAVE_TEST_HOME, if set;
//   2. release with a `portable` marker (the .tar.gz / .zip): <extracted folder>/data;
//   3. release with an `installed` marker (the .deb in /opt, read-only): ~/arweave-test;
//   4. otherwise (running from the repo): the repo itself, as `npm run …` does.
import { existsSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureProofFolder, PROOF_DIR_NAME } from '../lib/proofdir.mjs';

const CLI_DIR = dirname(fileURLToPath(import.meta.url)); // <app>/src/cli
const APP = resolve(CLI_DIR, '..', '..'); // <app>
const PKG = resolve(APP, '..'); // release folder that holds app/, node/ and the marker

const COMMANDS = {
  ui: ['../ui/server.mjs', 'local web UI on http://127.0.0.1:8787 (UI_PORT overrides)'],
  bench: ['bench.mjs', 'benchmark: predict | topup | topup-ar | run | report | status'],
  prepare: ['prepare.mjs', 'compress + split proofs: prepare [inDir] [outDir]'],
  upload: ['upload.mjs', 'upload prepared proofs to mainnet (permanent)'],
  status: ['status.mjs', 'Turbo status of uploaded proofs'],
  fetch: ['fetch.mjs', 'download + verify + restore a proof: fetch <indexTxId> [outDir]'],
  whoami: ['whoami.mjs', 'Arweave address of the key in .env'],
  'sol-devnet': ['sol-devnet.mjs', 'test service paid with devnet SOL'],
  'turbo-ar': ['turbo-ar.mjs', 'buy mainnet Turbo credits with AR'],
  'ar-l1': ['ar-l1.mjs', 'native Arweave L1 uploads paid in AR'],
};

/** Data folder per the rules above; null means "leave as is" (repo checkout). */
export function dataHome(env = process.env, pkg = PKG) {
  if (env.ARWEAVE_TEST_HOME) return resolve(env.ARWEAVE_TEST_HOME);
  if (existsSync(join(pkg, 'portable'))) return join(pkg, 'data');
  if (existsSync(join(pkg, 'installed'))) return join(homedir(), 'arweave-test');
  return null;
}

const version = () => { try { return JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')).version; } catch { return '?'; } };

function usage(home) {
  console.log(`arweave-test ${version()}\n\nusage: arweave-test <command> [args]\n`);
  for (const [name, [, what]] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(11)} ${what}`);
  console.log(`  ${'version'.padEnd(11)} print the version`);
  console.log(`\ndata folder: ${home ?? APP}${home ? '' : ' (repo checkout)'}\n  put your .env there (layout: .env.example). ARWEAVE_TEST_HOME overrides it.`);
}

const [cmd, ...rest] = process.argv.slice(2);
const home = dataHome();
if (home) {
  process.env.ARWEAVE_TEST_HOME = home; // read by src/lib/paths.mjs and inherited by the UI's child processes
  mkdirSync(home, { recursive: true });
  for (const f of ['.env.example', 'local.config.example.json']) {
    if (!existsSync(join(home, f)) && existsSync(join(APP, f))) copyFileSync(join(APP, f), join(home, f));
  }
}
// The default proofs folder (with a README), so there is a visible place for proof files from the first start.
try { ensureProofFolder(join(home ?? APP, PROOF_DIR_NAME)); } catch { /* read-only or odd folder: the UI says where */ }

if (cmd === 'version' || cmd === '--version') {
  console.log(version());
} else if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  usage(home);
} else if (!COMMANDS[cmd]) {
  console.error(`unknown command: ${cmd}\n`);
  usage(home);
  process.exitCode = 2;
} else {
  const script = join(CLI_DIR, COMMANDS[cmd][0]);
  process.argv = [process.argv[0], script, ...rest]; // the command sees its own args at argv[2…]
  await import(pathToFileURL(script).href);
}
