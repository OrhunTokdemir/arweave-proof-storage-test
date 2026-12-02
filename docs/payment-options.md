# Payment options for storing proofs on Arweave

How to run each option is in the [user guide](USER_GUIDE.md#6-command-line-reference).

Measured 2026-11-30 with one 122,410 B ballot proof (115,605 B after zstd-19) and Turbo SDK 2.2.0.

## Comparison

| Option | Script | Pays with | Permanent? | Cost per proof | Limits | Use it for |
|---|---|---|---|---|---|---|
| Turbo free tier (mainnet) | `upload.mjs` | nothing | **yes** | 0 | ≤ 105 KiB/item, 10 MiB lifetime per wallet **and** IP (≈ 90 proofs) | small batches, demos |
| Turbo credits bought with AR (mainnet) | `bench topup-ar`, `bench run --pay-ar`, `upload.mjs --pay-ar` (or `turbo-ar.mjs` + `upload.mjs --allow-paid`) | AR → Turbo credits | **yes** | 1,441,692,357 winc ≈ 0.0022 AR (0.01 AR buys 6.5e9 winc ≈ 5 proofs) | none in practice | production volume; bundling, fast receipts |
| Native Arweave L1 (mainnet) | `ar-l1.mjs` | AR per transaction | **yes** | 3,266,711,294 winston ≈ 0.0033 AR | none; one tx per proof, no chunking needed | no third party; proof of direct L1 inclusion |
| Turbo dev with Solana devnet SOL | `sol-devnet.mjs` | devnet SOL (worthless) | **no** (test service) | n/a | 5 MiB/item and 100 MiB lifetime free | testing the paid flow without real money |
| ArLocal | `arlocal-test.mjs` | minted fake AR | no (local) | 0 | your disk | offline/CI integration tests |

Notes:
- **Turbo is cheaper than L1 for one proof.** L1 charges a per-transaction base fee and rounds data up to 256 KiB chunks, so a 115 KB proof pays for 256 KiB. On L1, packing several proofs into one transaction (`lib/batch.mjs`) would cut the cost per proof.
- **Paying from the tool:** `--pay-ar --max-ar <cap>` tops up the predicted shortfall + 10% before a mainnet run and refills once if Turbo still reports "insufficient balance"; everything stays under the cap and is recorded in `results.json` (`arTopups`, `meta.arPay`, per-row `arPaid`). Credits appear only after the AR transfer confirms.
- **Mainnet reads stay free:** gateway download fees (x402) are USDC-only, so AR can't pay them; the tool switches gateway and records the ask.
- Turbo converts AR to credits at about 0.65 winc per winston (0.01 AR → 6.5e9 winc), which includes Turbo's fee.
- Current balances (2026-11-30): the project wallet had 0 AR and 0 Turbo credits, so nothing paid has been run.

## Solana devnet (Phantom)

1. Phantom → Settings → Manage Accounts → your devnet account → **Show Private Key**. Paste the base58
   string into `.env` as `SOLANA_PRIVATE_KEY` (layout in `.env.example`). Use an account that only
   holds devnet SOL; the same key controls the mainnet address.
2. `node src/cli/sol-devnet.mjs whoami`: address, devnet SOL, Turbo dev credits, dev free-tier limits.
3. `node src/cli/sol-devnet.mjs topup 0.1` (quote) → `node src/cli/sol-devnet.mjs topup 0.1 --yes` (send).
4. `node src/cli/sol-devnet.mjs upload "<plonky3>/proofs/ballots"`: all 222 ballots as one batch
   (27,463,205 B raw → 25,713,093 B zstd). Because that is above the 5 MiB free item, credits are spent.
5. `node src/cli/sol-devnet.mjs fetch <txId> "<plonky3>/proofs/ballots"`: restore and byte-compare all 222.

The dev service (`upload.services.ar-io.dev`, gateway `ar-io.dev`) is the Turbo SDK's
`developmentTurboConfiguration`. Data there is **not permanent**. The script refuses mainnet URLs.

Status: script written; not run yet, because `SOLANA_PRIVATE_KEY` is not set.

## ArLocal: findings and suggestions

**What it is.** A local fake Arweave node (HTTP API on :1984, GraphQL, `/mint`, `/mine`).
Nothing leaves your machine, and you need no wallet funds.

**Findings**
- The last release is `arlocal@1.1.66` (2024-03-21), so it has had **no release for about 2.5 years**.
- `npm install arlocal` fails here. One dependency (`avsc` via an old `arbundles`) is fetched from a
  **git URL**, and this machine's npm config refuses git dependencies. That is a sensible
  supply-chain guard, so it was left in place.
- It also depends on native `sqlite3` and an old Koa/Apollo stack.
- Docker (`textury/arlocal` image) is installed but needs sudo here.

**What it can test**
- L1 transaction upload, data retrieval by id, tags, and GraphQL tag queries.
- The chunk → index → reassemble → byte-compare path, and tamper detection (`arlocal-test.mjs`
  does all of these).

**What it cannot test**
- Turbo: bundling (ANS-104), the free tier, credits, receipts, `FINALIZED` status.
- Real gateway caching, propagation delay, or pricing.

**Suggestions**
1. Use ArLocal only for **CI/offline tests** of the format and restore logic, never as storage.
2. Run it in Docker (`sudo docker run --rm -p 1984:1984 textury/arlocal`) instead of npm, to avoid
   the git dependency. Then `node src/cli/arlocal-test.mjs`. Add `"test": "node src/cli/arlocal-test.mjs"` when CI
   has Docker.
3. For testing Turbo-specific behaviour, use the **Turbo dev service** (`sol-devnet.mjs`) instead.
   It is real bundling infrastructure and only the data is temporary.
4. If you need a maintained local stack, the **ar.io gateway node** (Docker) is the active
   successor for gateway behaviour, but it is heavier.
5. Keep the scripts' guards: `arlocal-test.mjs` refuses non-local URLs and uses a throwaway
   in-memory key, so it can never touch mainnet or your real wallet.

Status: `arlocal-test.mjs` written; not run yet, because no ArLocal node is running.
