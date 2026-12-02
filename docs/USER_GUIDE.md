# User guide

How to store zk-STARK ballot proofs on Arweave, find one again with a voter's receipt, and measure
what that costs at election scale. This guide covers the web UI, every command, every number in
the reports, and what to do when something goes wrong.

**Contents**

1. [What this tool is for](#1-what-this-tool-is-for)
2. [Concepts in plain words](#2-concepts-in-plain-words)
3. [Install and set up](#3-install-and-set-up)
4. [Quick start with the web UI](#4-quick-start-with-the-web-ui)
5. [The web UI, tab by tab](#5-the-web-ui-tab-by-tab)
6. [Command-line reference](#6-command-line-reference)
7. [Metrics reference](#7-metrics-reference)
8. [Reading a run: a worked example](#8-reading-a-run-a-worked-example)
9. [Costs and limits](#9-costs-and-limits)
10. [Output files](#10-output-files)
11. [Troubleshooting](#11-troubleshooting)
12. [Safety and privacy](#12-safety-and-privacy)
13. [FAQ](#13-faq)

---

## 1. What this tool is for

In the voting system this repo supports, every ballot comes with a zk-STARK proof of about
110–130 KB. After the election, those proofs are stored publicly, and each voter can check their
own:

```
 voter's receipt                      Arweave (public, permanent)
 ┌──────────────────────┐             ┌───────────────────────────────────────┐
 │ nullifier  <64 hex>  │──search──►  │ index item  (tags: Proof-Id = <null.>,│
 │ election   E-2026    │  (GraphQL)  │              Election-Id, publisher)  │
 │ publisher  <address> │             │   ├─ chunk 0  (≤ 100 KB, zstd)        │
 └──────────────────────┘             │   └─ chunk 1                          │
           ▲                          └───────────────────────────────────────┘
           │        download index + chunks, check every SHA-256, decompress
           └───────────────── restored proof, byte-identical to the original
```

The tool:

- **Stores** each proof as its own items: the proof is zstd-compressed, split into chunks of at
  most 100,000 bytes, and stored with a small JSON **index** that lists the chunks and their hashes.
  Proofs are never bundled together, so every voter can fetch exactly their own.
- **Finds** a proof from a receipt: the nullifier, the election id and the publisher's address.
- **Measures** upload size, time and cost, how long a voter waits to find and download their
  proof, whether a full restore of every proof is byte-identical, and what all of that would be
  for 10,000 to 1,000,000 voters.

Checking that the proof itself is valid (STARK verification) is **out of scope** here: this tool
is about storing and retrieving the bytes.

## 2. Concepts in plain words

| Term | Meaning |
|---|---|
| **Arweave** | A blockchain for storing data permanently. You pay once; the data can never be deleted or changed. |
| **Turbo** | A service by ArDrive that uploads to Arweave for you. It has a free tier for small items and also accepts credits. |
| **Data item** | One signed upload (ANS-104). Turbo groups many data items into one Arweave transaction. Each data item has its own id (43 characters). |
| **Chunk + index** | Each proof becomes ≤ 100 KB compressed chunks plus one index item. The index id is the single handle for the proof. |
| **Nullifier / receipt** | The nullifier is a 64-hex value that is unique per voter and election, and it's on the voter's receipt. Every stored proof is tagged with it (`Proof-Id`). |
| **Election id** | A tag (`Election-Id`) that scopes a search to one election. In the bench, every size of every run gets its own election id. |
| **Publisher address** | The address of the wallet that uploaded the proofs. Searches are filtered by it, so items anyone else uploads with the same tags are ignored. |
| **Mainnet** | The real, permanent Arweave network (`upload.ardrive.io`). |
| **Test service (dev)** | Turbo's development service (`upload.services.ar-io.dev`), paid with **devnet SOL**, which is free test money. Data is readable at `ar-io.dev` but is **never written to Arweave**. All benchmark uploads use it. |
| **Free tier** | Turbo uploads small items for free: on mainnet ≤ 105 KiB per item and 10 MiB per wallet and IP in total; on the test service 5 MiB per item and 100 MiB in total. |
| **winc / credits** | Turbo's unit of payment ("winston credits"). 1 T = 10¹² winc. 1 devnet SOL buys about 20.6 T test credits. |
| **GraphQL** | The query API of Arweave gateways. It's used to find the index item by its tags. |
| **Gateway** | A server that serves Arweave data and GraphQL: `arweave.net`, `turbo-gateway.com`, `ardrive.net`, and `ar-io.dev` for the test service. |
| **x402** | A "pay per download" standard. `ar-io.dev` charges testnet USDC (Base Sepolia) for heavy downloads; see [Costs and limits](#9-costs-and-limits). |
| **AR / winston** | Arweave's own coin, real money. 1 AR = 10¹² winston. The Arweave key in `.env` is also an AR wallet. |
| **Paying mainnet uploads** | Devnet SOL only buys *test* credits; it can't pay mainnet. Beyond the free tier, mainnet uploads need mainnet Turbo credits, which this tool buys with **AR from your Arweave wallet** (`--pay-ar`, or a manual `topup-ar`). Credits appear only after the AR transfer confirms on Arweave (usually a few minutes). |
| **Gateway switch** | If a mainnet gateway answers a read with "payment required" (HTTP 402), the tool doesn't pay (x402 takes USDC, not AR); it records what was asked and reads from the next mainnet gateway instead. |

## 3. Install and set up

### Option A: a release download (nothing to install)

Releases on the project's GitHub **Releases** page are pre-releases with three downloads. Each one
contains its own Node.js runtime, so you don't need Node, npm or the source code.

| Download | For | Where your data lives |
|---|---|---|
| `arweave-test-<version>-linux-x64.tar.gz` | Ubuntu 26.04 and later (x64), **portable** | `data/` inside the extracted folder |
| `arweave-test_<version>_amd64.deb` | Ubuntu 26.04 and later (x64), installed | `~/arweave-test` |
| `arweave-test-<version>-win-x64.zip` | Windows 10/11 (x64), **portable** | `data\` inside the extracted folder |

"Your data" means `.env`, `local.config.json`, `uncompressed-ballots/` (your proof files), `out/`, `bench-results/`
and the other folders this guide mentions. Set `ARWEAVE_TEST_HOME` to use any other folder. Check a
download against `SHA256SUMS.txt` from the same release (`sha256sum -c SHA256SUMS.txt --ignore-missing`).

Every package has a **start-the-UI launcher** you can double-click. It starts the web UI and opens it in
your browser. Keep its window open while you use the UI, and close the window to stop the UI. Then set up
your wallets in the UI (next section). You don't need to edit any file.

| Package | Double-click this | Or from a terminal |
|---|---|---|
| Windows `.zip` | `start-ui.cmd` | `arweave-test.cmd ui` |
| Ubuntu `.tar.gz` | `arweave-test-ui` (`arweave-test-ui.desktop`), or `start-ui.sh` | `./start-ui.sh` or `./arweave-test ui` |
| Ubuntu `.deb` | **arweave-test UI** in the app menu | `arweave-test ui` |

The user guide comes with every package as `USER_GUIDE.pdf` next to the launcher. The **User guide**
link in the UI opens it as a web page.

**Ubuntu, portable:**

```bash
tar -xzf arweave-test-<version>-linux-x64.tar.gz
cd arweave-test-<version>-linux-x64
./start-ui.sh                       # web UI on http://localhost:8787, opened in your browser
./arweave-test                      # command list + where the data folder is
```

In the Files app, the first double-click on `arweave-test-ui` asks you to **Allow Launching** (right-click
→ Allow Launching). The folder can live anywhere, including a USB stick. Delete the `portable` file to keep
the data in `~/arweave-test` instead.

**Ubuntu, .deb:**

```bash
sudo apt install ./arweave-test_<version>_amd64.deb
```

Then open **arweave-test UI** from the app menu (or run `arweave-test ui`). Data goes to `~/arweave-test`.
Remove the package with `sudo apt remove arweave-test`; your `~/arweave-test` folder stays.

**Windows:** unzip, open the folder, and double-click `start-ui.cmd`. The files aren't code-signed, so
SmartScreen may warn on first run ("More info" → "Run anyway"). For the command list, run
`arweave-test.cmd` in a terminal.

**Commands in a release.** `arweave-test <command> [args]` replaces `npm run <script> -- [args]`
everywhere in this guide:

| Release | Source checkout |
|---|---|
| `arweave-test ui` | `npm run ui` |
| `arweave-test bench …` | `npm run bench -- …` |
| `arweave-test prepare` | `npm run prepare-proofs` |
| `arweave-test upload`, `status`, `fetch`, `whoami`, `sol-devnet`, `turbo-ar`, `ar-l1` | `npm run <same name>` |
| `arweave-test version` | the `version` in `package.json` |

### Option B: from source

#### Requirements

- **Node.js 24 or newer.** The tool uses Node's built-in zstd and `.env` loading.
- Linux, macOS or Windows.
- Google Chrome only if you want to take headless screenshots, otherwise not needed.

```bash
git clone <repo-url>
cd <repo-folder>
npm install
npm test                 # offline self-test, ~1 s, needs no keys or network
npm run ui               # then set up the wallets in the UI (section 3, "Wallets")
npm run guide            # optional: docs/USER_GUIDE.html (+ .pdf with Chrome), for the UI's User guide link
```

### Your mainnet proof (optional): `local.config.json`

The read-only mainnet checks (`mainnet-read`, the mainnet example on the Find tab) use a proof you
already stored on mainnet. Its identifiers point at your wallet, so they are kept out of the code and
docs, in a git-ignored file:

```bash
cp local.config.example.json local.config.json
```

| Field | Value |
|---|---|
| `mainnetPublisher` | The Arweave address that uploaded the proof (`npm run whoami`). |
| `mainnetIndexTx` | The proof's index tx id (from `out/<proofId>/upload.json`). |
| `mainnetNullifier` | The proof's nullifier (its file name without `.bin`). |

Env vars `MAINNET_PUBLISHER`, `MAINNET_INDEX_TX` and `MAINNET_NULLIFIER` override the file. Without it,
the mainnet steps are skipped with a note; everything else works.

### Wallets: set them up in the UI

Open the UI, go to **Wallets & credits** → **Wallets setup**, and fill in only what you need:

- **Arweave key:** press **Import key file…** and pick your Arweave wallet's key file (the JSON file your
  wallet app exports, for example from [arweave.app](https://arweave.app) or Wander). The browser reads it
  and the UI saves its fields into `.env`. The address appears right away. The key file itself is left where
  it is. Keep a backup of it: **Remove key** blanks the key in `.env`, and without the file the wallet
  can't be recovered.
- **Arweave address (watch-only):** without a key, enter an address to see its AR balance and mainnet
  credits. Uploading and paying need the key.
- **Solana private key**, **EVM private key** and the optional **RPC URLs:** paste them and press
  **Save**. **Clear** removes one.

Each row says where its value comes from: **saved in .env**, **from environment** (a variable set before
the UI started; it wins over `.env`), or **not set**. Saved keys work at once, without a restart, and are
never sent back to the page.

### The `.env` file

Whatever you save in the UI goes into `.env` in your data folder: the repo root for a source checkout, or
the data folder of a release (above). You can also create it from `.env.example` and edit it by hand.
It's git-ignored, so neither keys nor addresses can be committed by accident. On Linux the UI saves it
readable by you only (mode 600; run `chmod 600 .env` if you create it by hand). On Windows only your user
folder protects it, so keep the data folder in your own user folder. The scripts never print keys, only
public addresses. The variables:

| Variable(s) | Needed for | How to get it |
|---|---|---|
| `KTY N E D P Q DP DQ QI` | Mainnet uploads (`upload`, `ar-l1`, `turbo-ar`) and the mainnet balance in the UI | The fields of an Arweave RSA JWK wallet, for example from [arweave.app](https://arweave.app) or Wander: export the key file and copy each field. It needs no balance for free-tier uploads. |
| `SOLANA_PRIVATE_KEY` | **The benchmark** (test-service uploads) and devnet top-ups | Phantom → Settings → Manage Accounts → your account → Show Private Key (base58). Use an account that only ever holds devnet SOL. Free devnet SOL: [faucet.solana.com](https://faucet.solana.com). |
| `SOLANA_RPC_URL` | Optional | Leave it empty for the public devnet RPC (rate-limited). Helius, Alchemy and QuickNode URLs contain an API key, so keep them only in `.env`. |
| `EVM_PRIVATE_KEY` | Optional: paying the test gateway's download fee (x402) | MetaMask → a **new, testnet-only** account → Account details → Show private key (`0x…`). Free test USDC: [faucet.circle.com](https://faucet.circle.com), pick **Base Sepolia**. No ETH is needed. |
| `BASE_SEPOLIA_RPC_URL` | Optional | Defaults to `https://sepolia.base.org`. |
| `ARWEAVE_WATCH_ADDRESS` | Optional: balances of an address without its key (watch-only) | Your Arweave address. |

A variable set in the environment overrides the same one in `.env`.

Check that the keys load with `npm run whoami` (Arweave address) and `npm run sol-devnet -- whoami`
(Solana address, devnet SOL and test credits).

### Proofs: your own files, or generated ones

Every benchmark run uses one of two kinds of proofs, and you choose which (Run tab → **Proofs**, or
`--proofs mine|random`):

- **My proof files**: the `.bin` files in the **proofs folder**, `uncompressed-ballots/` in your data folder.
  It's created on the first start (portable packages already contain it) with a `README.txt`.
  - The easiest way to fill it: Run tab → **Proofs** → **Import proof files…** (pick one or many
    `.bin` files anywhere on your PC), **Import a folder…** (every `.bin` in a folder), or drag `.bin` files
    onto the box. You can also copy files in by hand: **Open folder** shows it.
  - Each file's name is the proof's id: name it `<nullifier>.bin`, as on the voter's receipt.
  - A run of 2^k uses the first 2^k files in name order, so you need at least that many.
  - `BENCH_PROOF_DIR` (environment or `.env`) points this at another folder.
- **Generated random proofs**: nothing to provide. Each proof is generated in memory (never saved),
  deterministic from a seed, and named by a 64-hex pseudo-nullifier.
  - Their sizes follow real ballot proofs (120,176–125,864 bytes).
  - Their bytes are made about as hard to compress as real proofs: zstd shrinks them to ≈ 96 %,
    like real ones.
  - So the number of chunks, the MB uploaded and the cost come out the same as with real proofs.

The other proof tools (`prepare`, `upload`, `sol-devnet`, `ar-l1`) read the same `uncompressed-ballots/` folder.

## 4. Quick start with the web UI

1. Start the UI: double-click the launcher of a release (section 3), or run `npm run ui` in a source
   checkout and open **http://127.0.0.1:8787**. To use another port, set `UI_PORT=8788`.
2. **Wallets & credits** tab: set up your keys in **Wallets setup** if you haven't yet (section 3). Check that your Solana address shows devnet SOL and test credits. If
   credits are low, enter an amount of SOL (for example 0.2), press **Get quote (free)**, then
   confirm.
3. **Run** tab → **Proofs**: choose **My proof files** (import them with **Import proof files…** first) or
   **Generated random proofs** if you have none (section 3, "Proofs"). Keep the default methods (`dev-chunked` and `mainnet-read`) and pick the sizes, for
   example from 2^3 to 2^6. Optionally type run notes (device, network).
4. Press **Dry run (free)**. You get the plan: how many items, how many MB, the predicted cost in
   test credits and devnet SOL, and the most the download fee could cost.
5. Press **Start…** and read the confirmation box, which repeats the cost. Confirm. The live tables
   fill in size by size; the console at the bottom shows the raw output. **■ Stop** ends the run.
6. **Results** tab: open the run. Every table uses readable units; **open report.html** gives a
   self-contained report and **download receipts.csv** gives one receipt per stored proof.
7. **Find a proof** tab: pick a voter from the run's receipts, or use an example. Press **Find and
   download**. You see the search time, the download time, and whether the proof matches your local
   copy, and you can download the restored `.bin`.

A 2^3–2^10 run takes about 15–20 minutes. The 2^10 step alone takes ~5 minutes to upload and
~8 minutes to restore. It costs about 0.15 devnet SOL.

## 5. The web UI, tab by tab

The UI is a plain local web page: tables, one console and a light/dark/auto theme. It only
listens on 127.0.0.1. Keys stay in the server process; the page sees public addresses only.

### Run

| Control | What it does |
|---|---|
| **Proofs** | **My proof files** (the `.bin` files in the proofs folder) or **Generated random proofs** (real size, about as hard to compress). The box shows the folder and how many files it holds. **Import proof files…**, **Import a folder…** and drag and drop copy `.bin` files into it; files that are already there are skipped, and a different file with the same name is refused. **Open folder** shows the folder; **Files in the folder** lists them, each with **Remove**. "My proof files" is greyed out while the folder is empty. |
| **Methods** | `dev-chunked`: the voter use case, where every proof is its own chunks plus index on the test service. `mainnet-read`: read-only find and download of the proof already stored on mainnet, from 3 gateways, free. `dev-batch`: all proofs in one item, a comparison only and not the use case. `arlocal`: a local fake Arweave in Docker. `mainnet-free`: **permanent** public uploads; it needs an extra tick. `mainnet-l1`: predict only. |
| **Sizes** | From 2^min to 2^max proofs (2^3 … 2^16). Above 2^10 needs the "large" tick. |
| **Parallel uploads** | How many uploads run at once (default 8). From 2^10 on, the tool caps it at 4 to avoid the test service's rate limit. |
| **Test-gateway download fee (x402)** | Off by default: downloads the gateway refuses with "payment required" are recorded as such. Tick it and set a USDC cap to pay instead. It's greyed out until `EVM_PRIVATE_KEY` is set. |
| **Mainnet upload payment (real AR)** | Shown only with `mainnet-free`. Off by default. Tick it and set a cap (≤ 1 AR) to let the run buy the missing mainnet credits with AR from your Arweave wallet: once before uploading (the predicted shortfall + 10%), and again if Turbo still says "insufficient balance" mid-run. Never above the cap. The dry run shows the shortfall in AR and your wallet's AR, and refuses if the wallet or the cap is too small. |
| **Run notes** | Free text saved in the results and reports, for example "laptop, home Wi-Fi 100 Mbit". Nothing about your machine is detected automatically, except the CPU/RAM/Node line that every report has. |
| **Dry run (free)** | Fetches prices and balances and shows the plan and cost. Nothing is uploaded. |
| **Start…** | Enabled only after a dry run with enough credits. It opens a confirmation box with the cost. The server only accepts a start that matches the confirmed dry run, within 15 minutes; changing any field means you have to run the dry run again. |

While a run is going, a status bar in the header shows it from every tab, with a **■ Stop** button.

### Results

- **List:** every run in `bench-results/`, with start time, methods, sizes, errors, status and
  notes. Tick "Only runs" to hide predictions and top-ups.
- **Open:** shows the run's tables (see [Metrics reference](#7-metrics-reference)), plus links to
  `report.html` and `receipts.csv`. Link straight to a run with `#results/<run folder>`.
- **Compare:** tick two runs and press **Compare** to see upload time, cost, find time, the
  wrong-receipt checks and restore results side by side.

### Wallets & credits

**Wallets setup** (top): import the Arweave key file, set a watch-only address, and save or clear the
Solana and EVM keys and RPC URLs. Everything goes into `.env` in your data folder, whose path is shown on
the card. Details are in section 3, "Wallets: set them up in the UI".

**Balances** (below): public addresses and balances only.

| Row | Meaning |
|---|---|
| Solana (devnet) | Address, devnet SOL, test credits, free test-tier bytes left, and the **publisher address** your test uploads carry. |
| Arweave wallet (mainnet) | Address and its **AR** balance (real money; pays mainnet credits). With only a watch-only address, the row is "Arweave address (watch-only)". |
| Mainnet Turbo credits | Credits bought with AR, and free mainnet bytes left. |
| EVM (Base Sepolia) | Address and test USDC, if `EVM_PRIVATE_KEY` is set. |

**Top up:** enter SOL → **Get quote (free)** → confirm. This sends devnet SOL to Turbo for test
credits. The result appears as a "topup" entry in Results.

**Top up mainnet credits with AR (real money):** enter AR (≤ 1) → **Get quote (free)** → confirm
"Send real AR". This sends AR from your Arweave wallet to Turbo. The job waits until the credits
appear (usually minutes; up to 30 min, `AR_TOPUP_TIMEOUT_S`) and is saved as a "topup-ar" entry in
Results with the Arweave transfer id. The button is hidden when the wallet has less AR than asked.

### Find a proof

- **Examples:** your mainnet proof (if `local.config.json` is set up), and the first and last sizes of
  the newest run.
- **Pick a voter from a run:** choose a run that has a `receipts.csv` (runs from 2026-12-02 on),
  optionally filter by size or nullifier prefix, and press **Use** on any receipt.
- **Form:** network (mainnet or test service), gateway, nullifier, election id (optional on
  mainnet) and publisher address. Optionally pay a test-gateway download fee, up to a cap.
- **Result:** search time, download time, total time, proof size, bytes downloaded, chunk count,
  index id, SHA-256, and "matches local original ✓/✗" when `uncompressed-ballots/<nullifier>.bin`
  exists. **Download proof (.bin)** saves the restored file. On mainnet, if the chosen gateway
  asks for payment, the result says which gateway served the proof instead and what was asked.

Test-service proofs are only searchable for a few hours after a run (see
[Troubleshooting](#11-troubleshooting)). Mainnet proofs are searchable forever.

### Console

Click **▸ Console** at the bottom to see the raw output of every command the UI runs. You can filter
it and clear it.

## 6. Command-line reference

Everything the UI does is also available as commands. `npm run <script> -- <args>` is the same as
`node src/cli/<file>.mjs <args>`.

### Benchmark: `npm run bench -- <command>`

| Command | What it does | Spends? |
|---|---|---|
| `predict [--min-exp 3] [--max-exp 16] [--concurrency 8] [--proofs mine\|random]` | Exact prices for every method and size, from live price quotes. | no |
| `topup <SOL>` | Quote for turning devnet SOL into test credits. | no |
| `topup <SOL> --yes` | Sends the devnet SOL. | devnet SOL |
| `topup-ar <AR>` | Quote: how many mainnet credits that AR buys, your wallet's AR and current credits. | no |
| `topup-ar <AR> --yes` | Sends real AR to Turbo and waits until the credits appear; saved in `bench-results/`. | **real AR** |
| `run [options]` | **Dry run:** plan and predicted cost; refuses if credits are short. | no |
| `run [options] --yes` | Uploads, measures, writes `bench-results/<time>/`. | test credits |
| `report <results.json>` | Rebuilds `report.md`, `report.html` and `results.csv`, including the per-voter and projection tables, for any run. | no |
| `status <results.json>` | Turbo status of the sample items of each row. | no |

`run` options:

| Option | Default | Meaning |
|---|---|---|
| `--methods a,b` | `dev-chunked,mainnet-read` | See the Run tab above. |
| `--min-exp N` / `--max-exp N` | 3 / 10 | Sizes 2^N. |
| `--concurrency N` | 8 | Parallel uploads (capped at 4 from 2^10). |
| `--proofs mine\|random` | mine, if the folder has enough | `mine`: the proof files in the proofs folder; `random`: generated proofs (section 3, "Proofs"). Without it, `run` stops when the folder has fewer than 2^max files; `predict` then predicts with random proofs and says so. |
| `--notes "text"` or `--notes=text` | — | Run notes, max 500 characters. |
| `--json` | — | Extra machine-readable `@@` lines (used by the UI). |

**Flags that spend money or publish data.** None of them is ever implied, and each must be typed:

| Flag | Effect |
|---|---|
| `--yes` | Actually run: upload to the test service (bench), send SOL (topup), or spend AR (`ar-l1`, `turbo-ar`). |
| `--yes-large` | Allow sizes above 2^10. |
| `--mainnet --yes-permanent` | Allow `mainnet-free`: **permanent, public** uploads. |
| `--pay-402 --max-usdc <cap>` | Pay the test gateway's download fee in test USDC, up to the cap. Needs `EVM_PRIVATE_KEY`. |
| `--pay-ar --max-ar <cap>` | With `mainnet-free`: buy missing mainnet credits with **real AR** from the Arweave wallet, up to the cap, before the run and once more if Turbo runs short. |
| `--allow-paid` (`upload`) | Let mainnet uploads spend Turbo credits when an item isn't free. |
| `--pay-ar --max-ar <cap>` (`upload`) | Also buy the missing credits with real AR when Turbo refuses an item, up to the cap (implies `--allow-paid`). |

Examples:

```bash
npm run bench -- predict --max-exp 16
npm run bench -- run --max-exp 8                                     # dry run
npm run bench -- run --max-exp 8 --notes "desk PC, fibre" --yes      # upload + measure
npm run bench -- run --max-exp 10 --yes --pay-402 --max-usdc 0.05    # also pay download fees
npm run bench -- topup-ar 0.05                                       # quote only (free)
npm run bench -- run --methods mainnet-free --mainnet --yes-permanent --min-exp 7 --max-exp 7 \
  --pay-ar --max-ar 0.15                                             # dry run: shortfall in AR, wallet AR
npm run bench -- report bench-results/2026-12-01T17-53-13-867Z/results.json
```

### Single-proof tools (mainnet)

| Step | Command | What it does |
|---|---|---|
| 1 | `npm run prepare-proofs` | Offline: compresses each `uncompressed-ballots/*.bin`, splits it, writes `out/<proofId>/{chunk-<i>.bin,index.json}`, and checks the round trip. |
| 2 | `npm run whoami` | Prints the Arweave address of the key in `.env`. |
| 3 | `npm run upload` | Uploads chunks, then the index, to **mainnet** (free tier only unless `--allow-paid`; add `--pay-ar --max-ar <cap>` to buy missing credits with AR). It can be resumed; tx ids go to `out/<proofId>/upload.json`. |
| 4 | `npm run status` | Turbo status per tx; `FINALIZED` = permanent on Arweave. |
| 5 | `npm run fetch -- <indexTxId> [outDir]` | Downloads, verifies every hash and restores to `post-processing/<proofId>/`. `GATEWAY_URL` overrides `https://arweave.net`. |

### Other payment and test tools

| Command | What it does |
|---|---|
| `npm run sol-devnet -- whoami \| topup <SOL> [--yes] \| upload [dir] \| status <tx> \| fetch <tx> [dir]` | Test service paid with devnet SOL (one batch upload). |
| `npm run turbo-ar -- quote <AR> \| topup <AR> --yes` | Buy mainnet Turbo credits with real AR. |
| `npm run ar-l1 -- quote [dir] \| upload [dir] --yes` | Native Arweave L1 transactions paid in real AR. |
| `npm run arlocal-test` | Upload and restore against a local ArLocal node (`sudo docker run --rm -p 1984:1984 textury/arlocal`). |
| `npm test` | Offline self-test: compress/split/restore, tamper detection, batch format, prediction and projection maths, UI input validation. |

Measured prices for each payment option are in [`payment-options.md`](payment-options.md).

## 7. Metrics reference

The UI and `report.md` / `report.html` show the same data. The UI uses friendly column names; the
reports use short ones (in brackets).

### Upload (one row per method and size)

| Column | Unit | How it is measured | Why it matters |
|---|---|---|---|
| Proofs (`proofs`) | count | 2^N proofs, each stored separately. | Election size being simulated. |
| Uploads (`items`) | count | Signed data items: chunks plus one index per proof (≈ 3 per proof). | Requests a gateway must serve; per-item fees. |
| Data sent (`wire MB`) | MB (10⁶ B) | Size of the signed items including headers and tags. | What you pay for. |
| `hdr %` | % | Header/tag overhead over the payload (≈ 1.2%). | Cost of tagging. |
| Upload time (`upload ms`) | s | Wall time from the first to the last upload accepted. | Time to publish an election. |
| `up MB/s`, `items/s` | rate | Data sent ÷ upload time; items ÷ upload time. | Throughput, used for the projection. |
| `item p50/p95 ms` | ms | Median / 95th-percentile time of one upload request. | Service latency. |
| Rate-limit retries (`retries`) | count | Uploads retried after HTTP 429/5xx, with exponential backoff. | How hard the service pushed back. |
| Downloadable after (`last avail ms`) | ms | Time from the end of the upload until the newest item can be downloaded. | How soon voters can fetch. |
| `confirmed ms` | ms | Until Turbo reports the item `CONFIRMED`. Test items never reach `FINALIZED`. | Service pipeline speed. |
| Cost (`charged winc`) | credits | Credits actually charged (balance before minus after). | Real cost. |
| vs predicted | % | Charged vs the pre-run prediction. Measured within 0.02%. | Lets you trust `predict`. |
| Devnet SOL / USD | SOL / $ | Credits converted at the run's exchange rates. | Same cost in money terms. |
| Parallel | count | Concurrent uploads used for this size. | Context for the timings. |
| AR paid (`arPaid`) | AR | Real AR sent to Turbo during this row (only with `--pay-ar`). | Real mainnet cost. |

### Find my proof by receipt (32 random voters per size)

This is what a voter does after the election: search by publisher + election id + nullifier, then
download and restore their own proof.

| Column | Unit | How it is measured |
|---|---|---|
| Searchable after upload (`searchable after ms`) | s | Time from the end of the upload until GraphQL finds the newest proof (polled every 2 s, up to 600 s). |
| Found / Identical | x/32 | Searches that returned exactly the right index item / restored proofs equal to the original, byte for byte. |
| Search (median) (`find p50`) | ms | One GraphQL query. |
| Download (median) (`download p50`) | ms | Index plus chunks, hash-checked and decompressed. |
| Total median / worst 5% (`total p50/p95`) | s | Search plus download: **the voter's waiting time**. |
| Downloaded per voter (`KB per voter`) | KB | Bytes a voter downloads (index + chunks). |
| **Wrong receipt** (`… → none` columns) | ✓/✗ | Three extra searches that must each find **nothing**: an **unknown nullifier**, the right nullifier with the **wrong election id**, and the right nullifier and election with the **wrong publisher** (a random address). ✓ shows one voter can't pull up another voter's proof by mistake, and items uploaded by any other wallet under the same tags are never returned. |

The wrong-publisher check proves the owner filter works. A full spoofing test, where a second
wallet really uploads a fake proof under the same tags, would cost an upload and isn't run; the
owner filter is what would block it.

### Per voter

Each successful row divided by its number of voters:

| Column | Meaning |
|---|---|
| Uploads per voter | Items per proof (3 for a ~120 KB proof: 2 chunks + index). |
| Data per voter | Signed KB per proof (≈ 120 KB). |
| Upload time per voter | Upload time ÷ voters (shrinks with parallelism). |
| Test credits per voter | Credits charged ÷ voters. |
| Mainnet USD / AR per voter | What the **same items** would cost if paid on mainnet Turbo at this run's prices (perByte · bytes + perItem · items), ignoring the free tier. ≈ $0.0053 ≈ 0.0023 AR per voter on 2026-12-01. |

### Election-scale projection (extrapolated, not measured)

For 10,000, 100,000 and 1,000,000 voters:

| Column | How it is extrapolated |
|---|---|
| Data | Data per voter × voters. |
| Mainnet USD / AR | Mainnet price per voter × voters. |
| Upload time | Items ÷ the items/s measured on the largest successful size, at its concurrency. More parallelism or a production service would be faster. |
| Full restore time | Data ÷ the read speed of the largest size whose restore was **complete** (sizes hit by the download fee are skipped). |
| Find my proof (median) | The measured median of the largest size. A voter searches for one item and downloads ~120 KB, so it doesn't grow with the election size. |

The "based on" line names the rows used. It's a model; treat it as an order of magnitude.

### Full restore

Downloads **every** proof of the size and compares it with the original.

| Column | Meaning |
|---|---|
| Time / Speed | Wall time and MB/s for all proofs. |
| Byte-identical | Proofs restored exactly. Below the total usually means the gateway's download fee (see Note). |
| Tamper rejected | A flipped byte in one chunk is rejected by the hash check. It must always be ✓. |
| x402 paid | Test USDC paid for this size, if paying was enabled. |
| Peak memory | Highest resident memory of the bench process during the row. |
| Note | For example "264/512 proofs: payment required (gateway download limit, HTTP 402)". On mainnet: "payment asked by <gateway> (…); switched gateway N×" when reads moved to another gateway. |

The report's "Measured runs" table also has `1 proof p50 ms` (time to restore one proof by its
index id) and `Range` (whether the gateway supports partial downloads).

### Mainnet tables (read-only, free)

- **Find the stored proof by receipt:** the same search plus download for the proof stored on
  mainnet on 2026-11-30, on arweave.net, turbo-gateway.com and ardrive.net. First and repeat
  times show the gateway's cache. The wrong-receipt checks run here too.
- **Download the stored proof by id:** download speed without the search, and partial-download
  support.

These two tables compare gateways, so each row stays on its own gateway: if one asks for payment,
its row says so ("payment required: asks …") instead of switching.

### Prediction and top-up

- **Prediction** (`bench predict`): items, MB, credits, USD, SOL, AR and estimated times for every
  method and size, using live prices and measured speeds.
- **Top-up:** SOL sent, credits received, network fee and time until the credits appear.
- **Mainnet top-ups with AR:** why (before the run / refill / manual), AR sent, quoted credits,
  credits before and after, time until credited, Arweave transfer id; plus "spent X of the cap".

## 8. Reading a run: a worked example

Run `2026-12-01T17-53-13-867Z`: `dev-chunked`, 2^3 … 2^10 proofs, home connection.

**Upload**

| Proofs | Uploads | Data sent | Upload time | Retries | Cost | vs predicted |
|---:|---:|---:|---:|---:|---:|---:|
| 8 | 24 | 0.96 MB | 1.8 s | 0 | 11.9 B credits | 0.00 % |
| 128 | 384 | 15.4 MB | 64 s | 172 | 191.7 B | −0.01 % |
| 1,024 | 3,072 | 128.7 MB | 5 min 6 s | 814 | 1.598 T | −0.01 % |
| **Total** | 6,120 | 255.1 MB | 11 min 6 s | | **3.168 T ≈ 0.154 devnet SOL** | |

*Reading it:* cost is exactly as predicted. Time grows a little faster than the proof count,
because the test service rate-limits (the retries), so from 2^10 on only 4 uploads run at once.

**Find my proof by receipt**

| Proofs | Searchable after | Found | Search | Download | Total median |
|---:|---:|---:|---:|---:|---:|
| 8 | 1.3 s | 8/8 | 76 ms | 916 ms | 1.00 s |
| 1,024 | 1.9 s | 32/32 | 89 ms | 951 ms | 1.05 s |

*Reading it:* a voter finds and restores their proof in about one second, whatever the
election size, and a proof is searchable about 2 s after upload. Searching is cheap; the
download (3 requests) dominates.

**Full restore:** byte-identical up to 2^8. At 2^9 and 2^10 the test gateway started asking for
its download fee, which hadn't been enabled (248/512 and 232/1,024 restored). Tamper detection was
✓ at every size.

**Projection** (from the same run): 1,000,000 voters ≈ 126 GB ≈ $5,555 ≈ 2,400 AR on mainnet,
about 3.5 days to upload at the test service's measured rate with 4 parallel uploads, and still
~1 s for a voter to find their proof.

## 9. Costs and limits

| What | Limit or price | Notes |
|---|---|---|
| Mainnet free tier | ≤ 105 KiB per item, 10 MiB per wallet **and** per IP in total | ≈ 90 proofs. Chunking fits the per-item limit; it doesn't get around the total. |
| Mainnet paid | ≈ $44 per GiB, once, permanent | ≈ $0.005 per proof. |
| Mainnet paid in AR | ≈ 0.0023 AR per proof (at the time of writing) + 10% margin per top-up, + the Arweave transfer fee | `--pay-ar` / `topup-ar`. Credits appear only after the transfer confirms. A 2^7 run beyond the free tier is ≈ 0.11 AR. |
| Native Arweave L1 | ≈ 0.0033 AR per proof | Rounds up to 256 KiB per transaction. |
| Mainnet gateway download fee | Not seen so far; would be x402 (USDC) | Never paid: the tool switches to another mainnet gateway and records the ask. |
| Test service free tier | 5 MiB per item, 100 MiB in total | Used up after the first runs. |
| Test service paid | devnet SOL (free from a faucet) | ≈ 0.15 SOL for 2^3–2^10. |
| Test service rate limit | HTTP 429 under heavy parallel upload | The bench retries with backoff and caps parallelism at 4 from 2^10. |
| Test service item size | Very large single items are refused (HTTP 413) | Why `dev-batch` failed at 2^10. |
| Test gateway download fee | After ~30 MB per IP, or for single downloads over a few MB: HTTP 402 asking ≈ 0.10 test USDC per GB | Pay it with `--pay-402 --max-usdc` or the UI toggle. A 2^3–2^10 run costs ≤ ~0.025 test USDC. |
| Test gateway search expiry | Unmined test items vanish from `ar-io.dev` GraphQL after some hours | They still download by id. Mainnet is unaffected. |

Prices come from Turbo at run time and are saved in each `results.json` (`pricing`).

## 10. Output files

Each run writes `bench-results/<start time>/`, which is git-ignored:

| File | Content |
|---|---|
| `results.json` | Everything: `meta` (start/end, command, machine, notes, addresses, x402 spend), `pricing`, `predict` (the plan), `runs` (one object per method and size with every metric above), `reads` and `lookups` (mainnet). Schema `voter-stark-bench/v1`. |
| `results.csv` | All report tables in one CSV, one block per table, for spreadsheets. |
| `report.md` | All tables as Markdown. |
| `report.html` | Self-contained report (light/dark); the full JSON is embedded for re-import. |
| `receipts.csv` | One line per stored proof: `method,exp,electionId,nullifier,publisher,indexTxId,gateway`. This is the receipt a voter holds, plus the index id. |

Old runs get the per-voter and projection tables with `npm run bench -- report <results.json>`.
`receipts.csv` can't be rebuilt for runs made before 2026-12-02.

**Index format** (`voter-stark-chunks/v1`), the JSON stored as the index item:

```json
{
  "format": "voter-stark-chunks/v1",
  "proofId": "<nullifier>",
  "compression": "zstd",
  "originalSize": 122410,  "originalSha256": "…",
  "compressedSize": 115605, "compressedSha256": "…",
  "chunkCount": 2,
  "chunks": [{ "index": 0, "size": 57803, "sha256": "…", "txId": "…" }]
}
```

Tags on every item: `App-Name: voter-stark`, `Format`, `Proof-Id` (nullifier), `Type`
(`proof-chunk` / `proof-index`) and, in the bench, `Election-Id`. Chunks also carry
`Chunk-Index`, `Chunk-Count`, `Chunk-Sha256` and `Content-Encoding-Custom: zstd`. The index also
carries `Original-Sha256`.

## 11. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "payment required (gateway download limit, HTTP 402)" in restore notes | `ar-io.dev`'s download fee. Either accept it (the find-by-receipt numbers are unaffected) or pay it: set up `EVM_PRIVATE_KEY` and test USDC, then tick the x402 box or add `--pay-402 --max-usdc 0.05`. |
| Many "rate-limit retries", slow uploads | HTTP 429 from the test service. That's normal; the bench backs off. Lower **Parallel uploads** if it gets worse. |
| `dev-batch` error at large sizes (413) | One item is too large for the test service. Use `dev-chunked`, which is the use case anyway. |
| "no mainnet proof configured" | `local.config.json` is missing or incomplete; see section 3. Only the mainnet read checks need it. |
| Find a proof: "no proof found" on the test service | Test uploads are never mined, so `ar-io.dev` stops returning them from search after some hours. Search right after a run, or use mainnet. Downloading by index id still works. |
| "not enough Turbo dev credits for this plan" | Top up in the Wallets tab, or run `npm run bench -- topup 0.3 --yes`. Free devnet SOL is at faucet.solana.com. |
| "mainnet plan needs ≈ X AR of credits beyond the free tier" | The free tier is used up for this plan. Add `--pay-ar --max-ar <cap>` (UI: tick "Pay with the Arweave wallet"), or top up first with `topup-ar <AR> --yes`. |
| "not enough AR in the Arweave wallet" | Send AR to the address shown in Wallets (from an exchange or another wallet), wait for it to confirm, then dry-run again. |
| "… above --max-ar" / "would exceed the cap" | The run would need more AR than the cap. Raise the cap yourself or pick smaller sizes. |
| "sent but not credited within …" | The AR transfer was sent but Turbo hadn't credited it in time (slow confirmation). It's counted as spent; check the credits in Wallets a bit later; they normally arrive. `AR_TOPUP_TIMEOUT_S` sets the wait. |
| "not enough Turbo credits for this upload" | Turbo refused a mainnet item and AR paying wasn't enabled. Top up or add `--pay-ar --max-ar`. |
| "no Arweave key" / ".env is missing: …" | Set the key in **Wallets & credits → Wallets setup** (import the Arweave key file, or paste the Solana/EVM key), or fill in `.env` by hand (layout in `.env.example`). |
| "not an Arweave key file" | The picked file isn't an Arweave wallet key (a JSON file with `"kty": "RSA"` and the fields `n`, `e`, `d`, `p`, `q`, `dp`, `dq`, `qi`). Export the key file from your wallet app again. |
| A key saved in the UI is ignored ("from environment") | The same variable is set in your shell or system environment, and that wins. Unset it, or save it there. |
| The launcher window closes or the browser doesn't open | Run `arweave-test ui` (Windows: `arweave-test.cmd ui`) in a terminal to see the error, then open http://localhost:8787 yourself. |
| x402 toggle greyed out | `EVM_PRIVATE_KEY` isn't set or isn't `0x` + 64 hex. Keys saved in the UI work at once; after editing `.env` by hand, restart the UI. |
| `EADDRINUSE 127.0.0.1:8787` | A UI is already running. Use it, stop it, or start another on `UI_PORT=8788 npm run ui`. |
| Node crashes when started from an editor terminal | Editor-injected `LD_PRELOAD` addons. The UI strips it for its child processes; for the CLI, run `env -u LD_PRELOAD npm run bench -- …`. |
| "bigint: Failed to load bindings, pure JS will be used" | Harmless warning from a dependency. |
| A run seems stuck | Big sizes take time: 2^10 is ~5 min of upload plus ~8 min of restore. The console shows progress; **■ Stop** ends it cleanly. |
| "run the dry run again and confirm its cost" | A form field changed after the dry run, or 15 minutes passed. Press **Dry run** again. |
| "N proofs needed, but the proofs folder has M" | You chose your own proofs, and the size needs more files than the folder holds. Import more (Run tab → **Proofs**), lower the max size, or choose **Generated random proofs**. |
| "a different file with this name is already in the folder" | Two proofs with the same file name but different contents. Rename one, or remove the old one first. |
| `npm test` fails | Run it with Node ≥ 24 (`node --version`). |

## 12. Safety and privacy

- **Mainnet is permanent and public.** Anything uploaded there can never be deleted. The benchmark
  only uploads to the test service unless you pass `--mainnet --yes-permanent` (or tick
  "permanent" in the UI).
- **Keys stay in `.env`** in your data folder, whether you save them in the UI or by hand. It's
  git-ignored. On Linux the UI writes it as mode 600 (owner only). On Windows only your user folder
  protects it. The scripts never print keys, and the UI never sends them back to the page: the key
  endpoints accept requests from this computer only and reply with public addresses and "set / not
  set" only. Use separate test-only accounts for devnet SOL and test USDC.
- **The UI is local only.** It listens on 127.0.0.1 and refuses other hostnames and cross-site
  requests. Spending actions need a fresh dry run and an explicit confirmation.
- **Spending is opt-in.** Every command that spends or publishes needs an explicit flag (see the
  flags table in section 6). x402 payments are capped and only go to the expected test network
  and token. AR payments are capped per run (UI: ≤ 1 AR), check the wallet balance first, and are
  only sent to Turbo's mainnet payment service through the Turbo SDK.
- **Run notes are yours.** Only what you type is stored; nothing is fingerprinted.

## 13. FAQ

**Why not bundle all proofs into one upload?** A voter must be able to find and download *their*
proof alone, quickly and cheaply. One item per proof (plus its chunks) keeps each lookup to
~120 KB and ~1 s.

**Why chunks of 100,000 bytes?** That size fits Turbo's free per-item limit (105 KiB) with
headroom, and a proof (~115 KB after zstd) becomes 2 chunks.

**Why does compression only save ~5%?** STARK proofs are mostly hashes and random field
elements, which don't compress. zstd -19 was the best of the compressors tested.

**Can someone plant a fake proof under my nullifier?** They can upload items with the same
tags, but the search filters by the publisher's address, so their items are never returned. The
"wrong publisher → none" check confirms the filter works.

**Do test results carry over to mainnet?** Sizes, item counts and prices do: the mainnet price
model is applied to the same items. Upload speed and search latency depend on the service and
gateway; the mainnet read tables show real mainnet gateway timings for comparison.

**What license do the downloads have?** The source code is MIT. A release package bundles third-party code,
including one GPL-3.0 library, so the package as a whole is GPL-3.0. Its full source is attached to the same release
(`…-source.tar.gz`). `COPYING.md` in the package explains this, and `app/THIRD_PARTY_LICENSES.txt` lists every
third-party license. You can use the tool freely either way. GPL-3.0 only matters if you redistribute the package
itself: then you must pass on the source too.

**Why can't devnet SOL pay for mainnet?** Turbo's test service and mainnet have separate credit
ledgers; devnet SOL is free test money and only buys test credits. Mainnet needs real value: here,
AR from the Arweave wallet you already use for uploads.

**Why doesn't AR pay gateway download fees?** Gateway fees use x402, which settles in USDC on an
EVM network, not in AR. Since mainnet data is served by many gateways, the tool simply reads from
another one and records which gateway asked and how much.

**How do I get back a proof I uploaded myself?** Keep the index id (`out/<proofId>/upload.json`
or `receipts.csv`) and use `npm run fetch -- <indexTxId>`, or search by its tags in the Find tab.
