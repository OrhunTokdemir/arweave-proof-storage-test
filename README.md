# arweave-test

Store zk-STARK ballot proofs (Plonky3, ~100–130 KB each) **permanently on Arweave for free**,
using [ArDrive Turbo](https://docs.ar.io/build/upload/) (`@ardrive/turbo-sdk`).

Each proof is compressed with zstd, split into chunks small enough for Turbo's free tier, and
uploaded together with a small JSON **index**. The index's transaction id is the single handle
you keep per proof: from it, anyone can download, verify and restore the original file
byte for byte.

```
proof.bin (122,410 B)
  └─ zstd -19 ──► 115,605 B
        └─ split ──► chunk-0 (57,803 B)  chunk-1 (57,802 B)   ← uploaded, free
                     index.json (682 B): tx ids + SHA-256s      ← uploaded, free, = the handle
```

## Requirements

- **Node.js ≥ 24**: uses the built-in `zlib` zstd and `process.loadEnvFile`. No other compressor
  or dotenv package is needed.
- An **Arweave wallet** (an RSA JWK). It needs no balance for free-tier uploads.

```bash
npm install
cp .env.example .env     # then fill in the JWK fields: KTY N E D P Q DP DQ QI
chmod 600 .env           # the key must not be readable by other users
```

`.env` is git-ignored. Anyone who has the key can upload as your wallet.
**AI agents and tools must never open or read `.env`** (see `AGENTS.md`); its layout is in
`.env.example`.

Solana RPC (for `sol-devnet.mjs`): leave `SOLANA_RPC_URL` empty to use the public
`https://api.devnet.solana.com` (rate-limited). For a more reliable endpoint, use a free devnet URL
from Helius, Alchemy or QuickNode. Those URLs contain an API key, so they go only in `.env`.

## Usage

Put the proofs (`*.bin`) in `uncompressed-ballots/`, then run:

| Step | Command | What it does |
|---|---|---|
| 1 | `node prepare.mjs` | Offline. Compresses each proof (zstd 19), splits it into equal chunks of at most 100,000 B, and writes `out/<proofId>/{chunk-<i>.bin,index.json}`. Checks the round trip before writing. Skips proofs that are already uploaded. |
| 2 | `node whoami.mjs` | Prints the public address of the wallet in `.env`. Use it to check that the key loads. |
| 3 | `node upload.mjs` | Uploads the chunks, then the index, to **Arweave mainnet** via Turbo. It stops if any upload is charged (`--allow-paid` overrides). It can be resumed: tx ids are saved after every item in `out/<proofId>/upload.json`. |
| 4 | `node status.mjs` | Shows Turbo's status for each tx. `FINALIZED` = written to the Arweave chain, permanent. |
| 5 | `node fetch.mjs <indexTxId> [outDir]` | Downloads the index and chunks (default gateway `https://arweave.net`; override with `GATEWAY_URL`). Checks every hash, joins the chunks, decompresses, and saves each stage to `post-processing/<proofId>/`. |
| 6 | `cmp post-processing/<id>/<id>.bin uncompressed-ballots/<id>.bin` | Byte-by-byte integrity check. |

> **Keep your index tx ids.** `out/` is git-ignored, so `upload.json` is not in version control.
> Copy the index tx ids somewhere safe. You can also find them later with a GraphQL query on the
> `Proof-Id` and `Type: proof-index` tags.

## Index format (`voter-stark-chunks/v1`)

```json
{
  "format": "voter-stark-chunks/v1",
  "proofId": "<file name without .bin>",
  "compression": "zstd",
  "originalSize": 122410,  "originalSha256": "…",
  "compressedSize": 115605, "compressedSha256": "…",
  "chunkCount": 2,
  "chunks": [{ "index": 0, "size": 57803, "sha256": "…", "txId": "…" }]
}
```

Tags on every item: `App-Name: voter-stark`, `Format`, `Proof-Id`, `Type` (`proof-chunk` or
`proof-index`). Chunks also carry `Chunk-Index`, `Chunk-Count`, `Chunk-Sha256` and
`Content-Encoding-Custom: zstd`. The index also carries `Original-Sha256`. A custom encoding tag
is used because gateways do not decode zstd.

## Measured results

**Compression** (6 real proofs; nothing beats zstd, and STARK proofs are nearly incompressible):

| raw | gzip -9 | bzip2 -9 | xz -9e | **zstd -19** | zstd --ultra -22 | 7z PPMd |
|---|---|---|---|---|---|---|
| 122,410 | 115,687 | 120,047 | 116,156 | **115,605** | 115,605 | 118,084 |
| 123,303 | 114,801 | 120,230 | 115,252 | **114,730** | 114,730 | 117,161 |

The gain is only about 5%, because proofs are mostly hashes and random field elements.

**Real upload test** (2026-11-30):

- Index tx `<index-tx-id>`; chunks
  `<chunk-tx-id>` and `<chunk-tx-id>`.
- Cost 0 winc for all three. Turbo status `FINALIZED` / `permanent`.
- Restored from arweave.net, turbo-gateway.com and ardrive.net: identical to the original
  (`cmp`: 0 differing bytes; SHA-256 `<sha256>`).

## Limits and costs

- **Free tier (from `https://upload.ardrive.io/info`):**
  - up to 107,520 B (105 KiB) per item;
  - **10 MiB lifetime per wallet and per IP**, so about 90 proofs.

  Chunking only fits each item under the per-item limit; it does not get around the lifetime
  limit, and extra wallets do not either (the IP limit stays). The free tier is Turbo's policy
  and can change.
- **Paid:** about $44 per GiB (`payment.ardrive.io/v1/rates`, 2026-11-30), paid once for
  permanent storage.
- **Public and permanent:** uploaded data can never be deleted. Only mainnet
  (`upload.ardrive.io`) is used. The ar.io testnet is not permanent and is never used.

## Other payment and test options

Details, measured prices and ArLocal findings: [`docs/payment-options.md`](docs/payment-options.md).

| Script | What it does |
|---|---|
| `sol-devnet.mjs whoami \| topup <SOL> [--yes] \| upload [dir] \| status <tx> \| fetch <tx> [dir]` | Turbo **dev** service paid with Solana devnet SOL. Key: `SOLANA_PRIVATE_KEY` in `.env` (from Phantom). Data is not permanent. |
| `ar-l1.mjs quote [dir] \| upload [dir] --yes` | Native Arweave L1 transactions paid in AR (mainnet, permanent, about 0.0033 AR per proof). |
| `turbo-ar.mjs quote <AR> \| topup <AR> --yes` | Buy Turbo credits with AR; then `upload.mjs --allow-paid`. |
| `arlocal-test.mjs` | Offline test against a local ArLocal node (`sudo docker run --rm -p 1984:1984 textury/arlocal`). |

Every command that spends real AR needs `--yes`; without it, it only prints a quote.

## Benchmark (`bench.mjs`)

Benchmarks the voter use case over 2^3 … 2^16 proofs. Every proof is stored as its own items:
≤ 100 KB zstd chunks plus one index item. Each item is tagged with the proof's nullifier
(`Proof-Id`, the value on the voter's receipt) and an `Election-Id`.

After the election, a voter finds their own proof by receipt in two steps:
1. A GraphQL query on the gateway, filtered by the publisher's address, `Election-Id` and
   `Proof-Id = <nullifier>`. The owner filter means nobody else can plant a proof under the
   same tags.
2. A download of the index and chunks, restored byte-for-byte.

Checking the proof itself is out of scope here.

Measured per size:
- **Upload:** bytes written (payload and signed wire bytes), write time, retries, and
  credits/SOL/USD charged vs predicted.
- **Availability:** availability and confirmation times, and how long until GraphQL can find
  the newest proof.
- **Find by receipt:** for 32 sampled voters, find, download and total time (p50/p95) and KB
  per voter.
- **Full restore:** a restore of every proof, plus integrity, tamper rejection and memory.

The same lookup runs read-only against the proof already stored on mainnet, via three gateways.

Real proofs are used up to 2^7 (from the plonky3 `proofs/ballots`, or `BENCH_PROOF_DIR`). From
2^8 on, the proofs are seeded synthetic data with the same sizes and 64-hex pseudo-nullifiers,
generated in memory.

`dev-batch` packs all proofs into one item. It doesn't fit the use case and isn't run by default,
but it can be named in `--methods` for comparison.

**Test gateway limit:** `ar-io.dev` answers HTTP 402 (an x402 USDC download fee) after heavy
downloads from one IP, and for single requests over a few MB. The bench records this as
"payment required" and never pays it.

```bash
node bench.mjs predict --max-exp 16           # free: exact prices for every method and size
node bench.mjs topup 0.3 --yes                # devnet SOL -> Turbo dev credits (measured)
node bench.mjs run --max-exp 10              # dry run: plan + cost (default: dev-chunked,mainnet-read)
node bench.mjs run --max-exp 10 --yes        # upload + measure
node bench.mjs run --methods arlocal --yes    # needs ArLocal on :1984 (Docker)
node bench.mjs status bench-results/<ts>/results.json
```

- **Mainnet uploads** (`mainnet-free`) need `--mainnet --yes-permanent`.
- **Sizes above 2^10** need `--yes-large`. From 2^10, uploads run 4 at a time, to stay under the
  dev service's rate limit.
- **`mainnet-l1`** is predict-only.
- **Without `--yes`**, `run` only prints the plan with its predicted cost and refuses if credits
  are short.
- **Output:** `bench-results/<timestamp>/{results.json,results.csv,report.md,report.html}`
  (git-ignored).

## Files

| Path | Purpose |
|---|---|
| `lib/common.mjs` | Constants (chunk limit, mainnet URL, gateway), zstd, SHA-256, `split`, `reassemble` (verifies every hash) |
| `lib/wallet.mjs` | Loads the Arweave JWK and the Solana key from `.env` (or `WALLET=<jwk.json>`), never logs key material |
| `lib/batch.mjs` | `voter-stark-batch/v1`: many proofs in one zstd blob, each with its SHA-256 checked on unpack |
| `prepare.mjs`, `whoami.mjs`, `upload.mjs`, `status.mjs`, `fetch.mjs` | The steps above |
| `bench.mjs`, `lib/bench/*` | Benchmark CLI: datasets, pricing model, method adapters, metrics, reports |
| `.env.example` | Layout of the wallet variables |
| `uncompressed-ballots/`, `out/`, `post-processing/` | Proof data (git-ignored) |
