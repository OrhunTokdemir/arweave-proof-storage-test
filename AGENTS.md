# AGENTS.md

Context for AI coding agents. Read `README.md` for the full picture.

## What this is

A small Node.js (ESM, Node ≥ 24) tool that stores zk-STARK ballot proofs (from the Plonky3
voter-stark project, `VSTK` files of ~100–130 KB) **permanently on Arweave**. It uses ArDrive
Turbo's free tier: zstd-19 compression, chunks of at most 100,000 B, and one JSON index tx per
proof, which is the proof's handle. There are no tests and no build step; the scripts are run
directly with `node`.

## Map

- `lib/common.mjs`:
  - `MAX_CHUNK_BYTES = 100_000`;
  - `UPLOAD_URL` (mainnet `https://upload.ardrive.io`), `GATEWAY_URL` (env override,
    default `https://arweave.net`);
  - `FORMAT = 'voter-stark-chunks/v1'`, `APP_NAME`;
  - `compress` / `decompress` (Node `zlib` zstd, level 19, checksum on), `sha256`;
  - `split` (fewest equal chunks), `reassemble` (checks chunk, compressed and original hashes;
    throws on any mismatch).
- `lib/wallet.mjs`: `loadWallet()` returns the JWK from `.env` (vars `KTY N E D P Q DP DQ QI`)
  or from `WALLET=<path>`. Errors name missing variables only, never values.
- `prepare.mjs`: offline; `uncompressed-ballots/*.bin` → `out/<proofId>/{chunk-<i>.bin,index.json}`
  with a round-trip self-check. It **skips proofs that have `out/<proofId>/upload.json`**, so tx
  records are never wiped.
- `whoami.mjs`: prints only the wallet's public address.
- `upload.mjs`: uploads chunks, then the index; tags in README. It refuses a non-mainnet URL,
  checks `/info` free limits, and stops when an item's `winc !== '0'` unless `--allow-paid`.
  Resumable through `out/<proofId>/upload.json` and the `txId`s in `index.json`.
- `status.mjs`: `GET {UPLOAD_URL}/tx/<id>/status` for every recorded tx (`CONFIRMED` →
  `FINALIZED`).
- `fetch.mjs <indexTx> [outDir=post-processing]`: download, verify, restore; saves
  `index.json`, `chunk-<i>.bin`, `compressed.zst` and `<proofId>.bin`.
- `lib/batch.mjs`: `packBatch` / `unpackBatch` (`voter-stark-batch/v1`, per-file SHA-256).
- `sol-devnet.mjs`: Turbo dev service (`developmentTurboConfiguration`), token `solana`, key
  `SOLANA_PRIVATE_KEY` (base58, Phantom export). It refuses mainnet RPC/upload URLs. Output goes
  to `out-dev/` and `post-processing-dev/`.
- `ar-l1.mjs`: native L1 txs on arweave.net paid in AR (`quote`, `upload --yes`). Output goes to
  `out-l1/`.
- `turbo-ar.mjs`: AR → Turbo credits (`quote`, `topup --yes`).
- `arlocal-test.mjs`: integration test against a local ArLocal (`ARLOCAL_URL`, local hosts only,
  throwaway in-memory key). npm install of `arlocal` is blocked (git dependency); run it with Docker.
- `bench.mjs` + `lib/bench/`:
  - `datasets.mjs`: real ≤ 2^7, seeded synthetic from 2^8 (named by 64-hex pseudo-nullifiers);
  - `pricing.mjs`: linear Turbo model from two quotes, signed-item overhead, L1 `/price`;
  - `methods.mjs`:
    - `predict`, `write`, `read`, `availability`, `confirmed`, `mainnetRead`;
    - `findByReceipt`, `lookup`, `mainnetLookup`: the voter use case (a GraphQL query by
      owner + `Election-Id` + `Proof-Id` = nullifier, then download);
    - `PaymentRequired`: the ar-io.dev HTTP 402 egress fee is recorded, never paid;
  - `metrics.mjs`, `report.mjs`.

  Every proof must stay a separate set of items (the voter fetches only their own). Default
  methods: `dev-chunked,mainnet-read`. `dev-batch` (format `voter-stark-batch/v2`, all proofs in
  one item) runs only by name, for comparison. Each bench row uses its own `Election-Id`.
- `docs/payment-options.md`: prices, the comparison, and the ArLocal report.

## Rules

- **NEVER, under any circumstances, look inside `.env`.** Do not open, read, cat, head, grep,
  source, diff, copy, print or summarize it, or any `.env.*`, wallet or key file. That includes
  indirect access (`printenv` after loading it, logging `process.env`) and debugging a missing
  variable. Learn its layout only from `.env.example`. Only `lib/wallet.mjs` loads it at runtime,
  and scripts may print public addresses only, never values. If a key seems wrong, ask the user
  to check it.
- **Uploads are public, permanent and cannot be undone.** Ask the user before every run of
  `upload.mjs`. Never pass `--allow-paid` unless the user explicitly asks.
- **Never pass `--yes` to `ar-l1.mjs upload` or `turbo-ar.mjs topup`**, and never run
  `sol-devnet.mjs topup --yes`, without the user's explicit go-ahead in this conversation.
- Never run `bench.mjs topup --yes` or `bench.mjs run … --yes` without the user's go-ahead; never add
  `--mainnet --yes-permanent` or `--yes-large` unless the user asks. `predict` and dry runs are free.
- Do not enable npm git dependencies to install `arlocal`; the block is intentional.
- **Mainnet only** for `upload.mjs` (the dev service is only for `sol-devnet.mjs`). Do not point `UPLOAD_URL` at the ar.io testnet/sandbox: that data is not
  permanent.
- **Free tier:** at most 107,520 B per item (signed data item, including headers and tags);
  10 MiB lifetime per wallet and per IP. Keep `MAX_CHUNK_BYTES` ≤ 100,000 to leave header room.
  Do not try to get around the lifetime limit with extra wallets.
- **Keep the index format stable.** Changing `voter-stark-chunks/v1` breaks `fetch.mjs` for
  proofs that are already on chain; add a new format version instead and keep reading v1.
- **Never delete `out/<proofId>/upload.json`**: it holds the tx ids and Turbo receipts.
- Proof data and outputs are git-ignored (`uncompressed-ballots/`, `out/`, `post-processing/`,
  `*.bin`, `*.zst`).
- Don't commit or push unless the user asks. No AI attribution in commits.

## Checking changes

```bash
node --check lib/*.mjs *.mjs
node prepare.mjs                       # offline round-trip (use a fresh outDir to re-prepare an uploaded proof:
                                       #   node prepare.mjs uncompressed-ballots /tmp/out-test)
node fetch.mjs <index-tx-id>   # known-good on-chain proof
cmp post-processing/<id>/<id>.bin uncompressed-ballots/<id>.bin
```
