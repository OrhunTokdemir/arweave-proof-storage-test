// Live prices and limits for prediction. Read-only network calls; keys only sign nothing here.
import Arweave from 'arweave';
import { createData, ArweaveSigner, HexSolanaSigner } from '@dha-team/arbundles';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { retry } from './metrics.mjs';

// Every lookup retries 429/5xx with backoff: the dev service rate-limits per IP, e.g. while a run uploads.
const R = (fn) => retry(fn, {}, { tries: 7 });

export const MAIN = { upload: 'https://upload.ardrive.io', payment: 'https://payment.ardrive.io' };
export const DEV = { upload: 'https://upload.services.ar-io.dev', payment: 'https://payment.services.ar-io.dev' };

const getJson = (url) => R(async () => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
});
const getText = (url) => R(async () => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
});

/** Linear Turbo price model: winc(bytes) = perByte * bytes + perItem. Derived from two quotes. */
async function turboModel(env, turbo) {
  const [c1, c2] = await R(() => turbo.getUploadCosts({ bytes: [1, 2 ** 20] }));
  const perByte = (Number(c2.winc) - Number(c1.winc)) / (2 ** 20 - 1);
  const perItem = Number(c1.winc) - perByte;
  const info = await getJson(`${env.upload}/info`);
  const rates = await getJson(`${env.payment}/v1/rates`);
  return {
    perByte, perItem,
    freeMaxItem: info.freeTier?.maxItemBytes ?? info.freeUploadLimitBytes ?? 0,
    freeLifetime: info.freeTier?.lifetimeBytes ?? null,
    usdPerWinc: rates.fiat.usd / Number(rates.winc), // rates are per GiB
  };
}

/** Header bytes added per signed data item, measured by signing a 1-byte item with each key type. */
export async function itemOverhead(tags) {
  const jwk = await Arweave.init({}).wallets.generate();
  const signers = { arweave: new ArweaveSigner(jwk), solana: new HexSolanaSigner(bs58.encode(Keypair.generate().secretKey)) };
  const out = {};
  for (const [k, s] of Object.entries(signers)) {
    const d = createData(Buffer.alloc(1), s, { tags });
    await d.sign(s);
    out[k] = d.getRaw().length - 1;
  }
  return out;
}

/**
 * Snapshot of everything prediction needs. `clients` may hold authenticated Turbo clients
 * { dev (solana), main (arweave) } to read balances / free-tier remaining; both are optional.
 */
export async function pricingSnapshot({ devTurbo, mainTurbo, mainUnauth, devUnauth }) {
  const dev = await turboModel(DEV, devTurbo ?? devUnauth);
  const main = await turboModel(MAIN, mainTurbo ?? mainUnauth);
  const lamportsPerSol = 1e9;
  dev.wincPerSol = Number((await R(() => (devTurbo ?? devUnauth).getWincForToken({ tokenAmount: lamportsPerSol }))).winc);
  main.wincPerAr = Number((await R(() => (mainTurbo ?? mainUnauth).getWincForToken({ tokenAmount: 1e12 }))).winc);
  for (const [m, t] of [[dev, devTurbo], [main, mainTurbo]]) {
    if (!t) continue;
    m.balanceWinc = Number((await R(() => t.getBalance())).winc);
    try { const fs = await R(() => t.getFreeStatus()); m.freeRemaining = fs?.bytesRemaining ?? null; } catch { m.freeRemaining = null; }
  }
  // Native L1: price of one tx of a typical proof (L1 prices per 256 KiB chunk + base fee).
  const l1 = {};
  for (const bytes of [1, 262_144, 524_288]) l1[bytes] = Number(await getText(`https://arweave.net/price/${bytes}`));
  return { at: new Date().toISOString(), dev, main, l1 };
}

/** L1 winston for a tx of `bytes` bytes, from the 0/1/2-chunk quotes (linear per 256 KiB chunk). */
export function l1Price(l1, bytes) {
  const chunks = Math.max(1, Math.ceil(bytes / 262_144));
  const perChunk = l1[524_288] - l1[262_144];
  return l1[262_144] + (chunks - 1) * perChunk;
}
