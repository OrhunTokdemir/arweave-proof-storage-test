// The default proofs folder, <data>/uncompressed-ballots/, and its README. No dependencies, so the release entry
// point (src/cli/main.mjs) can create it on every start without loading the wallet libraries.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROOF_DIR_NAME = 'uncompressed-ballots';

export const PROOF_README = [
  'Proofs folder',
  '',
  'Put your proof files here: one file per proof, named <nullifier>.bin (the name from the voter\'s receipt).',
  'The web UI can import them for you: Run tab > Proofs > "Import proof files..." or "Import a folder...".',
  '',
  'No proofs? In the Run tab choose "Generated random proofs": they have the size of real proofs and are',
  'as hard to compress, so sizes, chunk counts and costs come out the same.',
  '',
].join('\n');

/** Create `dir` with its README.txt (idempotent). Returns dir. */
export function ensureProofFolder(dir, eol = process.platform === 'win32' ? '\r\n' : '\n') {
  mkdirSync(dir, { recursive: true });
  const readme = join(dir, 'README.txt');
  if (!existsSync(readme)) writeFileSync(readme, PROOF_README.replace(/\n/g, eol));
  return dir;
}
