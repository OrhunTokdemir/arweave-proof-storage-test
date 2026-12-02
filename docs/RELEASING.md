# Releasing

Releases are GitHub **pre-releases**, built and published by `.github/workflows/release.yml` when a
tag `v<version>` is pushed. Nobody uploads files by hand.

## What runs where

| Workflow | When | What it does |
|---|---|---|
| `ci.yml` | every push to `main`, every pull request, or by hand | `npm test` (unit + CLI tests), `npm run build`, then the CLI tests again against the bundle, on Ubuntu and Windows. No secrets, nothing paid, no uploads. |
| `release.yml` | a pushed `v*` tag (or by hand, without publishing) | 1. tests on Ubuntu and Windows; 2. builds the Linux `.tar.gz` and `.deb`; 3. installs the `.deb` with apt and runs the CLI tests in `ubuntu:26.04` and `ubuntu:26.10` containers, and checks the portable `.tar.gz` keeps its data in `./data`; 4. builds the Windows `.zip` and tests it with its own `node.exe`; 5. publishes a **pre-release** with the three files and `SHA256SUMS.txt`, with notes generated from the commits. |

The release job fails, and nothing is published, if the tag doesn't equal `v` + the `version` in
`package.json`, or if any test fails.

## Making a release

1. Update `"version"` in `package.json` (for example `0.2.0`), run `npm install --package-lock-only`
   so the lock file matches, and commit.
2. Build and test everything locally (optional, but it's what CI does), in one command:

   ```bash
   npm run release:local                    # npm ci, tests, bundle, packages, source archive, SHA256SUMS.txt
   npm run release:local -- --no-install    # same, reusing node_modules
   npm run release:local -- --no-pdf        # allowed without Chrome/Edge (no USER_GUIDE.pdf)
   ```

   `scripts/release-local.mjs` stops at the first failing step and names it. It tests the extracted package with
   its own bundled Node, prints an `npm audit` summary, and lists the files in `dist/`. On Linux it builds the
   tar.gz, the .deb (needs `dpkg-deb`) and the Windows zip (needs `unzip` and `zip`); on Windows, the zip. Single
   steps: `npm test`, `npm run build`, `CLI_APP=dist/app npm run test:release`, `npm run package:linux`,
   `npm run package:win`, `npm run source`.

   The build prints the user guide to PDF with headless Chrome, Chromium or Edge (found on `PATH`, or set
   `CHROME=<path>`). Without one it writes only the HTML guide and warns. The release workflow sets
   `REQUIRE_PDF=1`, which turns that warning into an error, so published packages always have the PDF.

3. Push the commit, then the tag:

   ```bash
   git push origin main
   git tag v0.2.0
   git push origin v0.2.0
   ```

4. Watch the **Actions** tab. When it's green, the pre-release appears under **Releases**.

To try the whole pipeline without publishing, run **Release** by hand from the Actions tab
("Run workflow"). It builds and tests everything and keeps the packages as workflow artifacts.

**A bad tag:** delete the release and the tag on GitHub (`git push origin :refs/tags/v0.2.0` and
`git tag -d v0.2.0`), fix, and tag again.

## What a package contains

- `app/`: the esbuild bundle (`src/cli/*.mjs`, `src/ui/server.mjs`, shared `src/chunks/`), the UI's
  `public/` files, README, the user guide (`docs/USER_GUIDE.md` and the rendered `docs/USER_GUIDE.html`,
  which the UI serves at `/guide`), `wait-ui.mjs` (used by the launchers), `.env.example`,
  `local.config.example.json`, the license files below, and `node_modules/` holding only the separately
  shipped LGPL module and its dependencies. About 8 MB.
- `USER_GUIDE.pdf`: the user guide, printed by `scripts/render-guide.mjs`.
- **UI launchers you can double-click**, each starting the UI and opening the browser once it answers:
  - `start-ui.cmd` (Windows);
  - `start-ui.sh` and `arweave-test-ui.desktop` (Linux tar.gz);
  - the .deb has `/opt/arweave-test/start-ui.sh` and an app-menu entry, `/usr/share/applications/arweave-test.desktop`.
- `node/`: the official Node.js runtime of the version that built it (checked against nodejs.org's
  `SHASUMS256.txt`), with its LICENSE.
- `arweave-test` (Linux) or `arweave-test.cmd` (Windows): the launcher, which calls `app/src/cli/main.mjs`.
- `portable` (tar.gz and zip) or `installed` (.deb): the marker that decides where the data
  folder is (see the user guide, section 3).

Optional native add-ons (`bufferutil`, `utf-8-validate`, and `bigint-buffer`'s compiled part) aren't shipped;
the code that uses them falls back to pure JS, exactly as when you run from source without building them.

## Dependency advisories

`npm audit` lists many advisories. Most are in wallet-UI packages that `x402-fetch` pulls in (wagmi,
walletconnect, metamask), which never reach the bundle. To see what actually ships, compare the audit list with
`dist/app/third-party.json`. `overrides` in `package.json` pin patched versions of `ws`, `elliptic` and `secp256k1`
within their majors. Remove an override once the dependencies require that version themselves. Don't run
`npm audit fix --force`: it "fixes" by installing much older versions of turbo-sdk, viem and x402-fetch.

## Licensing of release packages

The repository's own code is **MIT** (`LICENSE`). A release package also contains third-party code, and one
bundled dependency, `arweave-stream-tx` (pulled in by `@dha-team/arbundles`), is **GPL-3.0**. So each package
**as a whole is distributed under GPL-3.0**, the standard way to ship a combined work that contains GPL code.
This doesn't change the license of the project's files.

Every package contains:

| File | What |
|---|---|
| `LICENSE` (top level and `app/`) | The GNU GPL v3.0 text: the license of the package as a whole. |
| `COPYING.md` | Plain summary: why GPL-3.0, the project's code stays MIT, where the source is. |
| `app/LICENSE-MIT` | The project's own license. |
| `app/THIRD_PARTY_LICENSES.txt` | Every third-party package (name, version, license, repository) with its full license and NOTICE text. If a package ships no license file, the standard text of its declared license is filled in with the copyright from its package.json. Full Apache-2.0, LGPL-3.0 and GPL-3.0 texts are at the end. |
| `app/third-party.json` | The same list, machine-readable. |
| `app/node_modules/rpc-websockets/` (+ deps) | The **LGPL-3.0** library, shipped unmodified and separately (not bundled) so users can replace it (LGPL §4). |
| `node/LICENSE` | Node.js and its bundled components. |
| `/usr/share/doc/arweave-test/copyright` | (.deb only) the summary, where Debian expects it. |

**Corresponding source (GPL-3.0 §6).** Each release also carries `arweave-test-<version>-source.tar.gz`:
- the tracked repository files at the tag;
- `package-lock.json`;
- `third_party_src/<package>@<version>/`: the exact source files of every bundled package, plus the complete
  separately shipped modules;
- `BUILD.md`.

Attaching it to the same release page satisfies "equivalent access from the same place". Untracked files (`.env`,
`local.config.json`, `tools/`, data) are never in it. Build it locally with `npm run source`. It uses the
committed HEAD and warns about uncommitted changes.

**License guard.** `npm run build` lists every package whose code ends up in the bundle (from esbuild's metafile)
and **fails** on a license outside the allowlist in `scripts/licenses.mjs`, or on a package with no license
information. If a dependency change trips it, read that package's license first. Add it to `ALLOWED` (or to
`OVERRIDES`, for a package whose package.json lacks the field) only if it's compatible with distributing the
package under GPL-3.0. `npm run test:release` (with `CLI_APP=dist/app`) checks the license files of a build.

The vendored canonical texts are in `licenses/` (from Ubuntu's `/usr/share/common-licenses`). This section is a
practical summary, not legal advice.
