# AGENTS.md

Context for AI coding agents. Read `README.md` for the overview and `docs/USER_GUIDE.md` for
every command, flag and metric.

## What this is

A small Node.js (ESM, Node ≥ 24) tool that stores zk-STARK ballot proofs (from the Plonky3
voter-stark project, `VSTK` files of ~100–130 KB) **permanently on Arweave**. It uses ArDrive
Turbo's free tier: zstd-19 compression, chunks of at most 100,000 B, and one JSON index tx per
proof, which is the proof's handle. There is no build step; the scripts are run directly with
`node`. Offline tests: `npm test` (`src/test/*.test.mjs`, `node:test`).

## Map

All code is under `src/` (`lib/`, `cli/`, `bench/`, `ui/`); data folders and `.env` stay at the repo root
(`src/lib/paths.mjs` resolves them, so scripts work from any folder). npm scripts: `ui`, `bench`, `upload`, ….

- `src/lib/common.mjs`:
  - `MAX_CHUNK_BYTES = 100_000`;
  - `UPLOAD_URL` (mainnet `https://upload.ardrive.io`), `GATEWAY_URL` (env override,
    default `https://arweave.net`);
  - `FORMAT = 'voter-stark-chunks/v1'`, `APP_NAME`;
  - `compress` / `decompress` (Node `zlib` zstd, level 19, checksum on), `sha256`;
  - `split` (fewest equal chunks), `reassemble` (checks chunk, compressed and original hashes;
    throws on any mismatch);
  - `cleanNotes` (run notes: control characters stripped, ≤ 500 characters).
- `src/lib/wallet.mjs`: `loadWallet()` returns the JWK from `.env` (vars `KTY N E D P Q DP DQ QI`)
  or from `WALLET=<path>`. Errors name missing variables only, never values. `loadEnv()` records which
  variables were set before `.env` loaded (`keySource()`: `environment` beats `.env`); `applySaved()` makes a UI
  save visible in this process without a restart.
- `src/lib/envfile.mjs`: the UI's Wallets setup writes keys into `<data>/.env`, the only key store (no other key
  files). `updateEnv` rewrites only the named `KEY=` lines (comments and other lines are kept), starts from
  `.env.example` if there's no `.env`, and saves through temp + rename with mode 0600. Also `importArweaveJwk`
  (validates the RSA JWK, returns the address), `removeArweave`, `saveKeys` (camelCase fields, each validated,
  `''` clears, watch-only address = `ARWEAVE_WATCH_ADDRESS`) and `keyStatus()` (set/source only, never a value).
  Tested in `src/test/envfile.test.mjs`.
- `src/lib/proofstore.mjs`: the proofs folder. `ensureProofDir()` (folder + README; `main.mjs` calls it on every
  start, portable packages ship it), `proofStatus()`, `saveProof(name, bytes)` (name `PROOF_NAME_RE`, no paths,
  ≤ 8 MB, same file → `skipped`, different file with that name → 409, temp + rename), `removeProof`,
  `openProofDir()` (file manager on the fixed folder).
- `src/cli/prepare.mjs`: offline; `uncompressed-ballots/*.bin` → `out/<proofId>/{chunk-<i>.bin,index.json}`
  with a round-trip self-check. It **skips proofs that have `out/<proofId>/upload.json`**, so tx
  records are never wiped.
- `src/cli/whoami.mjs`: prints only the wallet's public address.
- `src/cli/upload.mjs`: uploads chunks, then the index; tags in README. It refuses a non-mainnet URL,
  checks `/info` free limits, and stops when an item's `winc !== '0'` unless `--allow-paid`.
  Resumable through `out/<proofId>/upload.json` and the `txId`s in `index.json`.
- `src/cli/status.mjs`: `GET {UPLOAD_URL}/tx/<id>/status` for every recorded tx (`CONFIRMED` →
  `FINALIZED`).
- `fetch.mjs <indexTx> [outDir=post-processing]`: download, verify, restore; saves
  `index.json`, `chunk-<i>.bin`, `compressed.zst` and `<proofId>.bin`.
- `src/lib/batch.mjs`: `packBatch` / `unpackBatch` (`voter-stark-batch/v1`, per-file SHA-256).
- `src/cli/sol-devnet.mjs`: Turbo dev service (`developmentTurboConfiguration`), token `solana`, key
  `SOLANA_PRIVATE_KEY` (base58, Phantom export). It refuses mainnet RPC/upload URLs. Output goes
  to `out-dev/` and `post-processing-dev/`.
- `ar-l1.mjs`: native L1 txs on arweave.net paid in AR (`quote`, `upload --yes`). Output goes to
  `out-l1/`.
- `src/cli/turbo-ar.mjs`: AR → Turbo credits (`quote`, `topup --yes`).
- `src/lib/arpay.mjs`: paying mainnet Turbo credits with real AR from the Arweave key.
  `makeArPayer({ turbo, maxAr, walletWinston })` → `ensure(wincNeeded, reason)` (tops up the shortfall
  × 1.1, refuses above the cap or when the wallet lacks top-up + 2× fee, then polls until credited;
  concurrent callers share one top-up), `buy(ar)`, `spentAr()`, `topups()`. Used by `bench --pay-ar`,
  `bench topup-ar` and `upload --pay-ar`. Tested offline in `src/test/arpay.test.mjs`.
- `src/cli/arlocal-test.mjs`: integration test against a local ArLocal (`ARLOCAL_URL`, local hosts only,
  throwaway in-memory key). npm install of `arlocal` is blocked (git dependency); run it with Docker.
- `src/cli/bench.mjs` + `src/bench/`:
  - `datasets.mjs`: one proof source per run, `--proofs mine|random` (`chooseSource`; `run` never switches on its
    own, `predict` falls back to random and says so). `mine` = the first 2^k `.bin` files of `proofDir()`
    (`BENCH_PROOF_DIR`, else `<data>/uncompressed-ballots`); `random` = seeded proofs of measured real size whose zstd
    ratio is ≈ 0.96 like real proofs (`COPY_BYTES` per 1,000 copied from earlier bytes; checked in
    `src/test/datasets.test.mjs`), named by 64-hex pseudo-nullifiers. Results rows: `data` = `mine|random`
    (older runs: `real|synthetic`);
  - `pricing.mjs`: linear Turbo model from two quotes, signed-item overhead, L1 `/price`;
  - `methods.mjs`:
    - `predict`, `write`, `read`, `availability`, `confirmed`, `mainnetRead`;
    - `findByReceipt`, `lookup`, `mainnetLookup`: the voter use case (a GraphQL query by
      owner + `Election-Id` + `Proof-Id` = nullifier, then download);
    - `wrongReceiptChecks`: unknown nullifier, wrong election id and wrong (random) owner must each
      return nothing (`negUnknown`, `negWrongElection`, `negWrongOwner`, `negOk`); run by both lookups;
    - `PaymentRequired`: the ar-io.dev HTTP 402 egress fee is recorded unless x402 payment is on;
    - mainnet reads (`getBytes`, `gql`) never pay: on a 402 they record the x402 ask in
      `stats.paywalled` and switch to the next mainnet gateway (`stats.gatewaySwitches`,
      `fallbackNote`). `mainnetRead`/`mainnetLookup` pin one gateway per row (`{ fallbacks: [base] }`).
      Tested with local 402 servers in `src/test/gateway.test.mjs`;
    - `turboUpload(..., onInsufficient)`: a Turbo 402 / "insufficient balance" calls the refill hook
      once, then retries; without a hook it fails fast (`isInsufficientBalance`);
  - `metrics.mjs`: `retry()` backs off only on transient errors; `classifyError` decides by the error's HTTP
    `status` when set (`httpError` sets it), else by a standalone code in the message, never digits inside a
    port, URL or id (tested in `src/test/retry.test.mjs`);
  - `report.mjs`: tables for `report.md/html` and `results.csv`; `perVoter(res)` and
    `projection(res)` (10k/100k/1M voters) are derived from `res.runs` + `res.pricing.main`, so
    `bench report <results.json>` adds them to old runs. Booleans render as ✓/✗; HTML is escaped;
  - `x402.mjs`: opt-in payment of the ar-io.dev download fee (HTTP 402, x402 v1, testnet USDC on
    Base Sepolia) with `x402-fetch`. It pays only for that network and asset, and only within a
    per-run USDC cap.
- `bench run` also writes `receipts.csv` per run (`method,exp,electionId,nullifier,publisher,indexTxId,gateway`,
  appended per row) and stores `--notes` / `--notes=<text>` in `meta.notes`. Options accept `--name=value`.
- `src/lib/paths.mjs`: `APP_ROOT`/`appRoot()` = code (repo, or `app/` of a release); `ROOT`/`root()` = data
  (`ARWEAVE_TEST_HOME`, default `APP_ROOT`). Code paths (UI `public/`, the bench script the UI spawns) must use
  `appRoot`; everything the user owns (.env, local.config.json, out/, bench-results/, …) uses `root`.
- `src/cli/main.mjs`: the release entry point (`arweave-test <command>`). Picks the data folder:
  `ARWEAVE_TEST_HOME` > `<pkg>/portable` marker → `<pkg>/data` > `<pkg>/installed` marker (.deb) →
  `~/arweave-test` > repo. Copies the example files there, then imports `src/cli/<command>.mjs`.
- `scripts/build-release.mjs`: `bundle` (esbuild → `dist/app`, same `src/cli`, `src/ui` depth so `APP_ROOT`
  resolves; chunks in `src/chunks/`), `package linux-x64|win-x64` (official Node runtime verified against
  SHASUMS256.txt, launchers, marker, tar.gz/.zip, .deb via dpkg-deb). `dist/` is git-ignored.
- `scripts/render-guide.mjs`: `docs/USER_GUIDE.md` → self-contained `USER_GUIDE.html` (marked, GitHub-style
  heading ids, print CSS) + `USER_GUIDE.pdf` via headless Chrome (`CHROME`; `REQUIRE_PDF=1` fails without one).
  `npm run guide` writes them into `docs/` (git-ignored); `build` renders into `dist/app/docs/`, and packages
  move the PDF to the top level. Launchers: `start-ui.cmd`, `start-ui.sh`, `arweave-test-ui.desktop`, and
  the .deb's menu entry, all using `app/wait-ui.mjs` (`WAIT_UI`, `START_*`, `DESKTOP_*` in build-release.mjs).
- `scripts/release-local.mjs` (`npm run release:local [-- --no-install --no-pdf]`): the whole release build and its
  tests on this machine, like release.yml, ending with SHA256SUMS.txt and an `npm audit` summary. No upload, tag or push.
- `scripts/licenses.mjs`: release licensing.
  - `inventory()` lists packages from esbuild's metafile, plus `EXTERNAL_SHIPPED` (rpc-websockets, LGPL, copied
    unbundled into `app/node_modules` with its deps).
  - `checkLicenses()` fails the build outside `ALLOWED`; `OVERRIDES` covers packages without a license field.
  - `writeLicenseFiles()` writes `LICENSE` (GPL-3.0), `COPYING.md`, `LICENSE-MIT`, `THIRD_PARTY_LICENSES.txt` and
    `third-party.json`.
  - Packages are GPL-3.0 as a whole (arweave-stream-tx); the repo stays MIT. `build-release.mjs source` writes
    the corresponding-source archive. Canonical texts are in `licenses/`. Tested by `src/test/release.test.mjs`
    (`CLI_APP=…`).
- `.github/workflows/ci.yml`: `npm test` + build + CLI tests on the bundle, Ubuntu and Windows.
  `release.yml`: on tag `v*` (must equal `v` + package.json version): test, build, verify the .deb and the
  tar.gz in `ubuntu:26.04` and `ubuntu:26.10` containers, test the Windows zip with its own node.exe,
  then publish a **pre-release** with SHA256SUMS.txt. Actions are pinned to commit SHAs. See docs/RELEASING.md.
- `src/test/cli.test.mjs`: offline CLI tests (temp `ARWEAVE_TEST_HOME`, no keys); `CLI_APP=<app dir>` runs
  them against a bundle.
- `src/ui/args.mjs`: `runArgs` validates the Run tab and builds CLI args; notes travel as one
  `--notes=<text>` element so they can never act as a flag. Tested in `src/test/bench.test.mjs`.
- `src/ui/server.mjs` + `src/ui/public/`: the local web UI (`npm run ui`, 127.0.0.1:8787; `UI_PORT` overrides).
  - Endpoints: `/api/meta`, `/api/wallets`, `/api/plan` (a dry run, returns a confirm token),
    `/api/run` (needs the matching token), `/api/stop`, `/api/topup/quote`, `/api/topup`,
    `/api/topup-ar/quote`, `/api/topup-ar` (real AR; quote token like the devnet top-up, ≤ `AR_CAP_MAX` = 1 AR),
    `/api/results[/<dir>]` (adds `perVoter`, `projection`, `hasReceipts`),
    `/api/results/<dir>/receipts?offset&limit&q&exp` (paged, streamed), `/reports/<dir>/{report.html,receipts.csv}`,
    `/api/find`, `/api/proof/<indexId>`, `/api/events` (SSE console), `/guide` (`app/docs/USER_GUIDE.html`).
  - Key endpoints (loopback only): `GET /api/keys/status`, `POST /api/keys/arweave` `{ jwk }` (≤ 64 KB),
    `DELETE /api/keys/arweave`, `POST /api/keys` (patch).
  - Proof endpoints (loopback only): `GET /api/proofs`, `POST /api/proofs?name=<file>.bin` (raw
    `application/octet-stream` body, the only non-JSON POST), `DELETE /api/proofs?name=…`, `POST /api/proofs/open`.
    Import/remove are refused while a job runs. `runArgs` requires `proofs: mine|random`. `wallets()` shows watch-only balances for
    `ARWEAVE_WATCH_ADDRESS` when there's no Arweave key.
  - Jobs run `src/cli/bench.mjs … --json` as a child process, which prints
    `@@plan/@@quote/@@dir/@@error` lines. One job at a time.

  Every proof must stay a separate set of items (the voter fetches only their own). Default
  methods: `dev-chunked,mainnet-read`. `dev-batch` (format `voter-stark-batch/v2`, all proofs in
  one item) runs only by name, for comparison. Each bench row uses its own `Election-Id`.
- `docs/payment-options.md`: prices, the comparison, and the ArLocal report.
- `docs/USER_GUIDE.md`: the user guide. Keep it in sync when commands, flags, UI controls or
  metric columns change (section 6 = CLI, section 7 = metrics).
- `tools/` (git-ignored): local helper scripts for edits and checks; not part of the tool.

## Rules

- **Never write identifiers into tracked files.** Wallet addresses (Arweave, Solana, EVM), tx/item ids
  that reveal the publishing wallet, nullifiers of real uploads and account names stay out of code, docs and
  examples. Real values go in the git-ignored `local.config.json` (`src/lib/localconfig.mjs`; layout in
  `local.config.example.json`); docs use placeholders such as `<your-arweave-address>`.

- **NEVER, under any circumstances, look inside `.env`.** Do not open, read, cat, head, grep,
  source, diff, copy, print or summarize it, or any `.env.*`, wallet or key file. That includes
  indirect access (`printenv` after loading it, logging `process.env`) and debugging a missing
  variable. Learn its layout only from `.env.example`. Only `src/lib/wallet.mjs` loads it at runtime, and
  only `src/lib/envfile.mjs` writes it (the UI's Wallets setup). Scripts may print public addresses only, never
  values. Tests use throwaway data folders (`ARWEAVE_TEST_HOME`) and generated keys. If a key seems wrong,
  ask the user to check it.
- **Uploads are public, permanent and cannot be undone.** Ask the user before every run of
  `upload.mjs`. Never pass `--allow-paid` unless the user explicitly asks.
- **Never pass `--yes` to `ar-l1.mjs upload` or `turbo-ar.mjs topup`**, and never run
  `sol-devnet.mjs topup --yes`, without the user's explicit go-ahead in this conversation.
- Never run `bench.mjs topup --yes` or `bench.mjs run … --yes` without the user's go-ahead; never add
  `--mainnet --yes-permanent` or `--yes-large` unless the user asks. `predict` and dry runs are free.
- **AR payments are real money.** Never pass `--pay-ar` (bench or upload) or run
  `bench topup-ar … --yes` without the user's explicit go-ahead in this conversation, and never
  raise `--max-ar` on your own. `topup-ar <AR>` without `--yes` and dry runs are free.
- **x402 payments** need `--pay-402 --max-usdc <cap>` (or the UI toggle), and an
  `EVM_PRIVATE_KEY` the user put in `.env`. Never pay without the user's go-ahead, and never
  raise the cap on your own.
- **The UI must stay local and key-free:**
  - listen on 127.0.0.1 only;
  - keep the Host/Origin checks;
  - never send key material or `.env` values to the page: the `/api/keys*` endpoints accept loopback
    requests only, reply with addresses and set/not-set only, never echo or log a key, and must not quote
    request bodies in errors;
  - never start an upload or top-up without a confirm token from a matching dry run.
- Do not enable npm git dependencies to install `arlocal`; the block is intentional.
- **Mainnet only** for `upload.mjs` (the dev service is only for `sol-devnet.mjs`). Do not point `UPLOAD_URL` at the ar.io testnet/sandbox: that data is not
  permanent.
- **Free tier:** at most 107,520 B per item (signed data item, including headers and tags);
  10 MiB lifetime per wallet and per IP. Keep `MAX_CHUNK_BYTES` ≤ 100,000 to leave header room.
  Do not try to get around the lifetime limit with extra wallets.
- **Keep the index format stable.** Changing `voter-stark-chunks/v1` breaks `fetch.mjs` for
  proofs that are already on chain; add a new format version instead and keep reading v1.
- **Never push commits or tags, and never create releases, without the user's explicit go-ahead each
  time.** A pushed `v*` tag publishes a public pre-release.
- **Never weaken the license guard** (`ALLOWED`, `OVERRIDES`, `EXTERNAL_SHIPPED` in `scripts/licenses.mjs`)
  without the user's go-ahead. New dependencies must pass it. Never bundle an LGPL package (ship it
  separately), and never drop the source archive from releases.
- Externals in the esbuild config must be truly optional (only `require`d inside try/catch). A static import of an
  external breaks the packages. The CLI tests copy a bundle out of the repo so this gets caught.
- Use `node:path` (`join`, `dirname`, `basename`) for file paths, never `'/'` string handling: CI and
  releases run on Windows.
- **Never delete `out/<proofId>/upload.json`**: it holds the tx ids and Turbo receipts.
- Proof data and outputs are git-ignored (`uncompressed-ballots/`, `out/`, `post-processing/`,
  `*.bin`, `*.zst`).
- Don't commit or push unless the user asks. No AI attribution in commits.

## Checking changes

```bash
npm test                                       # offline: format, tamper, prediction, projection, UI args
for f in src/*/*.mjs src/ui/public/app.js; do node --check "$f"; done
node src/cli/prepare.mjs                       # offline round-trip (use a fresh outDir to re-prepare an uploaded proof:
                                       #   node src/cli/prepare.mjs uncompressed-ballots /tmp/out-test)
node src/cli/fetch.mjs <mainnetIndexTx from local.config.json>   # known-good on-chain proof
cmp post-processing/<id>/<id>.bin uncompressed-ballots/<id>.bin
```
