// Benchmark UI: plain DOM, no framework. All server data is inserted as text (never as HTML).
'use strict';

// ---------------------------------------------------------------- tiny helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}
const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
async function api(path, body) {
  const r = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

// ---------------------------------------------------------------- formatting (readable units)
const nf = (x, d = 0) => (x == null || Number.isNaN(x) ? '—' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const secs = (ms) => (ms == null ? '—' : ms < 1000 ? `${nf(ms)} ms` : ms < 10_000 ? `${nf(ms / 1000, 2)} s` : ms < 600_000 ? `${nf(ms / 1000, 1)} s` : `${Math.floor(ms / 60000)} min ${nf((ms % 60000) / 1000)} s`);
const mbf = (mb) => (mb == null ? '—' : `${nf(mb, mb < 10 ? 2 : 1)} MB`);
const credits = (w) => (w == null ? '—' : w === 0 ? 'free' : w >= 1e12 ? `${nf(w / 1e12, 3)} T` : `${nf(w / 1e9, 1)} B`);
const solf = (s) => (s == null ? '—' : s === 0 ? '0' : nf(s, s < 0.01 ? 6 : 4));
const usdc = (u) => (u == null ? '—' : nf(u, 6));
const pow = (e) => `2^${e}`;
const frac = (a, b) => (a == null ? { text: '—' } : { text: `${nf(a)}/${nf(b)}`, cls: a === b ? 'ok' : 'bad', icon: a === b ? '✓ ' : '✗ ' });
const yesno = (v) => (v == null ? { text: '—' } : v ? { text: '✓ yes', cls: 'ok' } : { text: '✗ no', cls: 'bad' });
// Wrong-receipt checks: unknown nullifier, wrong election id, wrong publisher must each find nothing.
const negf = (r) => {
  const ks = [['negUnknown', 'unknown nullifier'], ['negWrongElection', 'wrong election'], ['negWrongOwner', 'wrong publisher']].filter(([k]) => r[k] != null);
  if (!ks.length) return { text: '—' };
  const failed = ks.filter(([k]) => !r[k]).map(([, l]) => l);
  return failed.length ? { text: `✗ found with ${failed.join(', ')}`, cls: 'bad' } : { text: `✓ ${ks.length}/${ks.length} found nothing`, cls: 'ok' };
};
const usd = (x) => (x == null ? '—' : x < 1 ? `$${nf(x, 4)}` : `$${nf(x, 2)}`);
const hours = (v) => (v == null ? '—' : v < 1 ? `${nf(v * 60)} min` : v < 48 ? `${nf(v, 1)} h` : `${nf(v / 24, 1)} days`);
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

/** cols: [{ h, v(row) -> string | {text, cls, icon}, l?: left, mono?, note? }] */
function table(cols, rows, { total, onRow, selected } = {}) {
  const head = h('tr', {}, cols.map((c) => h('th', { class: c.l ? 'l' : null, title: c.t ?? null }, c.h)));
  const tr = (r, cls) => h('tr', { class: cls }, cols.map((c) => {
    let v = c.v(r);
    if (v == null || typeof v !== 'object' || v instanceof Node) v = { text: v };
    const cl = [c.l || c.note ? 'l' : '', c.mono ? 'mono' : '', c.note ? 'note' : '', v.cls ?? ''].filter(Boolean).join(' ');
    return h('td', { class: cl || null }, v.text instanceof Node ? v.text : `${v.icon ?? ''}${v.text ?? '—'}`);
  }));
  const body = rows.map((r) => { const row = tr(r, selected?.(r) ? 'sel' : null); if (onRow) row.addEventListener('click', () => onRow(r)); return row; });
  if (total) body.push(tr(total, 'total'));
  return h('div', { class: 'wrap' }, h('table', {}, h('thead', {}, head), h('tbody', {}, body)));
}
const err = (msg) => h('p', { class: 'err', role: 'alert' }, `✗ ${msg}`);

// ---------------------------------------------------------------- tabs, theme
function showTab(name) {
  for (const b of $$('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const s of $$('.tab')) s.hidden = s.id !== `tab-${name}`;
  store.set('tab', name);
  if (name === 'results') loadResults();
  if (name === 'wallets' && !$('#wallets').childElementCount) { loadKeyStatus(); loadWallets(); }
}
$('#tabs').addEventListener('click', (e) => { if (e.target.dataset.tab) showTab(e.target.dataset.tab); });
const themeSel = $('#theme');
themeSel.value = store.get('theme', 'auto');
themeSel.addEventListener('change', () => {
  store.set('theme', themeSel.value);
  if (themeSel.value === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = themeSel.value;
});

// ---------------------------------------------------------------- console (one, docked, filterable)
const consoleOut = $('#console-out');
const logs = [];
function renderLine(e) {
  const f = $('#console-filter').value.toLowerCase();
  if (f && !e.line.toLowerCase().includes(f)) return null;
  return h('div', { class: e.stream === 'err' ? 'err-line' : e.stream === 'cmd' ? 'cmd-line' : null }, `${e.at.slice(11, 19)}  ${e.line}`);
}
function addLog(e) {
  logs.push(e);
  if (logs.length > 3000) logs.shift();
  const n = renderLine(e);
  if (!n) return;
  const atEnd = consoleOut.scrollTop + consoleOut.clientHeight >= consoleOut.scrollHeight - 20;
  consoleOut.append(n);
  if (atEnd) consoleOut.scrollTop = consoleOut.scrollHeight;
}
function rerenderConsole() { consoleOut.replaceChildren(...logs.map(renderLine).filter(Boolean)); consoleOut.scrollTop = consoleOut.scrollHeight; }
$('#console-filter').addEventListener('input', rerenderConsole);
$('#console-clear').addEventListener('click', () => { logs.length = 0; consoleOut.replaceChildren(); });
const consoleEl = $('#console');
function setConsole(open) { consoleEl.classList.toggle('collapsed', !open); $('#console-toggle').textContent = `${open ? '▾' : '▸'} Console`; store.set('console', open ? '1' : '0'); }
$('#console-toggle').addEventListener('click', () => setConsole(consoleEl.classList.contains('collapsed')));
setConsole(store.get('console', '0') === '1');

// ---------------------------------------------------------------- job bar + live updates
let job = null, meta = null, livePoll = null, tick = null;
const STATUS = { running: ['● Running', 'warn'], done: ['✓ Done', 'ok'], error: ['✗ Error', 'bad'], stopped: ['■ Stopped', 'bad'] };
function renderJobBar() {
  const bar = $('#jobbar');
  if (!job) { bar.hidden = true; return; }
  bar.hidden = false;
  const [label, cls] = STATUS[job.status] ?? [job.status, ''];
  const end = job.endedAt ? new Date(job.endedAt) : new Date();
  const el = secs(end - new Date(job.startedAt));
  bar.replaceChildren(
    h('span', { class: cls }, label), h('span', {}, `${job.kind} · ${el}`),
    job.error ? h('span', { class: 'bad' }, job.error) : null,
    job.status === 'running' ? h('button', { type: 'button', class: 'danger', onclick: stop }, '■ Stop') : null,
  );
  $('#btn-stop').hidden = job.status !== 'running' || job.kind !== 'run';
}
async function stop() {
  if (!confirm('Stop the running job? Items already uploaded stay uploaded (and paid).')) return;
  await api('/api/stop', {}).catch((e) => alert(e.message));
}
$('#btn-stop').addEventListener('click', stop);
function onJob(j) {
  const was = job?.status;
  job = j;
  renderJobBar();
  clearInterval(tick);
  if (job?.status === 'running') tick = setInterval(renderJobBar, 1000);
  if (job?.kind === 'run') {
    clearInterval(livePoll);
    if (job.status === 'running') livePoll = setInterval(refreshLive, 3000);
    refreshLive();
  }
  if (was === 'running' && job.status !== 'running') {
    if (job.kind === 'topup' || job.kind === 'topup-ar') loadWallets();
    loadResults();
  }
}
async function refreshLive() {
  try {
    const { job: j, results } = await api('/api/job');
    if (!j || j.kind !== 'run') return;
    const box = $('#live');
    const head = h('h3', {}, `${j.status === 'running' ? 'Live results' : 'Last run'} — ${j.dir ?? 'starting…'}`);
    box.replaceChildren(head, results ? renderResults(results, j.dir) : h('p', { class: 'hint' }, 'Fetching prices and checking mainnet first…'));
  } catch { /* next poll */ }
}
const events = new EventSource('/api/events');
events.addEventListener('hello', (e) => { const d = JSON.parse(e.data); logs.length = 0; d.log.forEach(addLog); onJob(d.job); });
events.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
events.addEventListener('job', (e) => onJob(JSON.parse(e.data)));

// ---------------------------------------------------------------- result tables (shared by Run and Results)
function renderResults(res, dir) {
  const out = h('div');
  const m = res.meta ?? {};
  out.append(h('p', { class: 'hint' },
    `Started ${when(m.started)} · finished ${m.finished ? when(m.finished) : 'not yet'} · `,
    m.sys ? `${m.sys.cpu}, Node ${m.sys.node} · ` : '',
    dir ? h('a', { href: `/reports/${dir}/report.html`, target: '_blank', rel: 'noopener' }, 'open report.html') : '',
    dir && res.hasReceipts ? h('span', {}, ' · ', h('a', { href: `/reports/${dir}/receipts.csv`, download: '' }, 'download receipts.csv')) : ''));
  if (m.notes) out.append(h('p', {}, h('strong', {}, 'Run notes: '), m.notes));
  if (m.x402) out.append(h('p', { class: 'hint' }, `x402: paid ${usdc(m.x402.spentUsdc)} USDC in ${m.x402.payments ?? 0} payments (cap ${m.x402.capUsdc} USDC${m.x402.refused ? `, ${m.x402.refused} refused over the cap` : ''}).`));

  if (res.lookups?.length) {
    out.append(h('h3', {}, 'Mainnet: find the stored proof by receipt'));
    out.append(table([
      { h: 'Gateway', v: (r) => r.gateway.replace('https://', ''), l: true }, { h: 'Found', v: (r) => frac(r.found, r.reps) },
      { h: 'Identical', v: (r) => frac(r.identical, r.reps) }, { h: 'First search', v: (r) => secs(r.findColdMs) }, { h: 'Repeat search', v: (r) => secs(r.findWarmMs) },
      { h: 'First search + download', v: (r) => secs(r.totalColdMs) }, { h: 'Repeat search + download', v: (r) => secs(r.totalWarmMs) },
      { h: 'Wrong receipt', v: negf, t: 'unknown nullifier, wrong election id and wrong publisher must each find nothing' }, { h: 'Error', v: (r) => r.error ?? '', note: true },
    ], res.lookups));
  }
  const runs = res.runs ?? [];
  const many = new Set(runs.map((r) => r.method)).size > 1;
  const mcol = many ? [{ h: 'Method', v: (r) => r.method, l: true }] : [];
  if (runs.length) {
    out.append(h('h3', {}, 'Upload'));
    const tot = runs.reduce((a, r) => ({ items: a.items + (r.items ?? 0), wireMB: a.wireMB + (r.wireMB ?? 0), uploadMs: a.uploadMs + (r.uploadMs ?? 0), chargedWinc: a.chargedWinc + (r.chargedWinc ?? 0), sol: a.sol + (r.sol ?? 0) }), { items: 0, wireMB: 0, uploadMs: 0, chargedWinc: 0, sol: 0 });
    out.append(table([
      ...mcol, { h: 'Size', v: (r) => (r._isTotal ? 'Total' : pow(r.exp)), l: true }, { h: 'Proofs', v: (r) => nf(r.n) }, { h: 'Uploads', v: (r) => nf(r.items), t: 'signed items: chunks + one index per proof' },
      { h: 'Data sent', v: (r) => mbf(r.wireMB) }, { h: 'Upload time', v: (r) => secs(r.uploadMs) }, { h: 'Parallel', v: (r) => r.concurrency ?? '—' },
      { h: 'Rate-limit retries', v: (r) => (r._isTotal ? '' : nf(r.throttled ?? r.retries)) }, { h: 'Downloadable after', v: (r) => (r._isTotal ? '' : secs(r.lastAvailMs)) },
      { h: 'Cost (credits)', v: (r) => credits(r.chargedWinc) }, { h: 'vs predicted', v: (r) => (r._isTotal || !r.predictedWinc || r.chargedWinc == null ? '' : `${nf(Math.abs((r.chargedWinc - r.predictedWinc) / r.predictedWinc) < 5e-5 ? 0 : ((r.chargedWinc - r.predictedWinc) / r.predictedWinc) * 100, 2)} %`) },
      { h: 'Devnet SOL', v: (r) => solf(r.sol) }, ...(runs.some((r) => r.arPaid != null) ? [{ h: 'AR paid', v: (r) => (r.arPaid == null ? '' : nf(r.arPaid, 6)) }] : []),
      { h: 'Error', v: (r) => (r.error ? { text: r.error, cls: 'bad' } : ''), note: true },
    ], runs, { total: { _isTotal: true, n: null, ...tot } }));
  }
  const looked = runs.filter((r) => r.lookupN != null);
  if (looked.length) {
    out.append(h('h3', {}, 'Find my proof by receipt (32 random voters per size)'));
    out.append(table([
      ...mcol, { h: 'Size', v: (r) => pow(r.exp), l: true }, { h: 'Searchable after upload', v: (r) => secs(r.gqlIndexedMs) },
      { h: 'Found', v: (r) => frac(r.lookupFound, r.lookupN) }, { h: 'Identical', v: (r) => frac(r.lookupIdentical, r.lookupN) },
      { h: 'Search (median)', v: (r) => secs(r.findP50) }, { h: 'Download (median)', v: (r) => secs(r.fetchP50) },
      { h: 'Total median', v: (r) => secs(r.lookupP50) }, { h: 'Total worst 5%', v: (r) => secs(r.lookupP95) },
      { h: 'Downloaded per voter', v: (r) => (r.lookupKB == null ? '—' : `${nf(r.lookupKB, 1)} KB`) },
      { h: 'Wrong receipt', v: negf, t: 'unknown nullifier, wrong election id and wrong publisher must each find nothing' }, { h: 'Note', v: (r) => r.lookupError ?? '', note: true },
    ], looked));
  }
  if (res.perVoter?.length) {
    out.append(h('h3', {}, 'Per voter'));
    out.append(h('p', { class: 'hint' }, 'Mainnet cost = the same items paid on mainnet Turbo at the prices of this run (free tier ignored).'));
    out.append(table([
      ...mcol, { h: 'Size', v: (r) => pow(r.exp), l: true }, { h: 'Uploads per voter', v: (r) => nf(r.itemsPerVoter) },
      { h: 'Data per voter', v: (r) => `${nf(r.wireKBPerVoter, 1)} KB` }, { h: 'Upload time per voter', v: (r) => secs(r.uploadMsPerVoter) },
      { h: 'Test credits per voter', v: (r) => credits(r.chargedWincPerVoter) }, { h: 'Mainnet USD per voter', v: (r) => usd(r.mainnetUsdPerVoter) },
      { h: 'Mainnet AR per voter', v: (r) => (r.mainnetArPerVoter == null ? '—' : nf(r.mainnetArPerVoter, 5)) },
    ], res.perVoter));
  }
  if (res.projection?.length) {
    out.append(h('h3', {}, 'Election-scale projection (extrapolated, not measured)'));
    out.append(h('p', { class: 'hint' }, `Based on ${res.projection[0].basis}. Upload and restore grow with the voter count; finding one proof by receipt does not.`));
    out.append(table([
      { h: 'Voters', v: (r) => nf(r.voters), l: true }, { h: 'Data', v: (r) => `${nf(r.wireGB, 1)} GB` }, { h: 'Mainnet USD', v: (r) => usd(r.mainnetUsd) },
      { h: 'Mainnet AR', v: (r) => (r.mainnetAr == null ? '—' : nf(r.mainnetAr, 2)) }, { h: 'Upload time', v: (r) => hours(r.uploadHours) },
      { h: 'Full restore time', v: (r) => hours(r.restoreHours) }, { h: 'Find my proof (median)', v: (r) => secs(r.findP50Ms) },
    ], res.projection));
  }
  const restored = runs.filter((r) => r.identical != null || r.downloadMs != null);
  if (restored.length) {
    out.append(h('h3', {}, 'Full restore (download every proof and compare byte-for-byte)'));
    out.append(table([
      ...mcol, { h: 'Size', v: (r) => pow(r.exp), l: true }, { h: 'Time', v: (r) => secs(r.downloadMs) }, { h: 'Speed', v: (r) => (r.downloadMBps == null ? '—' : `${nf(r.downloadMBps, 2)} MB/s`) },
      { h: 'Byte-identical', v: (r) => frac(r.identical, r.n) }, { h: 'Tamper rejected', v: (r) => yesno(r.tamperRejected) },
      { h: 'x402 paid', v: (r) => (r.x402Paid == null ? '—' : `${usdc(r.x402Paid)} USDC`) }, { h: 'Peak memory', v: (r) => mbf(r.peakRssMB) },
      { h: 'Note', v: (r) => r.readError ?? '', note: true },
    ], restored));
  }
  if (res.reads?.length) {
    out.append(h('h3', {}, 'Mainnet: download the stored proof by id'));
    out.append(table([
      { h: 'Gateway', v: (r) => r.gateway.replace('https://', ''), l: true }, { h: 'Identical', v: (r) => frac(r.identical, r.reps) },
      { h: 'First download', v: (r) => secs(r.coldMs) }, { h: 'Repeat download', v: (r) => secs(r.warmMedianMs) }, { h: 'Partial download (Range)', v: (r) => yesno(r.rangeSupported) },
      { h: 'Error', v: (r) => r.error ?? '', note: true },
    ], res.reads));
  }
  if (res.predict?.length) {
    out.append(h('h3', {}, 'Prediction'));
    out.append(table([
      { h: 'Method', v: (r) => r.method, l: true }, { h: 'Size', v: (r) => pow(r.exp), l: true }, { h: 'Proofs', v: (r) => nf(r.n) }, { h: 'Uploads', v: (r) => nf(r.items) },
      { h: 'Data', v: (r) => mbf(r.wireMB) }, { h: 'Cost (credits)', v: (r) => credits(r.chargedWinc) }, { h: 'USD', v: (r) => nf(r.usd, 2) },
      { h: 'SOL', v: (r) => solf(r.sol) }, { h: 'AR', v: (r) => (r.ar == null ? '—' : nf(r.ar, 4)) }, { h: 'Est. upload', v: (r) => secs(r.estUploadS * 1000) },
    ], res.predict));
  }
  if (res.arTopups?.length) {
    out.append(h('h3', {}, 'Mainnet top-ups with AR (real money)'));
    if (res.meta?.arPay) out.append(h('p', { class: 'hint' }, `Spent ${nf(res.meta.arPay.spentAr, 6)} AR of the ${res.meta.arPay.capAr} AR cap.`));
    out.append(table([
      { h: 'Why', v: (t) => t.reason, l: true }, { h: 'AR sent', v: (t) => nf(t.ar, 6) }, { h: 'Credits received', v: (t) => (t.wincAfter == null ? 'not yet' : credits(t.wincAfter - t.wincBefore)) },
      { h: 'Credited after', v: (t) => secs(t.creditedMs) }, { h: 'Arweave tx', v: (t) => t.txId ?? '—', mono: true, l: true },
    ], res.arTopups));
  }
  if (res.topup) {
    const t = res.topup;
    out.append(h('h3', {}, 'Top-up'));
    out.append(table([
      { h: 'SOL sent', v: () => solf(t.sol) }, { h: 'Credits received', v: () => credits(t.wincAfter - t.wincBefore) }, { h: 'Network fee', v: () => `${solf(t.networkFeeSol)} SOL` },
      { h: 'Credited after', v: () => secs(t.creditedMs) }, { h: 'Solana tx', v: () => t.txId, mono: true, l: true },
    ], [t]));
  }
  return out;
}

// ---------------------------------------------------------------- Run tab
const runForm = $('#run-form');
let planToken = null;
function buildMethods() {
  const box = $('#methods');
  const all = { ...meta.methods, 'mainnet-read': { label: 'Mainnet read + find by receipt (existing proof, read-only, free)', runnable: true } };
  const order = ['dev-chunked', 'mainnet-read', 'dev-batch', 'arlocal', 'mainnet-free', 'mainnet-l1'];
  const entries = [...order.filter((k) => all[k]).map((k) => [k, all[k]]), ...Object.entries(all).filter(([k]) => !order.includes(k))];
  const defaults = new Set(['dev-chunked', 'mainnet-read']);
  const notes = {
    'dev-chunked': 'each proof = its own chunks + index (the voter use case)',
    'dev-batch': 'comparison only: all proofs in one item, not the voter use case',
    'mainnet-free': 'PERMANENT and public on mainnet',
    'mainnet-l1': 'predict only (needs AR)',
    arlocal: 'needs ArLocal running on :1984 (Docker)',
  };
  box.replaceChildren(...entries.map(([id, m]) => h('label', { class: 'methods-row check' },
    h('input', { type: 'checkbox', name: 'methods', value: id, checked: defaults.has(id), disabled: !m.runnable }),
    ` ${id} — ${m.label}`, notes[id] ? h('span', { class: 'hint' }, ` (${notes[id]})`) : '')));
  box.append(h('label', { class: 'methods-row check', id: 'perm-row', hidden: true }, h('input', { type: 'checkbox', name: 'permanent' }), ' I understand mainnet uploads are permanent and public'));
  if (!meta.evm) {
    runForm.pay402.disabled = true;
    $('#x402-hint').textContent = 'To enable: save an EVM private key in Wallets & credits → Wallets setup (or EVM_PRIVATE_KEY in .env), get test USDC from faucet.circle.com (Base Sepolia), then reload this page.';
  }
}
function runParams() {
  const f = runForm;
  return {
    methods: $$('input[name="methods"]:checked', f).map((i) => i.value),
    minExp: Number(f.minExp.value), maxExp: Number(f.maxExp.value), concurrency: Number(f.concurrency.value),
    yesLarge: f.yesLarge.checked, permanent: f.permanent?.checked ?? false,
    pay402: f.pay402.checked, maxUsdc: Number(f.maxUsdc.value), notes: f.notes.value,
    payAr: !$('#ar-pay').hidden && f.payAr.checked, maxAr: Number(f.maxAr.value),
    proofs: $('input[name="proofs"]:checked', f)?.value,
  };
}
runForm.addEventListener('input', () => {
  planToken = null;
  $('#btn-start').disabled = true;
  $('#perm-row').hidden = !$('input[value="mainnet-free"]', runForm)?.checked;
  $('#ar-pay').hidden = !$('input[value="mainnet-free"]', runForm)?.checked;
  const p = runParams();
  const need = 2 ** p.maxExp;
  $('#size-hint').textContent = `${nf(2 ** p.minExp)} … ${nf(need)} proofs of ≈ 120 KB each, ${p.proofs === 'mine' ? 'your proof files' : p.proofs === 'random' ? 'generated' : 'choose the proofs above'}.`
    + (p.proofs === 'mine' && proofCount < need ? ` 2^${p.maxExp} needs ${nf(need)} proofs and the folder has ${nf(proofCount)}: import more, lower the size, or choose generated proofs.` : '');
  if (p.proofs) store.set('proofs', p.proofs);
});
runForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = $('#plan');
  box.replaceChildren(h('p', { class: 'hint' }, '● Running the dry run (fetching prices)…'));
  $('#btn-plan').disabled = true;
  try {
    const { plan, token, error } = await api('/api/plan', runParams());
    planToken = token;
    renderPlan(plan, error);
    $('#btn-start').disabled = !token || job?.status === 'running';
  } catch (ex) { box.replaceChildren(err(ex.message)); } finally { $('#btn-plan').disabled = false; }
});
let lastPlan = null;
function renderPlan(plan, error) {
  lastPlan = plan;
  const rows = plan.rows;
  const tot = rows.reduce((a, r) => ({ items: a.items + r.items, wireMB: a.wireMB + r.wireMB, chargedWinc: a.chargedWinc + r.chargedWinc, sol: a.sol + (r.sol ?? 0), estUploadS: a.estUploadS + r.estUploadS, estRetrieveS: a.estRetrieveS + r.estRetrieveS }), { items: 0, wireMB: 0, chargedWinc: 0, sol: 0, estUploadS: 0, estRetrieveS: 0 });
  $('#plan').replaceChildren(
    h('h3', {}, 'Plan and predicted cost'),
    plan.proofs ? h('p', {}, `Proofs: ${plan.proofs === 'mine' ? 'your proof files from the proofs folder' : 'generated random proofs (real size, as hard to compress)'}.`) : '',
    table([
      { h: 'Method', v: (r) => r.method ?? '', l: true }, { h: 'Size', v: (r) => (r._isTotal ? 'Total' : pow(r.exp)), l: true }, { h: 'Proofs', v: (r) => nf(r.n) },
      { h: 'Uploads', v: (r) => nf(r.items) }, { h: 'Data', v: (r) => mbf(r.wireMB) }, { h: 'Parallel', v: (r) => r.concurrency ?? '' },
      { h: 'Free uploads', v: (r) => (r._isTotal ? '' : nf(r.freeItems)) }, { h: 'Cost (credits)', v: (r) => credits(r.chargedWinc) },
      { h: 'Devnet SOL', v: (r) => solf(r.sol) }, { h: 'Est. upload', v: (r) => secs(r.estUploadS * 1000) }, { h: 'Est. restore', v: (r) => secs(r.estRetrieveS * 1000) },
    ], rows, { total: { _isTotal: true, method: '', n: null, ...tot } }),
    h('p', {}, `Needs ${credits(plan.need.dev)} test credits ≈ ${solf(plan.needSol)} devnet SOL; you have ${credits(plan.have.dev)}.`),
    h('p', {}, `Test-gateway download fee (x402) if every restore byte were charged: ≤ ${usdc(plan.x402MaxUsdc)} USDC — ${plan.pay402 ? `paying up to ${plan.maxUsdc} USDC` : 'not paid (recorded as “payment required”)'}.`),
    plan.arNeeded || plan.payAr ? h('p', {}, `Mainnet: short ${nf(plan.arNeeded, 6)} AR of credits after the free tier (incl. 10% margin); your Arweave wallet has ${plan.arWallet == null ? '?' : nf(plan.arWallet, 6)} AR — ${plan.payAr ? `paying with AR up to ${plan.maxAr} AR` : 'not paying with AR'}.`) : '',
    error ? err(error) : h('p', { class: 'ok' }, '✓ Enough credits. Press “Start…” to confirm.'),
  );
}
$('#btn-start').addEventListener('click', async () => {
  const p = runParams();
  const ok = await confirmDialog('Start the benchmark?', [
    `Uploads ${nf(lastPlan.rows.reduce((a, r) => a + r.items, 0))} items (${pow(p.minExp)} … ${pow(p.maxExp)} proofs) to the Turbo test service.`,
    `Spends about ${credits(lastPlan.need.dev)} test credits ≈ ${solf(lastPlan.needSol)} devnet SOL.`,
    p.pay402 ? `May pay up to ${p.maxUsdc} USDC (Base Sepolia testnet) in download fees.` : 'Download fees are not paid.',
    p.methods.includes('mainnet-free') ? 'Includes PERMANENT public mainnet uploads.' : 'Nothing is uploaded to mainnet.',
    ...(p.payAr ? [`May send up to ${p.maxAr} AR (REAL money) from your Arweave wallet to buy mainnet credits (≈ ${nf(lastPlan.arNeeded, 6)} AR predicted).`] : []),
  ], 'Start (spends credits)');
  if (!ok) return;
  try {
    await api('/api/run', { ...p, token: planToken });
    planToken = null; $('#btn-start').disabled = true;
    setConsole(true);
  } catch (ex) { $('#plan').append(err(ex.message)); }
});
function confirmDialog(title, lines, okLabel) {
  const d = $('#confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-body').replaceChildren(...lines.map((l) => h('p', {}, l)));
  $('#confirm-ok').textContent = okLabel;
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true }));
}

// ---------------------------------------------------------------- Proofs (Run tab): import into the proofs folder
let proofCount = 0;
const kb = (b) => (b < 1e6 ? `${nf(b / 1000, 1)} KB` : `${nf(b / 1e6, 1)} MB`);
function proofsMsg(...kids) { $('#proofs-msg').replaceChildren(...kids); }
function renderProofs(st) {
  proofCount = st.count;
  $('#proofs-count').textContent = st.count ? `(${nf(st.count)} in the folder, ${kb(st.bytes)})` : '(none yet: import some below)';
  $('#proofs-dir').textContent = `Proofs folder: ${st.dir}`;
  const mine = $('input[name="proofs"][value="mine"]', runForm);
  const random = $('input[name="proofs"][value="random"]', runForm);
  mine.disabled = !st.count;
  if (!$('input[name="proofs"]:checked', runForm) || (mine.checked && !st.count)) {
    const want = store.get('proofs', st.count ? 'mine' : 'random');
    (want === 'mine' && st.count ? mine : random).checked = true;
  }
  $('#proofs-list-box').hidden = !st.count;
  $('#proofs-list').replaceChildren(table([
    { h: 'File', v: (f) => f.name, mono: true, l: true }, { h: 'Size', v: (f) => kb(f.size) },
    { h: '', v: (f) => h('button', { type: 'button', class: 'danger', onclick: () => removeProofFile(f.name) }, 'Remove') },
  ], st.files));
  runForm.dispatchEvent(new Event('input'));
}
async function loadProofs() {
  try { renderProofs(await keysApi('GET', '/api/proofs')); } catch (ex) { proofsMsg(err(ex.message)); }
}
async function removeProofFile(name) {
  if (!(await confirmDialog('Remove this proof file?', [`Deletes ${name} from the proofs folder on this computer. Anything already uploaded stays uploaded.`], 'Remove'))) return;
  try { renderProofs((await keysApi('DELETE', `/api/proofs?name=${encodeURIComponent(name)}`)).status); proofsMsg(h('p', { class: 'ok', role: 'status' }, `✓ removed ${name}`)); } catch (ex) { proofsMsg(err(ex.message)); }
}
async function importProofs(files, fromFolder = false) {
  const bins = files.filter((f) => f.name.toLowerCase().endsWith('.bin'));
  const others = files.length - bins.length;
  const done = { imported: 0, skipped: 0 };
  const refused = [];
  if (!bins.length) { proofsMsg(err(fromFolder ? 'no .bin files in that folder' : 'pick .bin proof files')); return; }
  for (const [i, f] of bins.entries()) {
    proofsMsg(h('p', { class: 'hint', role: 'status' }, `● importing ${i + 1} of ${bins.length}: ${f.name}`));
    try {
      const r = await fetch(`/api/proofs?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f });
      const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      done[j.result] += 1;
    } catch (ex) { refused.push(`${f.name}: ${ex.message}`); }
  }
  const line = `imported ${done.imported}, skipped ${done.skipped} (already there), refused ${refused.length}${others ? `; ${others} other file${others === 1 ? '' : 's'} ignored (not .bin)` : ''}`;
  proofsMsg(h('p', { class: refused.length ? 'warn' : 'ok', role: 'status' }, `${refused.length ? '' : '✓ '}${line}`), refused.length ? h('ul', {}, ...refused.map((r) => h('li', {}, r))) : '');
  await loadProofs();
}
for (const [id, folder] of [['#proof-files', false], ['#proof-folder', true]]) {
  $(id).addEventListener('change', (e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; if (files.length) importProofs(files, folder); });
}
$('#proof-open').addEventListener('click', async () => {
  try { await api('/api/proofs/open', {}); } catch (ex) { proofsMsg(err(ex.message)); }
});
const drop = $('#proof-drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); const files = [...(e.dataTransfer?.files ?? [])]; if (files.length) importProofs(files); });

// ---------------------------------------------------------------- Results tab
let resultsList = [];
const ticked = new Set();
let openDir = null;
async function loadResults() {
  try { resultsList = await api('/api/results'); } catch (ex) { $('#results-list').replaceChildren(err(ex.message)); return; }
  renderResultsList();
}
function renderResultsList() {
  const only = $('#only-runs').checked;
  const rows = resultsList.filter((r) => !only || r.kind === 'run');
  $('#results-list').replaceChildren(rows.length ? table([
    { h: 'Compare', v: (r) => ({ text: r.kind === 'run' ? h('input', { type: 'checkbox', checked: ticked.has(r.dir), 'aria-label': `compare ${r.dir}`, onclick: (e) => { e.stopPropagation(); e.target.checked ? ticked.add(r.dir) : ticked.delete(r.dir); $('#btn-compare').disabled = ticked.size !== 2; } }) : '' }) },
    { h: 'Started', v: (r) => when(r.started), l: true }, { h: 'Kind', v: (r) => r.kind, l: true }, { h: 'Methods', v: (r) => (r.methods ?? []).join(', '), l: true },
    { h: 'Sizes', v: (r) => (r.minExp == null ? '—' : `${pow(r.minExp)} … ${pow(r.maxExp)}`) }, { h: 'Rows', v: (r) => nf(r.rows) },
    { h: 'Errors', v: (r) => (r.errors ? { text: nf(r.errors), cls: 'bad' } : '0') },
    { h: 'Status', v: (r) => (r.finished ? { text: '✓ finished', cls: 'ok' } : { text: '● unfinished', cls: 'warn' }) },
    { h: 'Notes', v: (r) => r.notes ?? '', note: true },
    { h: '', v: (r) => ({ text: h('button', { type: 'button', onclick: (e) => { e.stopPropagation(); openResult(r.dir); } }, 'Open') }) },
  ], rows, { onRow: (r) => openResult(r.dir), selected: (r) => r.dir === openDir }) : h('p', { class: 'hint' }, 'No results yet.'));
}
async function openResult(dir) {
  openDir = dir;
  renderResultsList();
  const view = $('#result-view');
  view.replaceChildren(h('p', { class: 'hint' }, 'Loading…'));
  try { view.replaceChildren(h('h3', {}, dir), renderResults(await api(`/api/results/${dir}`), dir)); } catch (ex) { view.replaceChildren(err(ex.message)); }
}
$('#btn-refresh-results').addEventListener('click', loadResults);
$('#only-runs').addEventListener('change', renderResultsList);
$('#btn-compare').addEventListener('click', async () => {
  const [a, b] = [...ticked].sort();
  const [A, B] = await Promise.all([api(`/api/results/${a}`), api(`/api/results/${b}`)]);
  const keys = [...new Set([...(A.runs ?? []), ...(B.runs ?? [])].map((r) => `${r.method}|${r.exp}`))].sort((x, y) => Number(x.split('|')[1]) - Number(y.split('|')[1]));
  const pick = (res, k) => (res.runs ?? []).find((r) => `${r.method}|${r.exp}` === k) ?? {};
  const rows = keys.map((k) => ({ k, a: pick(A, k), b: pick(B, k) }));
  const pair = (hd, f) => [{ h: `${hd} (A)`, v: (r) => f(r.a) }, { h: `${hd} (B)`, v: (r) => f(r.b) }];
  openDir = null; renderResultsList();
  $('#result-view').replaceChildren(
    h('h3', {}, 'Compare'), h('p', { class: 'hint' }, `A = ${a}${A.meta?.notes ? ` (${A.meta.notes})` : ''}, B = ${b}${B.meta?.notes ? ` (${B.meta.notes})` : ''}`),
    table([
      { h: 'Method', v: (r) => r.k.split('|')[0], l: true }, { h: 'Size', v: (r) => pow(r.k.split('|')[1]), l: true },
      ...pair('Upload', (x) => secs(x.uploadMs)), ...pair('Cost', (x) => credits(x.chargedWinc)),
      ...pair('Find total median', (x) => secs(x.lookupP50)), ...pair('Wrong receipt', negf), ...pair('Restore identical', (x) => frac(x.identical, x.n)), ...pair('Restore time', (x) => secs(x.downloadMs)),
    ], rows));
});

// ---------------------------------------------------------------- Wallets tab
async function loadWallets() {
  const box = $('#wallets');
  box.replaceChildren(h('p', { class: 'hint' }, 'Loading balances…'));
  try {
    const w = await api('/api/wallets');
    const s = w.solana, a = w.arweave, e = w.evm;
    const rows = [
      { name: 'Solana (devnet)', addr: s.address, bal: s.sol == null ? '—' : `${solf(s.sol)} SOL`, note: s.error ?? 'pays Turbo test credits (top-up below)' },
      { name: 'Turbo test credits', addr: '', bal: s.turboWinc == null ? '—' : `${credits(s.turboWinc)} ≈ ${solf(s.turboWinc / s.wincPerSol)} SOL`, note: s.freeBytes != null ? `free tier left: ${nf(s.freeBytes)} bytes` : '' },
      { name: 'Publisher address (for Find)', addr: s.publisher, bal: '', note: 'what voters filter on when they search the test gateway' },
      { name: a.watchOnly ? 'Arweave address (watch-only)' : 'Arweave wallet (mainnet)', addr: a.address, bal: a.ar == null ? '—' : `${nf(a.ar, 6)} AR`, note: a.note ?? a.error ?? 'pays mainnet credits (top-up below, or the Run tab option)' },
      { name: 'Mainnet Turbo credits', addr: '', bal: a.turboWinc == null ? '—' : credits(a.turboWinc), note: a.freeBytes != null ? `free tier left: ${nf(a.freeBytes)} bytes` : '' },
      { name: 'EVM (Base Sepolia)', addr: e.address, bal: e.usdc == null ? '—' : `${usdc(e.usdc)} USDC`, note: e.error ?? 'pays x402 download fees (testnet)' },
    ];
    box.replaceChildren(table([
      { h: 'Wallet', v: (r) => r.name, l: true }, { h: 'Address', v: (r) => r.addr ?? '—', mono: true, l: true },
      { h: 'Balance', v: (r) => r.bal }, { h: 'Note', v: (r) => r.note, note: true },
    ], rows));
    if (s.rpc) box.append(h('p', { class: 'hint' }, `Solana RPC: ${s.rpc}`));
  } catch (ex) { box.replaceChildren(err(ex.message)); }
}
$('#btn-refresh-wallets').addEventListener('click', loadWallets);

// ---------------------------------------------------------------- Wallets setup (keys saved to .env by the server)
async function keysApi(method, path, body) {
  const r = await fetch(path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}
function badge(el, st) {
  if (!el) return;
  const [text, cls] = !st?.set ? ['not set', ''] : st.source === 'environment' ? ['from environment (overrides .env)', 'warn'] : ['saved in .env', 'ok'];
  el.textContent = text;
  el.className = `badge ${cls}`;
}
function keysMsg(text, bad = false) { $('#keys-msg').replaceChildren(bad ? err(text) : h('p', { class: 'ok', role: 'status' }, `✓ ${text}`)); }
function renderKeyStatus(st) {
  $('#keys-file').textContent = `File: ${st.envFile}${st.envExists ? '' : ' (created on the first save)'}`;
  badge($('#badge-arweave'), st.arweave);
  $('#ar-address').textContent = st.arweave.address ? `address ${st.arweave.address}` : st.arweave.note ?? '';
  $('#ar-remove').disabled = !(st.arweave.set && st.arweave.source === '.env');
  for (const f of $$('#keys-card form[data-field]')) {
    const s = st[f.dataset.field];
    badge($('.badge', f), s);
    const inp = $('input[name="v"]', f);
    inp.dataset.ph ??= inp.placeholder;
    inp.placeholder = s?.value ? s.value : inp.dataset.ph;
    $('.clear', f).disabled = !(s?.set && s.source === '.env');
  }
}
async function loadKeyStatus() {
  try { renderKeyStatus(await keysApi('GET', '/api/keys/status')); } catch (ex) { keysMsg(ex.message, true); }
}
async function afterKeyChange(r, text) { renderKeyStatus(r.status); keysMsg(text); loadWallets(); }
$('#ar-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (file.size > 60_000) throw new Error('that file is too large to be an Arweave key file');
    let jwk;
    try { jwk = JSON.parse(await file.text()); } catch { throw new Error('that file is not JSON; pick your Arweave key file'); }
    if (jwk?.kty !== 'RSA' || !jwk.n || !jwk.d) throw new Error('that file is not an Arweave key file (no RSA key inside)');
    const r = await keysApi('POST', '/api/keys/arweave', { jwk });
    jwk = null;
    await afterKeyChange(r, `Arweave key imported: address ${r.address}`);
  } catch (ex) { keysMsg(ex.message, true); }
});
$('#ar-remove').addEventListener('click', async () => {
  if (!(await confirmDialog('Remove the Arweave key?', ['Blanks the Arweave key in .env. Keep a backup of your key file: without it the wallet cannot be recovered.'], 'Remove'))) return;
  try { await afterKeyChange(await keysApi('DELETE', '/api/keys/arweave'), 'Arweave key removed from .env'); } catch (ex) { keysMsg(ex.message, true); }
});
for (const f of $$('#keys-card form[data-field]')) {
  const label = $('.keyname', f).firstChild.textContent.trim();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = $('input[name="v"]', f);
    if (!inp.value.trim()) { keysMsg(`${label}: enter a value, or use Clear`, true); return; }
    try { const r = await keysApi('POST', '/api/keys', { [f.dataset.field]: inp.value }); inp.value = ''; await afterKeyChange(r, `${label} saved`); } catch (ex) { keysMsg(ex.message, true); }
  });
  $('.clear', f).addEventListener('click', async () => {
    try { await afterKeyChange(await keysApi('POST', '/api/keys', { [f.dataset.field]: '' }), `${label} cleared`); } catch (ex) { keysMsg(ex.message, true); }
  });
}
$('#topup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sol = Number(e.target.sol.value);
  const box = $('#topup-quote');
  box.replaceChildren(h('p', { class: 'hint' }, 'Getting a quote…'));
  try {
    const { quote, token } = await api('/api/topup/quote', { sol });
    box.replaceChildren(h('p', {}, `${solf(sol)} devnet SOL → about ${credits(quote.winc)} test credits.`),
      h('button', { type: 'button', class: 'danger', onclick: async () => {
        if (!(await confirmDialog('Send devnet SOL?', [`Sends ${solf(sol)} devnet SOL from ${quote.address} to Turbo for ≈ ${credits(quote.winc)} test credits.`], 'Send'))) return;
        try { await api('/api/topup', { sol, token }); box.replaceChildren(h('p', { class: 'hint' }, '● Top-up running; see the console. Balances refresh when it ends.')); setConsole(true); } catch (ex) { box.append(err(ex.message)); }
      } }, 'Top up…'));
  } catch (ex) { box.replaceChildren(err(ex.message)); }
});

$('#topup-ar-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const ar = Number(e.target.ar.value);
  const box = $('#topup-ar-quote');
  box.replaceChildren(h('p', { class: 'hint' }, 'Getting a quote…'));
  try {
    const { quote, token } = await api('/api/topup-ar/quote', { ar });
    box.replaceChildren(h('p', {}, `${ar} AR → about ${credits(quote.winc)} mainnet credits. Your wallet has ${nf(quote.walletAr, 6)} AR.`),
      quote.walletAr < ar ? err('Not enough AR in the wallet for this amount (plus the network fee).') : h('button', { type: 'button', class: 'danger', onclick: async () => {
        if (!(await confirmDialog('Send real AR?', [`Sends ${ar} AR (real money) from your Arweave wallet to Turbo for ≈ ${credits(quote.winc)} mainnet credits.`, 'Credits appear after the Arweave transfer confirms (usually minutes).'], 'Send AR'))) return;
        try { await api('/api/topup-ar', { ar, token }); box.replaceChildren(h('p', { class: 'hint' }, '● AR top-up running; see the console. Balances refresh when it ends.')); setConsole(true); } catch (ex) { box.append(err(ex.message)); }
      } }, 'Top up with AR…'));
  } catch (ex) { box.replaceChildren(err(ex.message)); }
});

// ---------------------------------------------------------------- Find tab
const findForm = $('#find-form');
function setGateways() {
  const list = meta.gateways[findForm.network.value];
  findForm.gateway.replaceChildren(...list.map((g) => h('option', { value: g }, g.replace('https://', ''))));
}
findForm.network.addEventListener('change', setGateways);
function prefill(x, nullifier) {
  findForm.network.value = x.network; setGateways();
  findForm.nullifier.value = nullifier ?? x.nullifier; findForm.electionId.value = x.electionId ?? ''; findForm.owner.value = x.owner ?? '';
}
function buildFindExamples() {
  const ex = meta.examples;
  const rows = [...(ex.mainnet ? [{ label: 'Mainnet: your stored proof (local.config.json)', x: ex.mainnet, n: ex.mainnet.nullifier }] : []), ...[ex.rows[0], ex.rows.at(-1)].filter((r, i, a) => r && a.indexOf(r) === i).flatMap((r) => r.nullifiers.slice(0, 1).map((n) => ({ label: `Test run ${pow(r.exp)} (${r.run})`, x: r, n })))];
  $('#find-examples').replaceChildren(h('h3', {}, 'Examples'), table([
    { h: 'Source', v: (r) => r.label, l: true }, { h: 'Nullifier', v: (r) => `${r.n.slice(0, 16)}…`, mono: true, l: true },
    { h: '', v: (r) => ({ text: h('button', { type: 'button', onclick: () => prefill(r.x, r.n) }, 'Use') }) },
  ], rows));
  if (ex.mainnet) prefill(ex.mainnet); else setGateways();
  findForm.pay402.disabled = !meta.evm;
}
// Pick a voter from a run's receipts.csv (what each voter would hold after the election).
const pickForm = $('#pick-form');
let pickOffset = 0;
function buildPicker() {
  const runs = resultsList.filter((r) => r.receipts);
  $('#pick-box').hidden = !runs.length;
  pickForm.run.replaceChildren(...runs.map((r) => h('option', { value: r.dir }, `${when(r.started)} — ${(r.methods ?? []).join(', ')} ${pow(r.minExp)}…${pow(r.maxExp)}`)));
}
async function loadReceipts() {
  const box = $('#pick-result');
  if (!pickForm.run.value) return;
  const qs = new URLSearchParams({ offset: pickOffset, limit: 10, q: pickForm.q.value.trim() });
  if (pickForm.exp.value) qs.set('exp', pickForm.exp.value);
  try {
    const r = await api(`/api/results/${pickForm.run.value}/receipts?${qs}`);
    if (!r.rows.length) { box.replaceChildren(h('p', { class: 'hint' }, r.note ?? 'No receipt matches.')); return; }
    box.replaceChildren(
      table([
        { h: 'Size', v: (x) => pow(x.exp), l: true }, { h: 'Nullifier', v: (x) => `${x.nullifier.slice(0, 20)}…`, mono: true, l: true },
        { h: 'Election id', v: (x) => x.electionId, mono: true, l: true },
        { h: '', v: (x) => ({ text: h('button', { type: 'button', onclick: () => prefill({ network: x.gateway.includes('ar-io.dev') ? 'dev' : 'main', electionId: x.electionId, owner: x.publisher }, x.nullifier) }, 'Use') }) },
      ], r.rows),
      h('div', { class: 'actions' },
        h('button', { type: 'button', disabled: pickOffset === 0, onclick: () => { pickOffset = Math.max(0, pickOffset - 10); loadReceipts(); } }, '◂ Previous'),
        h('span', { class: 'hint' }, `${nf(pickOffset + 1)}–${nf(pickOffset + r.rows.length)} of ${nf(r.total)}`),
        h('button', { type: 'button', disabled: pickOffset + r.rows.length >= r.total, onclick: () => { pickOffset += 10; loadReceipts(); } }, 'Next ▸')));
  } catch (ex) { box.replaceChildren(err(ex.message)); }
}
pickForm.addEventListener('submit', (e) => { e.preventDefault(); pickOffset = 0; loadReceipts(); });

findForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = findForm;
  const box = $('#find-result');
  box.replaceChildren(h('p', { class: 'hint' }, '● Searching…'));
  try {
    const r = await api('/api/find', { network: f.network.value, gateway: f.gateway.value, nullifier: f.nullifier.value, electionId: f.electionId.value, owner: f.owner.value, pay402: f.pay402.checked, maxUsdc: Number(f.maxUsdc.value) });
    if (!r.indexId) { box.replaceChildren(err(`${r.note} (search took ${secs(r.findMs)})`)); return; }
    box.replaceChildren(table([
      { h: 'Gateway', v: () => r.gateway.replace('https://', ''), l: true }, { h: 'Found', v: () => ({ text: '✓ 1 proof', cls: 'ok' }) },
      { h: 'Search', v: () => secs(r.findMs) }, { h: 'Download', v: () => secs(r.downloadMs) }, { h: 'Total', v: () => secs(r.totalMs) },
      { h: 'Proof size', v: () => `${nf(r.size / 1000, 1)} KB` }, { h: 'Downloaded', v: () => `${nf(r.downloadedBytes / 1000, 1)} KB in ${r.chunks} chunks + index` },
      { h: 'Matches local original', v: () => (r.matchesLocal == null ? 'no local copy' : yesno(r.matchesLocal)) },
      ...(r.paidUsdc != null ? [{ h: 'x402 paid', v: () => `${usdc(r.paidUsdc)} USDC` }] : []),
    ], [r]),
    r.paymentAsked ? h('p', { class: 'warn' }, `Served by ${r.gateway.replace('https://', '')}; switched because ${Object.entries(r.paymentAsked).map(([g, a]) => `${g.replace('https://', '')} asked for payment (${a})`).join(', ')}. Mainnet reads are never paid.`) : '',
    table([{ h: 'Index item', v: () => r.indexId, mono: true, l: true }, { h: 'SHA-256 of the proof', v: () => r.sha256, mono: true, l: true }], [r]),
    h('p', {}, h('a', { href: `/api/proof/${r.indexId}`, download: '' }, 'Download proof (.bin)')));
  } catch (ex) { box.replaceChildren(err(ex.message)); }
});

// ---------------------------------------------------------------- start
(async () => {
  try {
    meta = await api('/api/meta');
    buildMethods();
    await loadProofs();
    runForm.dispatchEvent(new Event('input'));
    buildFindExamples();
    loadResults().then(buildPicker); // in the background: the tab switch below must not wait for it
  } catch (ex) { $('main').prepend(err(`could not load: ${ex.message}`)); }
  // #tab or #results/<run dir> opens that tab (and run) directly.
  const [tab, dir] = location.hash.slice(1).split('/');
  showTab(['run', 'results', 'wallets', 'find'].includes(tab) ? tab : store.get('tab', 'run'));
  if (tab === 'results' && dir) openResult(decodeURIComponent(dir));
})();
