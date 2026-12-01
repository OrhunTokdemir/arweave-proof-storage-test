// Opt-in payment of the ar-io.dev test gateway's download fee (HTTP 402, x402 v1, testnet USDC on Base Sepolia).
// Never used unless the caller asks for it with a USDC cap. Keys come from .env and are never logged.
import { createPublicClient, http, erc20Abi } from 'viem';
import { baseSepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { wrapFetchWithPayment, createSigner } from 'x402-fetch';
import { loadEvmKey, baseSepoliaRpcUrl } from '../lib/wallet.mjs';

export const NETWORK = 'base-sepolia';
export const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // Circle USDC on Base Sepolia (6 decimals)
const UNITS = 1e6;

/** Public 0x address of the .env EVM key, or { error }. */
export function evmAddress() {
  try { return { address: privateKeyToAccount(loadEvmKey()).address }; } catch (e) { return { error: e.message }; }
}

/** USDC balance (in USDC) of an address on Base Sepolia. Read-only. */
export async function usdcBalance(address) {
  const client = createPublicClient({ chain: baseSepolia, transport: http(baseSepoliaRpcUrl()) });
  const v = await client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [address] });
  return Number(v) / UNITS;
}

/** The USDC requirement in a 402 body that we are willing to pay, or null. */
function acceptable(body) {
  return (body?.accepts ?? []).find((a) => a.network === NETWORK && a.scheme === 'exact' && String(a.asset).toLowerCase() === USDC.toLowerCase()) ?? null;
}

/**
 * A fetch that pays a 402 only when it asks for Base Sepolia USDC and the total stays within maxUsdc.
 * Otherwise the 402 response is returned unchanged (the bench records it as "payment required").
 */
export async function makePayer({ maxUsdc }) {
  const key = loadEvmKey();
  const signer = await createSigner(NETWORK, key);
  const capUnits = Math.round(maxUsdc * UNITS);
  let spentUnits = 0, payments = 0, refused = 0;
  const fetchFn = async (input, init) => {
    const r = await fetch(input, init);
    if (r.status !== 402) return r;
    let body = null;
    try { body = await r.clone().json(); } catch { /* not an x402 body */ }
    const req = acceptable(body);
    const amount = req ? Number(req.maxAmountRequired) : Infinity;
    if (!req || spentUnits + amount > capUnits) { refused++; return r; }
    // Pay against the final URL: ar-io.dev redirects (302) to a sandbox host that issues the 402.
    const paid = await wrapFetchWithPayment(fetch, signer, BigInt(amount))(r.url, init);
    if (paid.ok) { spentUnits += amount; payments++; }
    return paid;
  };
  return {
    fetch: fetchFn,
    address: privateKeyToAccount(key).address,
    capUsdc: maxUsdc,
    spent: () => spentUnits / UNITS,
    payments: () => payments,
    refused: () => refused,
  };
}
