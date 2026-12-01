// Project root (the folder with package.json), so scripts work from any working directory.
// Default data folders (uncompressed-ballots/, out/, bench-results/, ...) and .env live there.
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const root = (...p) => join(ROOT, ...p);
