// Render docs/USER_GUIDE.md into a self-contained USER_GUIDE.html (inline CSS, print styles) and, with headless
// Chrome/Chromium/Edge, USER_GUIDE.pdf.
//   node scripts/render-guide.mjs [outDir]      (default: docs/, git-ignored outputs; `npm run guide`)
//   Env: CHROME=<browser binary>; REQUIRE_PDF=1 fails instead of skipping the PDF when no browser is found.
// `npm run build` calls renderGuide() for dist/app/docs/.
import { Marked } from 'marked';
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve, dirname, delimiter, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** GitHub-style heading anchor: lowercase, drop punctuation, spaces → '-'. */
export function slug(text) {
  return text.toLowerCase().trim().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

const CSS = `
:root { --fg:#151515; --mut:#555; --bg:#fff; --line:#d0d0d0; --head:#f3f3f3; --code:#f5f5f5; --accent:#1f4fd1; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --fg:#e8e8e8; --mut:#aaa; --bg:#141414; --line:#3d3d3d; --head:#1f1f1f; --code:#1c1c1c; --accent:#7aa2ff; } }
* { box-sizing: border-box; }
html { background: var(--bg); color: var(--fg); }
body { font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 52rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
h1 { font-size: 2rem; margin: 0 0 1rem; } h2 { font-size: 1.45rem; margin: 2.5rem 0 .75rem; padding-bottom: .3rem; border-bottom: 1px solid var(--line); }
h3 { font-size: 1.15rem; margin: 1.75rem 0 .5rem; } h4 { font-size: 1rem; margin: 1.25rem 0 .4rem; }
a { color: var(--accent); } hr { border: 0; border-top: 1px solid var(--line); margin: 2rem 0; }
code, pre { font-family: ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace; font-size: .88em; }
code { background: var(--code); padding: .1em .3em; border-radius: 3px; }
pre { background: var(--code); padding: .8rem 1rem; overflow-x: auto; border: 1px solid var(--line); line-height: 1.4; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; margin: 1rem 0; display: block; overflow-x: auto; font-size: .94em; }
th, td { border: 1px solid var(--line); padding: .35rem .6rem; text-align: left; vertical-align: top; }
th { background: var(--head); }
blockquote { margin: 1rem 0; padding: .2rem 1rem; border-left: 4px solid var(--line); color: var(--mut); }
@media print {
  :root { --fg:#000; --mut:#333; --bg:#fff; --line:#bbb; --head:#eee; --code:#f4f4f4; --accent:#000; }
  body { max-width: none; padding: 0; font-size: 10.5pt; }
  h2 { break-before: page; } h2:first-of-type { break-before: auto; }
  h2, h3, h4 { break-after: avoid; } pre, tr, img { break-inside: avoid; }
  pre { white-space: pre-wrap; word-break: break-word; } table { display: table; }
  a { text-decoration: none; }
}
@page { margin: 16mm 14mm; }
`;

/** Markdown → full HTML page. */
export function toHtml(md, title = 'User guide') {
  const seen = new Map();
  const renderer = {
    heading({ tokens, depth, text }) {
      let id = slug(text);
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      if (n) id = `${id}-${n}`;
      return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
    },
    // Links to other files of the repo don't exist next to a packaged guide: name the file instead.
    link({ href, tokens }) {
      if (/^(#|[a-z][a-z0-9+.-]*:)/i.test(href)) return false; // anchors and absolute URLs: default rendering
      const file = posix.normalize(`docs/${href.replace(/#.*$/, '')}`);
      return `${this.parser.parseInline(tokens)} (<code>${file}</code> in the source archive)`;
    },
  };
  const m = new Marked();
  m.use({ gfm: true, renderer });
  const body = m.parse(md);
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n<style>${CSS}</style>\n</head>\n<body>\n${body}</body>\n</html>\n`;
}

/** A Chrome-family browser that can print to PDF, or null. */
export function findChrome(env = process.env) {
  if (env.CHROME) return env.CHROME;
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const n of names) if (existsSync(join(dir, n))) return join(dir, n);
  }
  if (process.platform === 'win32') {
    for (const base of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)) {
      for (const rel of [['Google', 'Chrome', 'Application', 'chrome.exe'], ['Microsoft', 'Edge', 'Application', 'msedge.exe']]) {
        const f = join(base, ...rel);
        if (existsSync(f)) return f;
      }
    }
  }
  if (process.platform === 'darwin') {
    const f = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(f)) return f;
  }
  return null;
}

function isPdf(file) {
  if (!existsSync(file) || statSync(file).size < 1000) return false;
  const fd = openSync(file, 'r');
  const b = Buffer.alloc(5);
  readSync(fd, b, 0, 5, 0);
  closeSync(fd);
  return b.toString() === '%PDF-';
}

/** Print an HTML file to PDF with headless Chrome. */
export function printPdf(chrome, htmlFile, pdfFile) {
  const profile = mkdtempSync(join(tmpdir(), 'render-guide-'));
  try {
    rmSync(pdfFile, { force: true });
    execFileSync(chrome, [
      '--headless', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--no-pdf-header-footer', `--user-data-dir=${profile}`,
      `--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href,
    ], { stdio: 'pipe', timeout: 120_000 });
  } finally {
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold it on Windows */ }
  }
  if (!isPdf(pdfFile)) throw new Error(`${chrome} did not write a PDF to ${pdfFile}`);
}

/** Write USER_GUIDE.html (always) and USER_GUIDE.pdf (when a browser is found) into outDir. */
export function renderGuide({ outDir = join(REPO, 'docs'), requirePdf = process.env.REQUIRE_PDF === '1', src = join(REPO, 'docs', 'USER_GUIDE.md') } = {}) {
  mkdirSync(outDir, { recursive: true });
  const html = join(outDir, 'USER_GUIDE.html');
  const pdf = join(outDir, 'USER_GUIDE.pdf');
  writeFileSync(html, toHtml(readFileSync(src, 'utf8'), 'arweave-test user guide'));
  console.log(`guide: wrote ${html}`);
  const chrome = findChrome();
  if (!chrome) {
    const msg = 'no Chrome/Chromium/Edge found (set CHROME=<path>): USER_GUIDE.pdf not written';
    if (requirePdf) throw new Error(`REQUIRE_PDF=1: ${msg}`);
    console.warn(`guide: warning: ${msg}`);
    return { html, pdf: null };
  }
  try { printPdf(chrome, html, pdf); } catch (e) {
    if (requirePdf) throw e;
    console.warn(`guide: warning: printing the PDF failed (${String(e.message ?? e).split('\n')[0]}): USER_GUIDE.pdf not written`);
    return { html, pdf: null };
  }
  console.log(`guide: wrote ${pdf}`);
  return { html, pdf };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  renderGuide({ outDir: process.argv[2] ? resolve(process.argv[2]) : undefined });
}
