# arweave-test

Store zk-STARK ballot proofs (Plonky3, ~110–130 KB each) on **Arweave**, let every voter find
their own proof again with their receipt, and measure what that costs at election scale.

Each proof is compressed with zstd, split into chunks of at most 100,000 B (small enough for
Turbo's free tier), and uploaded with a small JSON **index**. Every item is tagged with the proof's
nullifier, the value on the voter's receipt. After the election, a voter searches by
publisher + election id + nullifier, downloads index and chunks, and restores the proof
byte for byte.

```
proof.bin (122,410 B)
  └─ zstd -19 ──► 115,605 B
        └─ split ──► chunk-0 (57,803 B)  chunk-1 (57,802 B)
                     index.json (682 B): chunk ids + SHA-256s   ← tagged Proof-Id = <nullifier>
```

**📖 Full documentation: [docs/USER_GUIDE.md](docs/USER_GUIDE.md)**: setup, the web UI, every
command and flag, what every metric means, costs, troubleshooting, FAQ.

## Quick start

**Without installing anything:** download a pre-release from the GitHub Releases page: a portable
`.tar.gz` or a `.deb` for Ubuntu 26.04+, or a portable `.zip` for Windows. Each bundles its own Node
runtime. See the [user guide, section 3](docs/USER_GUIDE.md#3-install-and-set-up).

**From source:** requires **Node.js ≥ 24**.

```bash
npm install
npm test                 # offline self-test (no keys, no network)
cp .env.example .env     # fill in the keys you need (see the guide, section 3)
cp local.config.example.json local.config.json   # optional: your own mainnet proof (git-ignored)
chmod 600 .env
npm run ui               # → http://127.0.0.1:8787
```

In the UI:
1. **Wallets & credits:** top up test credits with free devnet SOL.
2. **Run:** under **Proofs**, import your `.bin` proof files or choose generated random proofs (real size, as hard to
   compress); then **Dry run (free)** and **Start…**.
3. **Results:** read the tables.
4. **Find a proof:** look up a voter by receipt.

The same from the command line:

```bash
npm run bench -- predict --max-exp 16        # free: prices for every method and size
npm run bench -- run --max-exp 8 --proofs random          # dry run: plan + cost (or --proofs mine)
npm run bench -- run --max-exp 8 --proofs random --yes    # upload to the Turbo test service + measure
```

> `.env` holds wallet keys and is git-ignored. **AI agents and tools must never open or read it**
> (see `AGENTS.md`); its layout is in `.env.example`.

## What is measured

| Area | Metrics |
|---|---|
| Upload | items, bytes on the wire, time, throughput, rate-limit retries, credits charged vs predicted |
| Find my proof by receipt | time until searchable, search / download / total time (median, worst 5%) for 32 random voters, KB per voter |
| Wrong-receipt checks | unknown nullifier, wrong election id and wrong publisher each find nothing |
| Full restore | every proof byte-identical, tamper rejection, speed, memory |
| Per voter and projection | cost, size and time per voter; extrapolated to 10k / 100k / 1M voters on mainnet |
| Mainnet (read-only) | find and download the stored proof on arweave.net, turbo-gateway.com, ardrive.net |

Each run writes `bench-results/<time>/`: `results.json`, `results.csv`, `report.md`,
`report.html`, and `receipts.csv` (one receipt per stored proof).

## Measured results

**Benchmark, 2026-12-01** (Turbo test service, 2^3 … 2^10 proofs; details in the guide, section 8):

| | 2^3 = 8 proofs | 2^10 = 1,024 proofs |
|---|---:|---:|
| Upload | 0.96 MB in 1.8 s | 128.7 MB in 5 min 6 s |
| Cost | 11.9 B credits | 1.598 T credits (≈ 0.078 devnet SOL) |
| Find my proof (median total) | 1.00 s | 1.05 s |
| Searchable after upload | 1.3 s | 1.9 s |

Cost matched the prediction within 0.02%. At mainnet prices, one proof costs ≈ $0.0053
(≈ 0.0023 AR), so 1,000,000 voters ≈ 126 GB ≈ $5,555.

**Real mainnet upload, 2026-11-30:** one proof uploaded on the free tier, `FINALIZED`, and restored
identically from three gateways. To use your own mainnet proof for the read-only mainnet checks, copy
`local.config.example.json` to `local.config.json` (git-ignored) and fill in its index tx id, nullifier and
publisher address.

**Paying for mainnet:** devnet SOL can't pay mainnet. Beyond the free tier, `--pay-ar --max-ar <cap>`
(or the Run tab's AR option) buys the missing mainnet credits with AR from your Arweave wallet, within
the cap; `bench topup-ar <AR>` quotes or buys them by hand. Mainnet reads are never paid: a gateway
asking for payment is recorded and another gateway is used. See the [user guide](docs/USER_GUIDE.md).

**Compression:** zstd -19 beat gzip, bzip2, xz and 7z, but saves only ~5%, because STARK proofs
are mostly hashes and random field elements.

## Documentation map

| Document | For |
|---|---|
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | Everything about using the tool |
| [docs/payment-options.md](docs/payment-options.md) | Measured prices of Turbo free tier, Turbo credits, Arweave L1, devnet, ArLocal |
| [docs/RELEASING.md](docs/RELEASING.md) | How CI and tag-triggered pre-releases work |
| [AGENTS.md](AGENTS.md) | Code map and rules for contributors and AI agents |
| `.env.example` | Layout of the key file |
| `local.config.example.json` | Layout of `local.config.json` (git-ignored): your own mainnet proof's ids |

## Files

| Path | Purpose |
|---|---|
| `src/lib/` | Storage format (zstd, split, verified reassemble), wallets from `.env`, batch format, project paths, paying mainnet credits with AR (`arpay.mjs`) |
| `src/bench/` | Benchmark: datasets, pricing, methods (write, read, find by receipt, wrong-receipt checks, mainnet gateway switch on 402), metrics, reports (per voter, projection), opt-in x402 payment |
| `src/cli/` | Commands: `prepare`, `whoami`, `upload`, `status`, `fetch`, `bench`, `sol-devnet`, `turbo-ar`, `ar-l1`, `arlocal-test` |
| `src/ui/` | Local web UI: `server.mjs`, `args.mjs` (run-parameter validation), `public/` |
| `src/test/` | Offline tests (`npm test`): unit tests and CLI tests (`cli.test.mjs`, fixture in `fixtures/`) |
| `scripts/build-release.mjs` | Release build: esbuild bundle, Node runtime, launchers, tar.gz / .deb / .zip, source archive |
| `scripts/licenses.mjs`, `licenses/` | Third-party license inventory, license guard and license files for release packages |
| `.github/workflows/` | `ci.yml` (tests on Ubuntu + Windows), `release.yml` (tag → pre-release) |
| `uncompressed-ballots/`, `out/`, `post-processing/`, `bench-results/` | Data and results (git-ignored); `uncompressed-ballots/` is the proofs folder ("my proofs") |

## License

The source code in this repository is **MIT** ([LICENSE](LICENSE)).

The **release packages** (tar.gz, .deb, .zip) bundle third-party code, including one GPL-3.0 dependency
(`arweave-stream-tx`, via `@dha-team/arbundles`). So each package as a whole is distributed under **GPL-3.0**, with
its complete source attached to the same release (`…-source.tar.gz`). Every package lists all third-party licenses in
`THIRD_PARTY_LICENSES.txt`. Details: [docs/RELEASING.md](docs/RELEASING.md#licensing-of-release-packages).
Not legal advice.
