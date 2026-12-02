// The proofs folder ("my proofs", src/bench/datasets.mjs proofDir()): created with a README on first start, filled
// from the UI's Proofs card (import files / a folder / drag and drop) or by copying files in by hand.
// The file name is the proof's id: a bench run tags each proof with it as the nullifier (Proof-Id).
import { existsSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { proofDir, listProofs } from '../bench/datasets.mjs';
import { ensureProofFolder } from './proofdir.mjs';

export { PROOF_README } from './proofdir.mjs';

export const PROOF_MAX_BYTES = 8 * 1024 * 1024;
export const PROOF_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.bin$/;

/** Create the folder and its README (idempotent). Returns the folder. */
export const ensureProofDir = (dir = proofDir()) => ensureProofFolder(dir);

/** What the UI shows: { dir, count, bytes, files: [{ name, size }] }. */
export function proofStatus() {
  const dir = proofDir();
  const files = listProofs(dir);
  return { dir, exists: existsSync(dir), count: files.length, bytes: files.reduce((a, f) => a + f.size, 0), files };
}

function checkName(name) {
  if (typeof name !== 'string' || !PROOF_NAME_RE.test(name)) {
    throw Object.assign(new Error('file name must end in .bin and use only letters, digits, ".", "_" and "-"'), { code: 400 });
  }
}

/** Save one proof file. Returns 'imported' or 'skipped' (the same file is already there); refuses a different one. */
export function saveProof(name, bytes) {
  checkName(name);
  if (!bytes?.length) throw Object.assign(new Error('the file is empty'), { code: 400 });
  if (bytes.length > PROOF_MAX_BYTES) throw Object.assign(new Error(`the file is larger than ${PROOF_MAX_BYTES / 1024 / 1024} MB`), { code: 413 });
  const dir = ensureProofDir();
  const file = join(dir, name);
  if (existsSync(file)) {
    if (readFileSync(file).equals(bytes)) return 'skipped';
    throw Object.assign(new Error('a different file with this name is already in the folder'), { code: 409 });
  }
  const tmp = join(dir, `.${name}.tmp-${randomBytes(6).toString('hex')}`);
  writeFileSync(tmp, bytes);
  renameSync(tmp, file);
  return 'imported';
}

export function removeProof(name) {
  checkName(name);
  const file = join(proofDir(), name);
  if (!existsSync(file)) throw Object.assign(new Error('no such file'), { code: 404 });
  rmSync(file);
}

/** Show the folder in Explorer / Finder / the file manager. The path is fixed, never taken from a request. */
export function openProofDir() {
  const dir = ensureProofDir();
  const [cmd, args] = process.platform === 'win32' ? ['explorer', [dir]] : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => { /* no file manager: the UI shows the path anyway */ });
  child.unref();
  return dir;
}
