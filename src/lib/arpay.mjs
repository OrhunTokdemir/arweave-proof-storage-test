// Pay for MAINNET Turbo uploads from the Arweave wallet: buy Turbo credits with AR when the balance is short.
// The SDK's own on-demand funding does not support the `arweave` token, so this does the same thing by hand:
// shortfall × 1.1 → AR, refused above the cap or above the wallet's AR, then wait until Turbo credits it
// (after the Arweave transfer confirms: minutes). Keys are never logged; only tx ids and amounts.
import Arweave from 'arweave';

export const WINSTON_PER_AR = 1e12;
const BUFFER = 1.1;

/** AR balance (as winston) of the wallet behind a JWK, from arweave.net. */
export async function arWalletWinston(jwk, arweave = Arweave.init({ host: 'arweave.net', port: 443, protocol: 'https' })) {
  return arAddressWinston(await arweave.wallets.jwkToAddress(jwk), arweave);
}

/** AR balance of any address, in winston (read-only; used for watch-only addresses). */
export async function arAddressWinston(address, arweave = Arweave.init({ host: 'arweave.net', port: 443, protocol: 'https' })) {
  return Number(await arweave.wallets.getBalance(address));
}

/** Network fee for a plain AR transfer (data size 0), in winston, from arweave.net. */
export async function arTransferFeeWinston() {
  const r = await fetch('https://arweave.net/price/0');
  if (!r.ok) throw new Error(`arweave.net/price/0: HTTP ${r.status}`);
  return Number(await r.text());
}

/**
 * makeArPayer({ turbo, maxAr, walletWinston, feeWinston, pollMs, timeoutMs, log })
 *   turbo:          an authenticated mainnet Turbo client (token 'arweave')
 *   walletWinston:  async () => the wallet's AR in winston (default: none — required)
 *   feeWinston:     async () => transfer fee in winston (default: arweave.net price)
 * ensure(wincNeeded, reason) tops up only what is missing; concurrent calls share one top-up.
 */
export function makeArPayer({ turbo, maxAr, walletWinston, feeWinston = arTransferFeeWinston, pollMs = 5000, timeoutMs = Number(process.env.AR_TOPUP_TIMEOUT_S ?? 1800) * 1000, log = () => {} }) {
  if (!(maxAr > 0)) throw new Error('AR payment needs a cap > 0 (--max-ar)');
  if (!walletWinston) throw new Error('makeArPayer: walletWinston is required');
  let spentWinston = 0;
  const records = [];
  let inFlight = null;

  const balance = async () => Number((await turbo.getBalance()).winc);

  /** AR (winston) and credits a top-up of `winc` credits would take, with the buffer, without sending anything. */
  async function quote(wincNeeded) {
    const have = await balance();
    const missing = Math.max(0, wincNeeded - have);
    if (!missing) return { have, missing: 0, winston: 0, ar: 0 };
    const wincPerAr = Number((await turbo.getWincForToken({ tokenAmount: WINSTON_PER_AR })).winc);
    const winston = Math.ceil(((missing * BUFFER) / wincPerAr) * WINSTON_PER_AR);
    return { have, missing, winston, ar: winston / WINSTON_PER_AR, wincPerAr };
  }

  async function topUp(wincNeeded, reason) {
    const q = await quote(wincNeeded);
    if (!q.missing) return null;
    return send(q.winston, reason, q.have);
  }

  /** Send `winston` to Turbo (after the cap and wallet checks) and wait until it is credited. */
  async function send(winston, reason, before) {
    const ar = winston / WINSTON_PER_AR;
    if ((spentWinston + winston) / WINSTON_PER_AR > maxAr + 1e-12) {
      throw new Error(`AR top-up of ${ar.toFixed(6)} AR (${reason}) would exceed the cap of ${maxAr} AR (already spent ${(spentWinston / WINSTON_PER_AR).toFixed(6)} AR)`);
    }
    const [wallet, fee] = await Promise.all([walletWinston(), feeWinston()]);
    if (wallet < winston + fee * 2) {
      throw new Error(`not enough AR in the wallet: needs ${((winston + fee * 2) / WINSTON_PER_AR).toFixed(6)} AR (top-up + fee), has ${(wallet / WINSTON_PER_AR).toFixed(6)} AR`);
    }
    before ??= await balance();
    const quoted = Number((await turbo.getWincForToken({ tokenAmount: winston })).winc);
    log(`AR top-up: sending ${ar.toFixed(6)} AR for ≈ ${quoted.toLocaleString()} winc (${reason})`);
    const t0 = Date.now();
    const res = await turbo.topUpWithTokens({ tokenAmount: winston });
    spentWinston += winston; // sent, whether or not it is credited in time
    const rec = { txId: res.id ?? null, ar, quotedWinc: quoted, wincBefore: before, wincAfter: null, creditedMs: null, reason, at: new Date().toISOString() };
    records.push(rec);
    while (Date.now() - t0 < timeoutMs) {
      const now = await balance();
      if (now - before >= quoted * 0.95) { rec.wincAfter = now; rec.creditedMs = Date.now() - t0; log(`AR top-up credited after ${Math.round(rec.creditedMs / 1000)} s`); return rec; }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    rec.wincAfter = await balance();
    throw new Error(`AR top-up ${rec.txId ?? ''} sent but not credited within ${Math.round(timeoutMs / 1000)} s; the credits will still arrive — re-run later`);
  }

  return {
    quote,
    async ensure(wincNeeded, reason = 'upload') {
      // One top-up at a time; callers that arrive meanwhile wait for it, then re-check the balance.
      while (inFlight) { try { await inFlight; } catch { /* the caller that started it reports the error */ } }
      inFlight = topUp(wincNeeded, reason);
      try { return await inFlight; } finally { inFlight = null; }
    },
    /** Manual top-up of exactly `ar` AR (still within the cap and the wallet balance). */
    async buy(ar, reason = 'manual top-up') {
      while (inFlight) { try { await inFlight; } catch { /* reported by its caller */ } }
      inFlight = send(Math.round(ar * WINSTON_PER_AR), reason);
      try { return await inFlight; } finally { inFlight = null; }
    },
    spentAr: () => spentWinston / WINSTON_PER_AR,
    topups: () => records,
  };
}
