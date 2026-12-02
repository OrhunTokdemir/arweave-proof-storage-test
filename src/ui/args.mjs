// Validates the Run tab's parameters and turns them into bench CLI arguments (no shell is involved).
// Kept apart from server.mjs so `npm test` can check it without starting the server.
import { METHODS } from '../bench/methods.mjs';
import { cleanNotes } from '../lib/common.mjs';
import { SOURCES } from '../bench/datasets.mjs';

export const RUN_CAP_EXP = 10;
export const NOTES_MAX = 500;
export const AR_CAP_MAX = 1; // the UI never lets one run spend more than 1 AR

export function runArgs(p) {
  const known = new Set([...Object.keys(METHODS), 'mainnet-read']);
  const methods = (Array.isArray(p.methods) ? p.methods : []).filter((m) => known.has(m));
  if (!methods.length) throw new Error('pick at least one method');
  for (const m of methods) if (METHODS[m] && !METHODS[m].runnable) throw new Error(`${m} is predict-only`);
  const minExp = Number(p.minExp), maxExp = Number(p.maxExp), conc = Number(p.concurrency ?? 8);
  if (!(Number.isInteger(minExp) && Number.isInteger(maxExp) && minExp >= 3 && maxExp <= 16 && minExp <= maxExp)) throw new Error('sizes must be 2^3 … 2^16, min ≤ max');
  if (!(Number.isInteger(conc) && conc >= 1 && conc <= 16)) throw new Error('parallel uploads must be 1 … 16');
  if (!SOURCES.includes(p.proofs)) throw new Error('choose the proofs: your proof files or generated random proofs');
  const args = ['run', '--methods', methods.join(','), '--min-exp', String(minExp), '--max-exp', String(maxExp), '--concurrency', String(conc), '--proofs', p.proofs];
  if (maxExp > RUN_CAP_EXP) { if (!p.yesLarge) throw new Error(`sizes above 2^${RUN_CAP_EXP} need the "large run" tick`); args.push('--yes-large'); }
  if (methods.some((m) => METHODS[m]?.optIn)) { if (!p.permanent) throw new Error('mainnet uploads are permanent and public: tick "permanent"'); args.push('--mainnet', '--yes-permanent'); }
  if (p.pay402) {
    const cap = Number(p.maxUsdc);
    if (!(cap > 0 && cap <= 5)) throw new Error('max USDC must be > 0 and ≤ 5');
    args.push('--pay-402', '--max-usdc', String(cap));
  }
  if (p.payAr) {
    // Real AR from the Arweave wallet buys mainnet credits: only with mainnet uploads (which need the permanent tick above).
    if (!methods.some((m) => METHODS[m]?.env === 'main')) throw new Error('paying with AR only applies to mainnet uploads (mainnet-free)');
    const cap = Number(p.maxAr);
    if (!(cap > 0 && cap <= AR_CAP_MAX)) throw new Error(`max AR must be > 0 and ≤ ${AR_CAP_MAX}`);
    args.push('--pay-ar', '--max-ar', String(cap));
  }
  if (p.notes != null && p.notes !== '') {
    if (typeof p.notes !== 'string' || p.notes.length > NOTES_MAX) throw new Error(`run notes: text of at most ${NOTES_MAX} characters`);
    const notes = cleanNotes(p.notes);
    // One argv element (--notes=…), so a note can never be read as a separate flag such as --yes.
    if (notes) args.push(`--notes=${notes}`);
  }
  return args;
}
