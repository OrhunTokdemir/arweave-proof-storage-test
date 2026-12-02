// Build the release packages on this computer, the way the Release workflow does, and test them.
//   npm run release:local                 everything (Linux: tar.gz + .deb + Windows zip; Windows: the zip)
//   npm run release:local -- --no-install skip `npm ci` (reuse node_modules)
//   npm run release:local -- --no-pdf     allow a build without USER_GUIDE.pdf (no Chrome/Edge found)
// Steps: check tools → npm ci → npm test → build → tests on the bundle → packages → source archive →
// tests inside the extracted package with its own Node → SHA256SUMS.txt → npm audit summary.
// Nothing is uploaded, tagged or pushed; output goes to dist/ (git-ignored).
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from './render-guide.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(REPO, 'dist');
const args = new Set(process.argv.slice(2));
const WIN = process.platform === 'win32';
const version = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
const env = { ...process.env, REQUIRE_PDF: args.has('--no-pdf') ? '0' : '1' };
delete env.LD_PRELOAD; // editor-injected addons crash Node (see the user guide, Troubleshooting)

const t0 = Date.now();
const done = [];
const warnings = [];
let n = 0;

function step(title, cmd, cmdArgs, opts = {}) {
  n += 1;
  console.log(`\n\x1b[1m[${n}] ${title}\x1b[0m\n$ ${[cmd, ...cmdArgs].join(' ')}`);
  const t = Date.now();
  // npm is a .cmd file on Windows, which needs a shell; node itself never does.
  const r = spawnSync(cmd, cmdArgs, { cwd: REPO, env: { ...env, ...opts.env }, stdio: 'inherit', shell: WIN && cmd === 'npm' });
  const secs = ((Date.now() - t) / 1000).toFixed(0);
  if (r.status !== 0) {
    if (opts.optional) { warnings.push(`${title}: exit ${r.status}`); done.push(`⚠ ${title} (${secs} s)`); return false; }
    console.error(`\n\x1b[31m✗ Failed at step ${n}: ${title} (exit ${r.status ?? r.error?.message}).\x1b[0m Scroll up for the error.`);
    process.exit(1);
  }
  done.push(`✓ ${title} (${secs} s)`);
  return true;
}
const has = (cmd) => { try { execFileSync(WIN ? 'where' : 'which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; } };
const node = process.execPath;

// ---- 0. tools
console.log(`arweave-test ${version}: local release build on ${process.platform}, Node ${process.version}`);
if (Number(process.versions.node.split('.')[0]) < 24) { console.error('Node 24 or newer is needed (node --version).'); process.exit(1); }
const chrome = findChrome();
if (!chrome) {
  if (!args.has('--no-pdf')) { console.error('No Chrome, Chromium or Edge found for USER_GUIDE.pdf. Install one, set CHROME=<path>, or run with --no-pdf.'); process.exit(1); }
  warnings.push('no browser: packages are built without USER_GUIDE.pdf');
}
const linuxPkgs = !WIN;
const debOk = linuxPkgs && has('dpkg-deb');
if (linuxPkgs && !debOk) warnings.push('dpkg-deb not found: no .deb (sudo apt install dpkg-dev)');
const winOk = WIN || (has('unzip') && has('zip'));
if (!winOk) warnings.push('unzip/zip not found: no Windows zip (sudo apt install unzip zip)');
console.log(`PDF via: ${chrome ?? '—'}\npackages: ${[linuxPkgs && 'linux tar.gz', debOk && '.deb', winOk && 'windows zip'].filter(Boolean).join(', ')}`);

// ---- 1–5. what CI does
if (!args.has('--no-install')) step('Install exact dependencies (npm ci)', 'npm', ['ci']);
step('Unit and CLI tests', node, ['--test', 'src/test/*.test.mjs']);
step('Bundle the app + user guide (dist/app)', node, ['scripts/build-release.mjs']);
step('CLI and release tests against the bundle', node, ['--test', 'src/test/cli.test.mjs', 'src/test/release.test.mjs'], { env: { CLI_APP: join(DIST, 'app') } });
if (linuxPkgs) step('Linux packages (tar.gz, .deb)', node, ['scripts/build-release.mjs', 'package', 'linux-x64']);
if (winOk) step('Windows package (zip)', node, ['scripts/build-release.mjs', 'package', 'win-x64']);
step('Source archive', node, ['scripts/build-release.mjs', 'source']);

// ---- 6. the package as a user gets it: extracted fresh, tested with its own bundled Node
const check = join(DIST, 'check');
rmSync(check, { recursive: true, force: true });
mkdirSync(check, { recursive: true });
if (WIN) {
  const zip = join(DIST, `arweave-test-${version}-win-x64.zip`);
  // Windows' own bsdtar reads zip (Git's GNU tar, which may come first in PATH, can't).
  step('Extract the Windows zip', join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', check]);
  const pkg = join(check, `arweave-test-${version}-win-x64`);
  step('Tests inside the extracted zip, with its node.exe', join(pkg, 'node', 'node.exe'), ['--test', 'src/test/cli.test.mjs', 'src/test/release.test.mjs'], { env: { CLI_APP: join(pkg, 'app') } });
} else {
  const tgz = join(DIST, `arweave-test-${version}-linux-x64.tar.gz`);
  step('Extract the Linux tar.gz', 'tar', ['-xzf', tgz, '-C', check]);
  const pkg = join(check, `arweave-test-${version}-linux-x64`);
  step('Tests inside the extracted tar.gz, with its own node', join(pkg, 'node', 'bin', 'node'), ['--test', 'src/test/cli.test.mjs', 'src/test/release.test.mjs'], { env: { CLI_APP: join(pkg, 'app') } });
}
rmSync(check, { recursive: true, force: true });

// ---- 7. checksums of what would be published
const artifacts = readdirSync(DIST).filter((f) => f.startsWith('arweave-test') && /\.(tar\.gz|zip|deb)$/.test(f) && f.includes(version)).sort();
const sums = artifacts.map((f) => `${createHash('sha256').update(readFileSync(join(DIST, f))).digest('hex')}  ${f}`).join('\n') + '\n';
writeFileSync(join(DIST, 'SHA256SUMS.txt'), sums);
done.push('✓ SHA256SUMS.txt');

// ---- 8. advisories (informational: see docs/RELEASING.md, "Dependency advisories")
n += 1;
console.log(`\n\x1b[1m[${n}] npm audit (summary)\x1b[0m`);
const audit = spawnSync('npm', ['audit', '--json'], { cwd: REPO, env, encoding: 'utf8', shell: WIN, maxBuffer: 64 * 1024 * 1024 });
try {
  const v = JSON.parse(audit.stdout).metadata.vulnerabilities;
  const line = `critical ${v.critical}, high ${v.high}, moderate ${v.moderate}, low ${v.low}`;
  console.log(line);
  done.push(`ℹ npm audit: ${line} (most are in wallet-UI code that is not shipped; docs/RELEASING.md)`);
  if (v.critical) warnings.push(`npm audit reports ${v.critical} critical: check docs/RELEASING.md, "Dependency advisories"`);
} catch { warnings.push('npm audit gave no readable result (offline?)'); }

// ---- summary
console.log(`\n\x1b[1mDone in ${Math.round((Date.now() - t0) / 1000)} s\x1b[0m`);
for (const d of done) console.log(`  ${d}`);
console.log('\nPackages in dist/:');
for (const f of [...artifacts, 'SHA256SUMS.txt']) {
  if (existsSync(join(DIST, f))) console.log(`  ${f.padEnd(44)} ${(statSync(join(DIST, f)).size / 1e6).toFixed(1).padStart(6)} MB`);
}
if (warnings.length) { console.log('\n\x1b[33mWarnings:\x1b[0m'); for (const w of warnings) console.log(`  ⚠ ${w}`); }
console.log('\nNothing was uploaded, tagged or pushed.');
