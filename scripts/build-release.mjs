// Release build.
//   node scripts/build-release.mjs                 bundle the app into dist/app (esbuild; no node_modules needed at run time)
//   node scripts/build-release.mjs package <platform>
//        <platform> = linux-x64 | win-x64. Adds the official Node runtime (checksum-verified against nodejs.org's
//        SHASUMS256.txt), launchers and a `portable` marker, then writes dist/arweave-test-<version>-<platform>.tar.gz
//        (or .zip). On linux-x64 it also writes dist/arweave-test_<version>_amd64.deb when dpkg-deb is available.
//   node scripts/build-release.mjs source
//        GPL-3.0 corresponding source: dist/arweave-test-<version>-source.tar.gz (tracked repo files at HEAD, the exact
//        source files of every bundled npm package, the separately shipped modules, BUILD.md).
//   Env: NODE_DIST_VERSION (default: the Node running this script), DEB_MAINTAINER (default: generic),
//        CHROME / REQUIRE_PDF=1 for the PDF user guide (scripts/render-guide.mjs).
// Each package gets a double-clickable UI starter: start-ui.cmd (Windows), start-ui.sh + arweave-test-ui.desktop
// (Linux tar.gz), and an app-menu entry (the .deb).
// Licensing (see scripts/licenses.mjs and COPYING.md in the output): packages are GPL-3.0 as a whole because they
// contain GPL-3.0 code; the project's own code stays MIT; the build fails on any unexpected third-party license.
import { build } from 'esbuild';
import { inventory, checkLicenses, copySeparateModules, writeLicenseFiles, EXTERNAL_SHIPPED } from './licenses.mjs';
import { renderGuide } from './render-guide.mjs';
import { ensureProofFolder } from '../src/lib/proofdir.mjs';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync, chmodSync, symlinkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(REPO, 'dist');
const APP = join(DIST, 'app');
const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
const VERSION = pkg.version;
// Portable packages: data/uncompressed-ballots/ with its README, so the proofs folder is there right after unpacking.
const proofsFolder = (out, eol) => ensureProofFolder(join(out, 'data', 'uncompressed-ballots'), eol);
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
// Windows PowerShell 5.1 for Expand/Compress-Archive. Drop PSModulePath: when started from a pwsh (7) step it lists
// PowerShell 7's modules, whose Archive module calls .NET Core-only APIs and fails in 5.1. Stop on the first error.
const powershell = (command) => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  sh('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${command}`], { env });
};
const INVENTORY = join(DIST, 'licenses-inventory.json'); // with local package folders + bundled input files; for `source`

async function bundle() {
  rmSync(APP, { recursive: true, force: true });
  const entries = [
    ...readdirSync(join(REPO, 'src/cli')).filter((f) => f.endsWith('.mjs')).map((f) => `src/cli/${f}`),
    'src/ui/server.mjs',
  ];
  const result = await build({
    absWorkingDir: REPO,
    metafile: true,
    entryPoints: entries.map((e) => ({ in: e, out: e.replace(/\.mjs$/, '') })),
    outdir: APP,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true, // shared code goes into chunks next to the entries (same folder depth is kept for entries)
    chunkNames: 'src/chunks/[name]-[hash]',
    format: 'esm',
    platform: 'node',
    target: 'node24',
    minify: false,
    legalComments: 'none', // full license texts go to THIRD_PARTY_LICENSES.txt instead
    logLevel: 'warning',
    // Optional native speed-ups; every dependency that uses them falls back to pure JS when they are missing.
    // EXTERNAL_SHIPPED (LGPL) is not bundled: it is copied into app/node_modules below, unmodified and replaceable.
    // (bigint-buffer is bundled: it is a static import and loads its native add-on only inside a try/catch.)
    external: ['bufferutil', 'utf-8-validate', 'pino-pretty', 'encoding', ...EXTERNAL_SHIPPED],
    // CommonJS dependencies inside an ESM bundle need require/__dirname.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path';\n"
        + 'const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);',
    },
  });
  cpSync(join(REPO, 'src/ui/public'), join(APP, 'src/ui/public'), { recursive: true });
  for (const f of ['README.md', '.env.example', 'local.config.example.json']) cpSync(join(REPO, f), join(APP, f));
  const pkgs = inventory(REPO, result.metafile);
  checkLicenses(pkgs);
  copySeparateModules(REPO, APP, pkgs);
  writeLicenseFiles({ repo: REPO, app: APP, pkgs, licensesDir: join(REPO, 'licenses'), version: VERSION });
  writeFileSync(INVENTORY, JSON.stringify(pkgs.map((p) => ({ ...p, modes: [...p.modes], dirs: Object.fromEntries([...p.dirs].map(([d, s]) => [d, [...s]])), shipDirs: [...p.shipDirs] })), null, 1));
  const counts = {};
  for (const p of pkgs) counts[p.license] = (counts[p.license] ?? 0) + 1;
  console.log(`licenses ok: ${pkgs.length} third-party packages ${JSON.stringify(counts)}`);
  cpSync(join(REPO, 'docs/USER_GUIDE.md'), join(APP, 'docs/USER_GUIDE.md'));
  renderGuide({ outDir: join(APP, 'docs') }); // USER_GUIDE.html (+ .pdf; packages move the PDF to their top level)
  writeFileSync(join(APP, 'wait-ui.mjs'), WAIT_UI);
  writeFileSync(join(APP, 'package.json'), JSON.stringify({ name: pkg.name, version: VERSION, type: 'module', private: true }, null, 2) + '\n');
  console.log(`bundled ${entries.length} entries into ${APP}`);
}

/** Download a nodejs.org file into dist/cache and check it against SHASUMS256.txt. */
async function nodeDist(file, ver) {
  const cache = join(DIST, 'cache');
  mkdirSync(cache, { recursive: true });
  const base = `https://nodejs.org/dist/v${ver}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const want = sums.split('\n').find((l) => l.endsWith(`  ${file}`))?.split(' ')[0];
  if (!want) throw new Error(`${file} not listed in ${base}/SHASUMS256.txt`);
  const path = join(cache, file);
  let buf = existsSync(path) ? readFileSync(path) : null;
  if (!buf || createHash('sha256').update(buf).digest('hex') !== want) {
    const r = await fetch(`${base}/${file}`);
    if (!r.ok) throw new Error(`${base}/${file}: HTTP ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
    writeFileSync(path, buf);
  }
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== want) throw new Error(`checksum mismatch for ${file}: ${got} != ${want}`);
  console.log(`node runtime ${file} sha256 ok`);
  return path;
}

const LAUNCH_SH = `#!/bin/sh
# arweave-test launcher: runs the bundled Node with the app's command dispatcher.
DIR=$(dirname "$(readlink -f "$0")")
exec "$DIR/node/bin/node" --disable-warning=DEP0040 "$DIR/app/src/cli/main.mjs" "$@"
`;
const LAUNCH_CMD = '@echo off\r\nrem arweave-test launcher: runs the bundled Node with the app\'s command dispatcher.\r\n"%~dp0node\\node.exe" --disable-warning=DEP0040 "%~dp0app\\src\\cli\\main.mjs" %*\r\n';

// Waits until the UI answers on 127.0.0.1:<port>, then opens it in the default browser (exit 0); gives up after
// 60 s (exit 1). Used by start-ui.*, so neither launcher needs shell tricks to wait.
const WAIT_UI = `// Used by start-ui.sh / start-ui.cmd: opens the web UI in the browser once it answers (gives up after 60 s).
import { spawn } from 'node:child_process';
const port = Number(process.argv[2] || process.env.UI_PORT || 8787);
const url = \`http://localhost:\${port}/\`;
const until = Date.now() + 60_000;
while (Date.now() < until) {
  try {
    await fetch(\`http://127.0.0.1:\${port}/\`, { signal: AbortSignal.timeout(2000) });
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const c = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    c.on('error', () => console.log(\`Open \${url} in your browser.\`));
    c.unref();
    process.exit(0);
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 400));
}
process.exit(1);
`;

// Linux: double-click (or run) to start the UI and open it in the browser; closing the terminal stops it.
const START_SH = `#!/bin/sh
# Starts the arweave-test web UI and opens it in your browser. Close this window (or press Ctrl+C) to stop it.
DIR=$(dirname "$(readlink -f "$0")")
PORT=\${UI_PORT:-8787}
export UI_PORT="$PORT"
"$DIR/arweave-test" ui &
PID=$!
trap 'kill $PID 2>/dev/null' INT TERM HUP EXIT
echo "Starting the web UI on http://localhost:$PORT ... close this window to stop it."
"$DIR/node/bin/node" "$DIR/app/wait-ui.mjs" "$PORT" &
wait $PID
CODE=$?
if [ "$CODE" -ne 0 ] && [ -t 0 ]; then echo "The UI stopped (exit $CODE). Press Enter to close."; read _; fi
exit $CODE
`;

// Linux tar.gz: a launcher icon for file managers (%k = this file, so it works wherever the folder is extracted).
// Exec follows the Desktop Entry quoting rules (checked with desktop-file-validate): in the file it reads
//   Exec=sh -c "exec \\"\\$(dirname \\"\\$1\\")/start-ui.sh\\"" sh %k
const DESKTOP_PORTABLE = `[Desktop Entry]
Type=Application
Name=arweave-test UI
Comment=Start the proof storage bench web UI and open it in the browser
Exec=sh -c "exec \\\\\"\\\\\$(dirname \\\\\"\\\\\$1\\\\\")/start-ui.sh\\\\\"" sh %k
Terminal=true
Categories=Utility;
`;

// .deb: an app-menu entry.
const DESKTOP_DEB = `[Desktop Entry]
Type=Application
Name=arweave-test UI
Comment=Start the proof storage bench web UI and open it in the browser
Exec=/opt/arweave-test/start-ui.sh
Terminal=true
Categories=Utility;
`;

// Windows: double-click in Explorer. The UI runs in this window; a helper opens the browser once it answers.
const START_CMD = [
  '@echo off',
  'rem Starts the arweave-test web UI and opens it in your browser. Close this window to stop it.',
  'title arweave-test UI',
  'if "%UI_PORT%"=="" set UI_PORT=8787',
  'start "" /b "%~dp0node\\node.exe" "%~dp0app\\wait-ui.mjs" %UI_PORT%',
  'echo Starting the web UI on http://localhost:%UI_PORT% ... close this window to stop it.',
  'call "%~dp0arweave-test.cmd" ui',
  'if errorlevel 1 pause',
  '',
].join('\r\n');

async function packageFor(platform) {
  if (!existsSync(join(APP, 'src/cli/main.mjs'))) await bundle();
  const ver = (process.env.NODE_DIST_VERSION ?? process.versions.node).replace(/^v/, '');
  const name = `arweave-test-${VERSION}-${platform}`;
  const out = join(DIST, name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(APP, join(out, 'app'), { recursive: true });
  cpSync(join(APP, 'LICENSE'), join(out, 'LICENSE'));
  cpSync(join(APP, 'COPYING.md'), join(out, 'COPYING.md'));
  const pdf = join(out, 'app', 'docs', 'USER_GUIDE.pdf');
  if (existsSync(pdf)) { cpSync(pdf, join(out, 'USER_GUIDE.pdf')); rmSync(pdf); }
  else if (process.env.REQUIRE_PDF === '1') throw new Error('REQUIRE_PDF=1 but dist/app has no USER_GUIDE.pdf: rebuild with Chrome available');
  else console.log('warning: no USER_GUIDE.pdf in dist/app (no Chrome at build time); the package ships only the HTML guide');
  const tmp = join(DIST, 'cache', `extract-${platform}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });

  if (platform === 'linux-x64') {
    const file = `node-v${ver}-linux-x64.tar.xz`;
    sh('tar', ['-xJf', await nodeDist(file, ver), '-C', tmp]);
    const src = join(tmp, file.replace('.tar.xz', ''));
    mkdirSync(join(out, 'node/bin'), { recursive: true });
    cpSync(join(src, 'bin/node'), join(out, 'node/bin/node'));
    cpSync(join(src, 'LICENSE'), join(out, 'node/LICENSE'));
    writeFileSync(join(out, 'arweave-test'), LAUNCH_SH);
    chmodSync(join(out, 'arweave-test'), 0o755);
    writeFileSync(join(out, 'start-ui.sh'), START_SH);
    chmodSync(join(out, 'start-ui.sh'), 0o755);
    writeFileSync(join(out, 'arweave-test-ui.desktop'), DESKTOP_PORTABLE);
    chmodSync(join(out, 'arweave-test-ui.desktop'), 0o755);
    chmodSync(join(out, 'node/bin/node'), 0o755);
    writeFileSync(join(out, 'portable'), 'Data lives in ./data next to this file. Delete this file to use ~/arweave-test instead.\n');
    proofsFolder(out, '\n');
    sh('tar', ['-czf', join(DIST, `${name}.tar.gz`), '-C', DIST, name]);
    console.log(`wrote dist/${name}.tar.gz`);
    deb(out);
  } else if (platform === 'win-x64') {
    const file = `node-v${ver}-win-x64.zip`;
    const zipFile = await nodeDist(file, ver);
    // Not `tar`: on GitHub's Windows runners Git's GNU tar may come first in PATH, and it can't read zip.
    if (process.platform === 'win32') powershell(`Expand-Archive -LiteralPath '${zipFile}' -DestinationPath '${tmp}' -Force`);
    else sh('unzip', ['-q', zipFile, '-d', tmp]);
    const src = join(tmp, file.replace('.zip', ''));
    if (!existsSync(join(src, 'node.exe'))) throw new Error(`extracting ${file} did not produce ${join(src, 'node.exe')}`);
    mkdirSync(join(out, 'node'), { recursive: true });
    cpSync(join(src, 'node.exe'), join(out, 'node/node.exe'));
    cpSync(join(src, 'LICENSE'), join(out, 'node/LICENSE'));
    writeFileSync(join(out, 'arweave-test.cmd'), LAUNCH_CMD);
    writeFileSync(join(out, 'start-ui.cmd'), START_CMD);
    writeFileSync(join(out, 'portable'), 'Data lives in .\\data next to this file. Delete this file to use %USERPROFILE%\\arweave-test instead.\r\n');
    proofsFolder(out, '\r\n');
    const zip = join(DIST, `${name}.zip`);
    rmSync(zip, { force: true });
    if (process.platform === 'win32') powershell(`Compress-Archive -LiteralPath '${out}' -DestinationPath '${zip}'`);
    else sh('zip', ['-qr', zip, name], { cwd: DIST });
    console.log(`wrote dist/${name}.zip`);
  } else {
    throw new Error(`unknown platform ${platform}; use linux-x64 or win-x64`);
  }
  rmSync(tmp, { recursive: true, force: true });
}

/** .deb: /opt/arweave-test (read-only, `installed` marker → data in ~/arweave-test) + /usr/bin/arweave-test. */
function deb(portableDir) {
  try { execFileSync('dpkg-deb', ['--version'], { stdio: 'ignore' }); } catch { console.log('dpkg-deb not found: skipping .deb'); return; }
  const root = join(DIST, 'deb-root');
  rmSync(root, { recursive: true, force: true });
  const opt = join(root, 'opt/arweave-test');
  mkdirSync(dirname(opt), { recursive: true });
  cpSync(portableDir, opt, { recursive: true });
  rmSync(join(opt, 'portable'));
  rmSync(join(opt, 'data'), { recursive: true, force: true }); // installed: data (and the proofs folder) live in ~/arweave-test
  rmSync(join(opt, 'arweave-test-ui.desktop')); // the .deb has an app-menu entry instead
  mkdirSync(join(root, 'usr/share/applications'), { recursive: true });
  writeFileSync(join(root, 'usr/share/applications/arweave-test.desktop'), DESKTOP_DEB);
  writeFileSync(join(opt, 'installed'), 'Installed from the .deb: data lives in ~/arweave-test (ARWEAVE_TEST_HOME overrides).\n');
  mkdirSync(join(root, 'usr/bin'), { recursive: true });
  symlinkSync('/opt/arweave-test/arweave-test', join(root, 'usr/bin/arweave-test'));
  // Debian puts each package's licensing at /usr/share/doc/<package>/copyright.
  const doc = join(root, 'usr/share/doc/arweave-test');
  mkdirSync(doc, { recursive: true });
  writeFileSync(join(doc, 'copyright'), `${readFileSync(join(opt, 'COPYING.md'), 'utf8')}\nFiles in /opt/arweave-test: LICENSE (GPL-3.0), app/LICENSE-MIT, app/THIRD_PARTY_LICENSES.txt, node/LICENSE.\n`);
  mkdirSync(join(root, 'DEBIAN'));
  const sizeKb = Math.ceil(Number(execFileSync('du', ['-sk', opt]).toString().split('\t')[0]));
  writeFileSync(join(root, 'DEBIAN/control'), [
    'Package: arweave-test',
    `Version: ${VERSION.replace(/^v/, '')}`,
    'Section: utils',
    'Priority: optional',
    'Architecture: amd64',
    `Installed-Size: ${sizeKb}`,
    `Maintainer: ${process.env.DEB_MAINTAINER ?? 'arweave-test maintainers'}`,
    'Description: Store and find zk-STARK ballot proofs on Arweave (benchmark + tools)',
    ' Bundles its own Node.js runtime. Run `arweave-test` for the command list.',
    '',
  ].join('\n'));
  const file = join(DIST, `arweave-test_${VERSION}_amd64.deb`);
  sh('chmod', ['-R', 'u=rwX,go=rX', join(root, 'opt'), join(root, 'usr/share'), join(root, 'DEBIAN')]); // no group/world-writable files, whatever the umask
  sh('chmod', ['755', join(opt, 'arweave-test'), join(opt, 'start-ui.sh'), join(opt, 'node/bin/node')]);
  sh('dpkg-deb', ['--root-owner-group', '--build', root, file]);
  rmSync(root, { recursive: true, force: true });
  console.log(`wrote dist/arweave-test_${VERSION}_amd64.deb`);
}

/** GPL-3.0 corresponding source for the packages built from this checkout. */
async function source() {
  if (!existsSync(INVENTORY)) await bundle();
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: REPO }).toString().trim();
  if (dirty) console.log('warning: uncommitted changes are NOT in the source archive (it uses the committed HEAD)');
  const name = `arweave-test-${VERSION}-source`;
  const stage = join(DIST, 'cache', 'source');
  const out = join(stage, name);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // Tracked files only: never .env, local.config.json, tools/ or data folders.
  const tarball = join(stage, 'head.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', tarball, 'HEAD'], { cwd: REPO });
  sh('tar', ['-xf', tarball, '-C', out]);
  rmSync(tarball);
  const pkgs = JSON.parse(readFileSync(INVENTORY, 'utf8'));
  let files = 0;
  for (const p of pkgs) {
    const dst = join(out, 'third_party_src', `${p.name.replace('/', '__')}@${p.version}`);
    for (const [rel, inputs] of Object.entries(p.dirs)) {
      const src = join(REPO, rel);
      if (p.shipDirs.includes(rel)) { // separately shipped module: the whole package (it is shipped whole)
        cpSync(src, dst, { recursive: true, filter: (f) => !f.slice(src.length).includes('node_modules') });
      }
      if (!inputs.length) continue;
      for (const f of [...new Set([...inputs, 'package.json', ...p.files])]) {
        mkdirSync(dirname(join(dst, f)), { recursive: true });
        cpSync(join(src, ...f.split('/')), join(dst, ...f.split('/')));
        files++;
      }
    }
  }
  writeFileSync(join(out, 'BUILD.md'), `# Building arweave-test ${VERSION} from source

This archive is the complete corresponding source of the arweave-test ${VERSION} release packages (GPL-3.0, see
COPYING.md inside a package).

- Project source: everything outside \`third_party_src/\` (MIT, see LICENSE).
- \`third_party_src/<package>@<version>/\`: the exact source files of each third-party package that the release
  bundles (as used by the build), plus its package.json and license files; separately shipped modules are complete.
- \`package-lock.json\` pins every dependency version.

Rebuild (Node.js 24, as in the release; the official runtime is downloaded and checksum-verified by the script):

    npm ci
    npm run build                 # dist/app
    npm run package:linux         # dist/*.tar.gz, dist/*.deb
    npm run package:win           # dist/*.zip

\`npm ci\` fetches the same versions from the npm registry; the copies under third_party_src/ let you inspect or
modify them without it.
`);
  sh('tar', ['-czf', join(DIST, `${name}.tar.gz`), '-C', stage, name]);
  rmSync(stage, { recursive: true, force: true });
  console.log(`wrote dist/${name}.tar.gz (${pkgs.length} third-party packages, ${files} bundled source files)`);
}

const [step, arg] = process.argv.slice(2);
if (!step || step === 'bundle') await bundle();
else if (step === 'package') await packageFor(arg);
else if (step === 'source') await source();
else throw new Error('usage: node scripts/build-release.mjs [bundle | package <linux-x64|win-x64> | source]');
