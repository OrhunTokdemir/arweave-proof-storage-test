// Print the public Arweave address of the wallet in .env (safe to share). Never prints the key.
import Arweave from 'arweave';
import { loadWallet } from '../lib/wallet.mjs';

const jwk = loadWallet();
const address = await Arweave.init({}).wallets.jwkToAddress(jwk);
console.log(`wallet address: ${address}`);
