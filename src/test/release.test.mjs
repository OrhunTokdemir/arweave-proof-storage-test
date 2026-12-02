// License files of a release bundle. Runs only with CLI_APP=<app folder> (CI and the release workflow set it after
// `npm run build`); a plain `npm test` skips it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP = process.env.CLI_APP ? resolve(REPO, process.env.CLI_APP) : null;
const skip = APP ? false : 'set CLI_APP=<built app folder> to check a release bundle';
const read = (f) => readFileSync(join(APP, f), 'utf8');

test('license files are present: GPL-3.0 for the package, MIT for the project, summary, third-party texts', { skip }, () => {
  assert.match(read('LICENSE'), /GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/);
  assert.equal(read('LICENSE-MIT'), readFileSync(join(REPO, 'LICENSE'), 'utf8'));
  const copying = read('COPYING.md');
  assert.match(copying, /distributed under the GNU General Public License v3\.0/);
  assert.match(copying, /own source code is MIT-licensed/);
  assert.match(copying, /-source\.tar\.gz/);
  assert.ok(existsSync(join(APP, 'THIRD_PARTY_LICENSES.txt')));
});

test('every third-party package is listed with a license text', { skip }, () => {
  const pkgs = JSON.parse(read('third-party.json'));
  const txt = read('THIRD_PARTY_LICENSES.txt');
  assert.ok(pkgs.length > 50, `only ${pkgs.length} packages listed`);
  const blocks = txt.split(/^-{70}$/m).slice(1);
  for (const p of pkgs) {
    const block = blocks.find((b) => b.startsWith(`\n${p.name}@${p.version}\n`));
    assert.ok(block, `${p.name}@${p.version} missing from THIRD_PARTY_LICENSES.txt`);
    assert.ok(block.includes(`License: ${p.license}`), `${p.name}: license line`);
    const body = block.split('\n').slice(5).join('\n');
    assert.ok(body.replace(/\(Full .* text: see the end of this file\.\)/g, '').trim().length > 40, `${p.name}@${p.version}: no license text`);
  }
});

test('GPL and LGPL code is declared, and their full license texts are included', { skip }, () => {
  const pkgs = JSON.parse(read('third-party.json'));
  const txt = read('THIRD_PARTY_LICENSES.txt');
  assert.ok(pkgs.some((p) => p.name === 'arweave-stream-tx' && p.license === 'GPL-3.0-only'));
  assert.ok(pkgs.some((p) => p.name === 'rpc-websockets' && p.license === 'LGPL-3.0-only' && p.modes.includes('separate module')));
  assert.match(txt, /^Full text: GPL-3\.0$/m);
  assert.match(txt, /^Full text: LGPL-3\.0$/m);
  assert.match(txt, /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 3/);
});

test('the LGPL library ships as a separate, replaceable module that loads from the app folder', { skip }, async () => {
  const dir = join(APP, 'node_modules', 'rpc-websockets');
  assert.ok(existsSync(join(dir, 'package.json')));
  assert.ok(existsSync(join(dir, 'LICENSE')));
  const resolved = createRequire(join(APP, 'src', 'cli', 'main.mjs')).resolve('rpc-websockets');
  assert.ok(resolved.startsWith(join(APP, 'node_modules')), `resolved outside the app: ${resolved}`);
  const m = await import(pathToFileURL(resolved).href);
  assert.equal(typeof (m.Client ?? m.default?.Client), 'function');
});

test('no esbuild .LEGAL.txt leftovers (full texts replace them)', { skip }, () => {
  const { readdirSync } = createRequire(import.meta.url)('node:fs');
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(join(d, e.name))) : [e.name]));
  assert.deepEqual(walk(join(APP, 'src')).filter((f) => f.endsWith('.LEGAL.txt')), []);
});

test('the user guide ships as HTML with working section anchors', { skip }, () => {
  const html = read(join('docs', 'USER_GUIDE.html'));
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /id="1-what-this-tool-is-for"/);
  assert.match(html, /href="#1-what-this-tool-is-for"/);
  assert.match(html, /@media print/);
  assert.ok(existsSync(join(APP, 'wait-ui.mjs')));
});

// Inside an extracted or installed package (a `portable` / `installed` marker next to app/), not dist/app.
const PKG = APP && dirname(APP);
const inPackage = PKG && (existsSync(join(PKG, 'portable')) || existsSync(join(PKG, 'installed')));
test('the package has a double-clickable UI starter for its platform', { skip: skip || (!inPackage && 'not inside a package') }, () => {
  const win = existsSync(join(PKG, 'arweave-test.cmd'));
  if (win) assert.ok(existsSync(join(PKG, 'start-ui.cmd')), 'start-ui.cmd');
  else {
    assert.ok(existsSync(join(PKG, 'start-ui.sh')), 'start-ui.sh');
    if (existsSync(join(PKG, 'portable'))) assert.ok(existsSync(join(PKG, 'arweave-test-ui.desktop')), 'arweave-test-ui.desktop');
  }
});

test('a portable package ships the proofs folder with its README', { skip: skip || (!(PKG && existsSync(join(PKG, 'portable'))) && 'not inside a portable package') }, () => {
  assert.match(readFileSync(join(PKG, 'data', 'uncompressed-ballots', 'README.txt'), 'utf8'), /Put your proof files here/);
});
