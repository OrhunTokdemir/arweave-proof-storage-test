// Buy Turbo credits with AR (MAINNET). After a top-up, `node src/cli/upload.mjs --allow-paid` spends them.
// Usage:
//   node src/cli/turbo-ar.mjs quote <AR>         credits for that much AR + current balance (read-only)
//   node src/cli/turbo-ar.mjs topup <AR> --yes   sends real AR to Turbo
import Arweave from 'arweave';
import { TurboFactory } from '@ardrive/turbo-sdk';
import { loadWallet } from '../lib/wallet.mjs';
import { UPLOAD_URL } from '../lib/common.mjs';

const [cmd, amountArg] = process.argv.slice(2);
const yes = process.argv.includes('--yes');
const amount = Number(amountArg);
if (!['quote', 'topup'].includes(cmd) || !(amount > 0)) {
  console.log('usage: node src/cli/turbo-ar.mjs quote <AR> | topup <AR> --yes');
  process.exit(1);
}

const jwk = loadWallet();
const arweave = Arweave.init({ host: 'arweave.net', port: 443, protocol: 'https' });
const address = await arweave.wallets.jwkToAddress(jwk);
const winston = arweave.ar.arToWinston(String(amount));
const turbo = TurboFactory.authenticated({ privateKey: jwk, token: 'arweave', uploadServiceConfig: { url: UPLOAD_URL } });

const balAr = arweave.ar.winstonToAr(await arweave.wallets.getBalance(address));
const credits = (await turbo.getBalance()).winc;
const quote = await turbo.getWincForToken({ tokenAmount: winston });
const perProof = (await turbo.getUploadCosts({ bytes: [116_287] }))[0].winc; // 2 chunks + index
console.log(`wallet ${address}: ${balAr} AR, Turbo credits ${credits} winc`);
console.log(`${amount} AR → ${quote.winc} winc ≈ ${(Number(quote.winc) / Number(perProof)).toFixed(0)} proofs at ${perProof} winc each (beyond the free tier)`);

if (cmd === 'topup') {
  if (!yes) { console.log('dry run; add --yes to send real AR to Turbo'); process.exit(0); }
  const res = await turbo.topUpWithTokens({ tokenAmount: winston });
  console.log(`top-up tx ${res.id} status ${res.status}; credits appear after the AR tx confirms (~minutes)`);
}
