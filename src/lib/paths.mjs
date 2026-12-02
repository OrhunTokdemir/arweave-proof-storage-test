// Two roots:
//   APP_ROOT / appRoot(): where the code lives (the repo, or the app/ folder of a release). Read-only use.
//   ROOT / root():        where your data lives: .env, local.config.json, uncompressed-ballots/, out/,
//                         bench-results/, ... Defaults to APP_ROOT (so `npm run …` in the repo is unchanged);
//                         ARWEAVE_TEST_HOME overrides it (the release launchers set it, see scripts/launchers/).
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

export const APP_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const appRoot = (...p) => join(APP_ROOT, ...p);
export const ROOT = process.env.ARWEAVE_TEST_HOME ? resolve(process.env.ARWEAVE_TEST_HOME) : APP_ROOT;
export const root = (...p) => join(ROOT, ...p);
