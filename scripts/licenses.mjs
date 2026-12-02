// License handling for release packages (used by build-release.mjs).
//
// The release bundles third-party npm code. This module
//   - lists every package whose code is in the bundle (from esbuild's metafile) or shipped beside it (EXTERNAL_SHIPPED),
//   - refuses licenses outside ALLOWED (a new dependency can't slip in unnoticed),
//   - writes THIRD_PARTY_LICENSES.txt (full license + NOTICE text per package), third-party.json, COPYING.md,
//     LICENSE (GPL-3.0, see COPYING.md) and LICENSE-MIT (the project's own license) into the app folder.
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync, cpSync, mkdirSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';

/** Licenses the release may contain. All are compatible with distributing the package as a whole under GPL-3.0. */
export const ALLOWED = new Set([
  'MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0',
  'GPL-3.0-only', 'GPL-3.0-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later',
]);

/** Packages whose package.json has no license field: the value is what their own LICENSE file says. */
export const OVERRIDES = {
  'arweave-stream-tx': 'GPL-3.0-only', // LICENSE = the GNU GPL v3 text
  'text-encoding-utf-8': 'Unlicense', // LICENSE.md = The Unlicense (+ a note that indexes derive from the WHATWG Encoding Standard)
};
const ALIASES = { 'GPL-3.0': 'GPL-3.0-only', 'LGPL-3.0': 'LGPL-3.0-only', 'Apache 2.0': 'Apache-2.0', BSD: 'BSD-3-Clause' };

/** Not bundled: shipped unmodified under app/node_modules so it can be replaced (LGPL-3.0 §4). */
export const EXTERNAL_SHIPPED = ['rpc-websockets'];

const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense)([.-].*)?$/i;

const normalize = (l) => ALIASES[l] ?? l;
/** "MIT", "(MIT OR Apache-2.0)", "MIT AND ISC" → allowed? */
export function licenseAllowed(expr) {
  const e = String(expr).replace(/[()]/g, '').trim();
  if (/ OR /i.test(e)) return e.split(/ OR /i).some((x) => licenseAllowed(x));
  if (/ AND /i.test(e)) return e.split(/ AND /i).every((x) => licenseAllowed(x));
  return ALLOWED.has(normalize(e));
}

function readPkg(absDir) {
  const pj = JSON.parse(readFileSync(join(absDir, 'package.json'), 'utf8'));
  let license = typeof pj.license === 'string' ? pj.license : pj.license?.type ?? (Array.isArray(pj.licenses) ? pj.licenses.map((l) => l.type ?? l).join(' OR ') : null);
  if (!license && OVERRIDES[pj.name]) license = OVERRIDES[pj.name];
  const author = typeof pj.author === 'string' ? pj.author : pj.author?.name ?? null;
  const repository = typeof pj.repository === 'string' ? pj.repository : pj.repository?.url ?? pj.homepage ?? null;
  const files = readdirSync(absDir).filter((f) => LICENSE_FILE.test(f) && statSync(join(absDir, f)).isFile()).sort();
  return { name: pj.name, version: pj.version, license: license ? normalize(license) : null, author, repository, files, deps: Object.keys(pj.dependencies ?? {}) };
}

/** Node-style lookup of `dep` from package folder `fromAbs`: <dir>/node_modules/<dep>, then each parent's. */
function findDep(fromAbs, dep, stopAbs) {
  for (let d = fromAbs; ; d = dirname(d)) {
    const c = join(d, 'node_modules', ...dep.split('/'));
    if (existsSync(join(c, 'package.json'))) return c;
    if (d === stopAbs || dirname(d) === d) return null;
  }
}

/**
 * Inventory: one entry per name@version, with the package folders it came from and (for bundled packages) the
 * exact input files esbuild used. `mode` is 'bundled' and/or 'separate module'.
 */
export function inventory(repo, metafile) {
  const byKey = new Map();
  const add = (absDir, mode, input) => {
    const p = readPkg(absDir);
    const key = `${p.name}@${p.version}`;
    const e = byKey.get(key) ?? { ...p, dirs: new Map(), modes: new Set(), shipDirs: new Set() };
    e.modes.add(mode);
    const rel = relative(repo, absDir);
    if (!e.dirs.has(rel)) e.dirs.set(rel, new Set());
    if (input) e.dirs.get(rel).add(input);
    if (mode === 'separate module') e.shipDirs.add(rel);
    byKey.set(key, e);
    return e;
  };
  for (const out of Object.values(metafile.outputs)) {
    for (const [inp, v] of Object.entries(out.inputs)) {
      const m = inp.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\/(.*)$/);
      if (!m || !v.bytesInOutput) continue;
      add(join(repo, ...m[1].split('/')), 'bundled', m[2]);
    }
  }
  // Externally shipped packages and their runtime dependencies (not @types/*).
  const seen = new Set();
  const walk = (absDir) => {
    if (seen.has(absDir)) return;
    seen.add(absDir);
    const e = add(absDir, 'separate module');
    for (const d of e.deps) {
      if (d.startsWith('@types/')) continue;
      const found = findDep(absDir, d, repo);
      if (!found) throw new Error(`license inventory: cannot resolve ${d} (needed by ${e.name})`);
      walk(found);
    }
  };
  for (const name of EXTERNAL_SHIPPED) walk(join(repo, 'node_modules', ...name.split('/')));
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Throws with every problem listed: unknown or unexpected licenses. */
export function checkLicenses(pkgs) {
  const bad = pkgs.filter((p) => !p.license || !licenseAllowed(p.license));
  if (bad.length) {
    throw new Error(`license check failed for ${bad.length} package(s):\n${bad.map((p) => `  ${p.name}@${p.version}: ${p.license ?? 'no license field and no override'}`).join('\n')}\n`
      + 'Check the package\'s license. If it is acceptable, add it to ALLOWED or OVERRIDES in scripts/licenses.mjs (ask the project owner first).');
  }
}

/** Copy the externally shipped packages into <app>/node_modules, keeping their nesting, without their own node_modules. */
export function copySeparateModules(repo, app, pkgs) {
  for (const p of pkgs.filter((x) => x.modes.has('separate module'))) {
    for (const rel of p.shipDirs) {
      const src = join(repo, rel);
      const dst = join(app, rel); // rel starts with node_modules/
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true, filter: (f) => !relative(src, f).split(sep).includes('node_modules') });
    }
  }
}

const TEMPLATES = {
  MIT: (c) => `MIT License\n\nCopyright (c) ${c}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n`,
  ISC: (c) => `ISC License\n\nCopyright (c) ${c}\n\nPermission to use, copy, modify, and/or distribute this software for any\npurpose with or without fee is hereby granted, provided that the above\ncopyright notice and this permission notice appear in all copies.\n\nTHE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES\nWITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF\nMERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR\nANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES\nWHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN\nACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF\nOR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.\n`,
  'BSD-2-Clause': (c) => `BSD 2-Clause License\n\nCopyright (c) ${c}\n\nRedistribution and use in source and binary forms, with or without\nmodification, are permitted provided that the following conditions are met:\n\n1. Redistributions of source code must retain the above copyright notice, this\n   list of conditions and the following disclaimer.\n\n2. Redistributions in binary form must reproduce the above copyright notice,\n   this list of conditions and the following disclaimer in the documentation\n   and/or other materials provided with the distribution.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"\nAND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE\nIMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE\nDISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE\nFOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL\nDAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR\nSERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER\nCAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,\nOR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\nOF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n`,
  'BSD-3-Clause': (c) => `BSD 3-Clause License\n\nCopyright (c) ${c}\n\nRedistribution and use in source and binary forms, with or without\nmodification, are permitted provided that the following conditions are met:\n\n1. Redistributions of source code must retain the above copyright notice, this\n   list of conditions and the following disclaimer.\n\n2. Redistributions in binary form must reproduce the above copyright notice,\n   this list of conditions and the following disclaimer in the documentation\n   and/or other materials provided with the distribution.\n\n3. Neither the name of the copyright holder nor the names of its\n   contributors may be used to endorse or promote products derived from\n   this software without specific prior written permission.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"\nAND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE\nIMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE\nDISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE\nFOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL\nDAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR\nSERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER\nCAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,\nOR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\nOF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n`,
  Unlicense: () => 'This is free and unencumbered software released into the public domain (The Unlicense, https://unlicense.org/).\n',
};
// Full texts appended once at the end of THIRD_PARTY_LICENSES.txt, referenced by packages that use them.
const APPENDIX = { 'Apache-2.0': 'Apache-2.0.txt', 'LGPL-3.0-only': 'LGPL-3.0.txt', 'LGPL-3.0-or-later': 'LGPL-3.0.txt', 'GPL-3.0-only': 'GPL-3.0.txt', 'GPL-3.0-or-later': 'GPL-3.0.txt' };

/** Write the license files into `app`. `licensesDir` holds the canonical GPL/LGPL/Apache texts. */
export function writeLicenseFiles({ repo, app, pkgs, licensesDir, version }) {
  const appendix = new Set();
  const parts = [
    `Third-party software in arweave-test ${version} release packages`,
    '='.repeat(70),
    '',
    `${pkgs.length} npm packages. "bundled" = compiled into app/src (esbuild, unminified); "separate module" = shipped`,
    'unmodified in app/node_modules and replaceable. The Node.js runtime and its components are listed in node/LICENSE.',
    'Full texts of the Apache-2.0, LGPL-3.0 and GPL-3.0 licenses are at the end of this file.',
    '',
  ];
  for (const p of pkgs) {
    parts.push('-'.repeat(70), `${p.name}@${p.version}`, `License: ${p.license}`, `Shipped as: ${[...p.modes].join(', ')}`);
    if (p.repository) parts.push(`Source: ${p.repository}`);
    parts.push('');
    const dir = join(repo, [...p.dirs.keys()][0]);
    if (p.files.length) {
      for (const f of p.files) parts.push(`--- ${f} ---`, readFileSync(join(dir, f), 'utf8').trimEnd(), '');
    } else {
      const ids = String(p.license).replace(/[()]/g, '').split(/ OR | AND /i).map(normalize);
      const t = ids.map((id) => TEMPLATES[id]).find(Boolean);
      parts.push('[The package ships no license file; standard text for its declared license, with the copyright from its package.json.]');
      if (t) parts.push(t(p.author ? `${p.author}` : `the ${p.name} authors`).trimEnd());
    }
    for (const id of String(p.license).replace(/[()]/g, '').split(/ OR | AND /i).map(normalize)) {
      if (APPENDIX[id]) { appendix.add(APPENDIX[id]); parts.push(`(Full ${id.replace(/-only|-or-later/, '')} text: see the end of this file.)`); }
    }
    parts.push('');
  }
  for (const f of [...appendix].sort()) parts.push('='.repeat(70), `Full text: ${f.replace('.txt', '')}`, '='.repeat(70), readFileSync(join(licensesDir, f), 'utf8').trimEnd(), '');
  writeFileSync(join(app, 'THIRD_PARTY_LICENSES.txt'), parts.join('\n') + '\n');

  writeFileSync(join(app, 'third-party.json'), JSON.stringify(pkgs.map((p) => ({
    name: p.name, version: p.version, license: p.license, modes: [...p.modes], repository: p.repository, licenseFiles: p.files,
  })), null, 2) + '\n');

  const gpl = pkgs.filter((p) => /^GPL-3/.test(p.license)).map((p) => `${p.name}@${p.version}`);
  const lgpl = pkgs.filter((p) => /^LGPL-3/.test(p.license)).map((p) => `${p.name}@${p.version}`);
  cpSync(join(repo, 'LICENSE'), join(app, 'LICENSE-MIT'));
  cpSync(join(licensesDir, 'GPL-3.0.txt'), join(app, 'LICENSE'));
  writeFileSync(join(app, 'COPYING.md'), `# Licensing of this release package

This is a binary distribution of arweave-test ${version}: the project's code bundled together with third-party
npm packages and the Node.js runtime.

- **This package as a whole is distributed under the GNU General Public License v3.0** (\`LICENSE\`), because it
  contains GPL-3.0 code: ${gpl.join(', ') || '(none)'}.
- **The project's own source code is MIT-licensed** (\`LICENSE-MIT\`) and stays MIT in the source repository.
  GPL-3.0 governs the combined package; it does not change the license of the project's files.
- **Third-party code keeps its own licenses**: every package, its license and its full license/notice text are in
  \`THIRD_PARTY_LICENSES.txt\` (machine-readable: \`third-party.json\`). All of them are compatible with GPL-3.0.
- **LGPL-3.0 libraries are separate and replaceable**: ${lgpl.join(', ') || '(none)'} ship unmodified in
  \`node_modules/\`. You may replace them with a compatible version of your own.
- **The Node.js runtime** (\`node/\`) is under its own licenses: \`node/LICENSE\`.

## Source code

The complete corresponding source for this package is \`arweave-test-${version}-source.tar.gz\`, attached to the
same GitHub release as this package. It contains the project's source, the lock file, the exact source files of
every bundled third-party package and the build instructions (\`BUILD.md\`).

This summary is not legal advice.
`);
}
