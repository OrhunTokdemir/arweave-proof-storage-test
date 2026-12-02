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
2. Check locally (optional, but it's what CI does):

   ```bash
   npm test
   npm run build && CLI_APP=dist/app npm run test:cli
   npm run package:linux        # dist/*.tar.gz and dist/*.deb (needs dpkg-deb)
   npm run package:win          # dist/*.zip (cross-builds from Linux; needs unzip and zip)
   ```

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
  `public/` files, README, user guide, LICENSE, `.env.example`, `local.config.example.json`.
  About 8 MB; no `node_modules`.
- `node/`: the official Node.js runtime of the version that built it (checked against nodejs.org's
  `SHASUMS256.txt`), with its LICENSE.
- `arweave-test` (Linux) or `arweave-test.cmd` (Windows): the launcher, which calls `app/src/cli/main.mjs`.
- `portable` (tar.gz and zip) or `installed` (.deb): the marker that decides where the data
  folder is (see the user guide, section 3).

Optional native speed-ups of some dependencies (`bigint-buffer`, `bufferutil`, `utf-8-validate`) aren't
bundled; those dependencies fall back to pure JS, exactly as when you run from source without building them.
