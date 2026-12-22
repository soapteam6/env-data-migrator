import {
  analyze, describeType, isSourceMappable, isDestWritable, suggestDest, effectiveOptionMap, isLookup, isChoice,
} from './shared/compat.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STORE = 'migrator.plan';
const blankPlan = () => ({ name: '', source: { env: '', tenant: '' }, dest: { env: '', tenant: '' }, tables: [] });

const S = {
  conn: { source: null, dest: null },
  tables: { source: new Map(), dest: new Map() },
  cols: { source: new Map(), dest: new Map() },
  plan: blankPlan(),
  sel: 0,
  open: new Set(),
  filter: { text: '', show: 'all' },
  job: null,
  timer: null,
};

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: { 'X-Migrator-Token': window.MIGRATOR_TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, bad ? 9000 : 4000);
}

function save() {
  localStorage.setItem(STORE, JSON.stringify(S.plan));
}

const sideName = side => (side === 'dest' ? 'destination' : 'source');
const tableLabel = (side, name) => {
  const t = S.tables[side].get(name);
  return `${esc(t?.displayName ?? name)} <code>${esc(name)}</code>`;
};
const planTableMap = () => {
  const m = {};
  for (const t of S.plan.tables) m[t.source] ??= t.dest;
  return m;
};

// ───────────────────────── Environments ─────────────────────────

function renderEnv(side) {
  const box = $(`.env[data-side="${side}"]`);
  const c = S.conn[side];
  const status = $('.env-status', box);
  box.classList.toggle('connected', !!c);
  if (!c) { status.innerHTML = ''; return; }
  const same = S.conn.source && S.conn.dest && S.conn.source.url === S.conn.dest.url;
  status.innerHTML = `<div class="ok-line"><strong>${esc(c.name)}</strong></div>
    <div class="hint">${esc(c.url.replace('https://', ''))}${c.user ? ` · signed in as ${esc(c.user)}` : ''} · ${S.tables[side].size} tables</div>
    ${same ? '<div class="note warn">Source and destination are the same environment.</div>' : ''}`;
}

function fillTableLists() {
  for (const [side, id, input] of [['source', 'dl-src-tables', 'add-src'], ['dest', 'dl-dst-tables', 'add-dst']]) {
    $(`#${id}`).innerHTML = [...S.tables[side].values()].map(t => `<option value="${esc(t.logicalName)}" label="${esc(t.displayName)}"></option>`).join('');
    $(`#${input}`).placeholder = S.conn[side] ? 'Type a table name' : `Connect the ${sideName(side)} first`;
  }
}

async function adopt(side, conn) {
  S.conn[side] = conn;
  const idBox = $(`.env[data-side="${side}"] .env-id`);
  if (!idBox.value) idBox.value = conn.envId ?? conn.url;
  S.cols[side] = new Map();
  S.tables[side] = new Map((await api(`tables?side=${side}`)).map(t => [t.logicalName, t]));
  renderEnv('source');
  renderEnv('dest');
  fillTableLists();
  renderTableList();
  renderEditor();
}

async function connect(side) {
  const box = $(`.env[data-side="${side}"]`);
  const btn = $('.connect', box);
  const env = $('.env-id', box).value.trim();
  const tenant = $('.tenant', box).value.trim();
  if (!env) return toast('Enter an environment ID first.', true);
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  $('.env-status', box).innerHTML = '';
  try {
    const conn = await api('connect', { method: 'POST', body: { side, env, tenant } });
    S.plan[side] = { env, tenant };
    save();
    await adopt(side, conn);
  } catch (e) {
    S.conn[side] = null;
    box.classList.remove('connected');
    $('.env-status', box).innerHTML = `<div class="note block">${esc(e.message)}</div>`;
  }
  btn.disabled = false;
  btn.textContent = 'Connect';
}

// ───────────────────────── Tables ─────────────────────────

function mappedCount(tm) {
  return tm.columns.filter(c => c.dest).length;
}

function renderTableList() {
  const el = $('#table-list');
  if (!S.plan.tables.length) { el.innerHTML = ''; return; }
  el.innerHTML = S.plan.tables.map((tm, i) => `
    <div class="tm ${i === S.sel ? 'sel' : ''}" data-i="${i}" role="button" tabindex="0">
      <span class="ord">${i + 1}</span>
      <span class="tm-name">${tableLabel('source', tm.source)} <span class="arr">→</span> ${tableLabel('dest', tm.dest)}</span>
      <span class="hint">${mappedCount(tm)} column${mappedCount(tm) === 1 ? '' : 's'} mapped</span>
      <span class="tm-actions">
        <button class="quiet" data-act="up" title="Run earlier" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="quiet" data-act="down" title="Run later" ${i === S.plan.tables.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="quiet" data-act="remove" title="Remove this table mapping">Remove</button>
      </span>
    </div>`).join('');
}

async function ensureCols(side, table) {
  if (!S.cols[side].has(table)) {
    const list = await api(`columns?side=${side}&table=${encodeURIComponent(table)}`);
    S.cols[side].set(table, new Map(list.map(c => [c.name, c])));
  }
  return S.cols[side].get(table);
}

async function addTable() {
  const src = $('#add-src').value.trim().toLowerCase();
  const dst = $('#add-dst').value.trim().toLowerCase();
  if (!S.conn.source || !S.conn.dest) return toast('Connect both environments first.', true);
  if (!S.tables.source.has(src)) return toast(`No table named “${src}” in the source.`, true);
  if (!S.tables.dest.has(dst)) return toast(`No table named “${dst}” in the destination.`, true);
  if (S.plan.tables.some(t => t.source === src && t.dest === dst)) return toast('That table mapping is already in the plan.', true);
  const tm = { source: src, dest: dst, mode: 'upsert-id', onExisting: 'update', matchOn: [], filter: '', limit: '', columns: [], constants: [] };
  S.plan.tables.push(tm);
  S.sel = S.plan.tables.length - 1;
  S.open.clear();
  $('#add-src').value = '';
  $('#add-dst').value = '';
  renderTableList();
  $('#editor').innerHTML = '<p class="empty">Loading columns…</p>';
  try {
    const [sc, dc] = await Promise.all([ensureCols('source', src), ensureCols('dest', dst)]);
    const n = autoMap(tm, sc, dc);
    toast(n ? `${n} columns matched by name. Review them below.` : 'No columns share a name; map them below.');
  } catch (e) {
    toast(e.message, true);
  }
  save();
  renderTableList();
  renderEditor();
}

function autoMap(tm, sCols, dCols) {
  const ctx = { tableMap: planTableMap() };
  const taken = new Set(tm.columns.filter(c => c.dest).map(c => c.dest));
  let n = 0;
  for (const sc of sCols.values()) {
    if (!isSourceMappable(sc)) continue;
    const existing = tm.columns.find(c => c.source === sc.name);
    if (existing?.dest) continue;
    const dest = suggestDest(sc, dCols, ctx);
    if (!dest || taken.has(dest)) continue;
    taken.add(dest);
    if (existing) existing.dest = dest; else tm.columns.push({ source: sc.name, dest, opts: {} });
    n++;
  }
  return n;
}

// ───────────────────────── Column editor ─────────────────────────

const current = () => S.plan.tables[S.sel];
const LEVEL_LABEL = { ok: 'Compatible', info: 'Compatible', warn: 'Check', block: 'Cannot map' };

function check(tm, sc, dCols) {
  const m = tm.columns.find(x => x.source === sc.name);
  if (!m?.dest) return { m, dc: null, a: null };
  const dc = dCols.get(m.dest);
  if (!dc) return { m, dc: null, a: { level: 'block', notes: [{ level: 'block', text: `There is no column named “${m.dest}” in the destination table.` }] } };
  const a = analyze(sc, dc, m.opts ?? {}, { tableMap: planTableMap() });
  if (tm.columns.filter(x => x.dest === m.dest).length > 1 || (tm.constants ?? []).some(k => k.dest === m.dest)) {
    a.notes.unshift({ level: 'block', text: 'Something else already fills this destination column.' });
    a.level = 'block';
  }
  return { m, dc, a };
}

function rowHtml(tm, sc, dCols) {
  const { m, dc, a } = check(tm, sc, dCols);
  const open = S.open.has(sc.name) && dc;
  const notes = a ? a.notes.map(n => `<div class="note ${n.level}">${esc(n.text)}</div>`).join('') : '';
  return `<tbody data-src="${esc(sc.name)}" class="lvl-${a?.level ?? 'none'}">
    <tr>
      <td><div class="cn">${esc(sc.display)}${sc.isPrimaryId ? ' <span class="tag">row ID</span>' : ''}${sc.isPrimaryName ? ' <span class="tag">name</span>' : ''}</div><code>${esc(sc.name)}</code></td>
      <td><span class="chip">${esc(describeType(sc))}</span></td>
      <td class="arr">→</td>
      <td><input class="dest-in" list="dl-dest-cols" value="${esc(m?.dest ?? '')}" placeholder="not mapped" spellcheck="false" aria-label="Destination column for ${esc(sc.name)}">
        ${dc ? `<div class="under">${esc(dc.display)}</div>` : ''}</td>
      <td>${dc ? `<span class="chip">${esc(describeType(dc))}</span>` : ''}</td>
      <td class="notes">${a ? `<span class="badge ${a.level}">${LEVEL_LABEL[a.level]}</span>` : ''}${notes}</td>
      <td>${dc && a.level !== 'block' ? `<button class="quiet opt-btn" aria-expanded="${!!open}">Options</button>` : ''}</td>
    </tr>
    ${open ? `<tr class="opts"><td colspan="7">${optionsHtml(sc, dc, m)}</td></tr>` : ''}
  </tbody>`;
}

function optionsHtml(sc, dc, m) {
  const o = m.opts ?? {};
  const sel = (key, value, choices) => `<select data-opt="${key}">${choices.map(([v, l]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  let html = `<label>If a value does not fit ${sel('onBad', o.onBad ?? 'adjust', [
    ['adjust', 'Make it fit where possible (truncate, round), otherwise leave blank'],
    ['null', 'Leave the column blank'],
    ['skip', 'Skip the whole row'],
  ])}</label>`;
  if (isLookup(dc.type) && isLookup(sc.type)) {
    html += `<label>Find the related row by ${sel('lookup', o.lookup ?? 'auto', [
      ['auto', 'Row ID, then name (recommended)'],
      ['id', 'Same row ID only'],
      ['name', 'Name only'],
    ])}</label>`;
  }
  const choiceLike = t => isChoice(t) || t === 'multichoice';
  if (choiceLike(sc.type) && choiceLike(dc.type) && sc.options?.length) {
    const map = effectiveOptionMap(sc, dc, o);
    html += `<div class="optmap"><div class="hint">Match each source choice to a destination choice</div>${sc.options.map(so => `
      <div class="optrow"><span>${esc(so.label)} <code>${esc(so.value)}</code></span><span class="arr">→</span>
        <select data-optmap="${esc(so.value)}"><option value="">No match</option>${(dc.options ?? []).map(d => `<option value="${esc(d.value)}" ${map[so.value] === d.value ? 'selected' : ''}>${esc(d.label)} (${esc(d.value)})</option>`).join('')}</select>
      </div>`).join('')}</div>`;
  }
  return `<div class="opts-box">${html}</div>`;
}

const AUTO_FILLED = new Set(['ownerid', 'statecode', 'statuscode', 'transactioncurrencyid']);

function summaryHtml(tm, sCols, dCols) {
  const filled = new Set([...tm.columns.filter(c => c.dest).map(c => c.dest), ...(tm.constants ?? []).map(k => k.dest)]);
  let warn = 0, block = 0;
  for (const m of tm.columns) {
    if (!m.dest) continue;
    const sc = sCols.get(m.source);
    const level = sc ? check(tm, sc, dCols).a?.level : 'block';
    if (level === 'warn') warn++;
    if (level === 'block') block++;
  }
  const gone = tm.columns.filter(m => m.dest && !sCols.get(m.source)).map(m => m.source);
  const required = [...dCols.values()].filter(d => (d.required === 'SystemRequired' || d.required === 'ApplicationRequired')
    && d.create && isDestWritable(d) && !filled.has(d.name) && !AUTO_FILLED.has(d.name));
  const total = [...sCols.values()].filter(isSourceMappable).length;
  return `<div class="summary">
    <span><strong>${filled.size}</strong> destination columns filled from ${total} source columns</span>
    ${warn ? `<span class="badge warn">${warn} to check</span>` : ''}
    ${block ? `<span class="badge block">${block} cannot map</span>` : ''}
  </div>
  ${block ? '<div class="note block">Fix or clear the mappings marked “Cannot map” before running.</div>' : ''}
  ${gone.length ? `<div class="note block">These mapped source columns no longer exist: ${gone.map(esc).join(', ')}. <button class="quiet" id="drop-gone">Remove them</button></div>` : ''}
  ${required.length ? `<div class="note warn">The destination expects a value in these columns and nothing fills them yet. Select one to give it a fixed value:
    ${required.map(d => `<button class="chip-btn" data-fix="${esc(d.name)}" title="${esc(d.name)}">${esc(d.display)}</button>`).join(' ')}</div>` : ''}`;
}

function visible(tm, sc, dCols) {
  const { text, show } = S.filter;
  const m = tm.columns.find(x => x.source === sc.name);
  if (text) {
    const hay = `${sc.display} ${sc.name} ${m?.dest ?? ''}`.toLowerCase();
    if (!hay.includes(text.toLowerCase())) return false;
  }
  if (show === 'mapped') return !!m?.dest;
  if (show === 'unmapped') return !m?.dest;
  if (show === 'attention') { const l = check(tm, sc, dCols).a?.level; return l === 'warn' || l === 'block'; }
  return true;
}

function renderGrid() {
  const tm = current();
  const sCols = S.cols.source.get(tm.source), dCols = S.cols.dest.get(tm.dest);
  const rows = [...sCols.values()].filter(isSourceMappable).filter(sc => visible(tm, sc, dCols));
  $$('#grid tbody[data-src]').forEach(b => b.remove());
  $('#grid').insertAdjacentHTML('beforeend', rows.map(sc => rowHtml(tm, sc, dCols)).join(''));
  $('#grid-count').textContent = `${rows.length} shown`;
}

function refreshRows(names) {
  const tm = current();
  const sCols = S.cols.source.get(tm.source), dCols = S.cols.dest.get(tm.dest);
  for (const name of new Set(names)) {
    const el = $(`#grid tbody[data-src="${CSS.escape(name)}"]`);
    const sc = sCols.get(name);
    if (el && sc) el.outerHTML = rowHtml(tm, sc, dCols);
  }
  $('#summary').innerHTML = summaryHtml(tm, sCols, dCols);
  renderTableList();
}

function constantsHtml(tm) {
  return `<h4>Fixed values</h4>
    <p class="hint">Give a destination column the same value on every row. For a lookup, enter <code>table:row-id</code>.</p>
    ${(tm.constants ?? []).map((k, i) => `<div class="const" data-k="${i}">
      <input class="k-dest" list="dl-dest-cols" value="${esc(k.dest)}" placeholder="Destination column" spellcheck="false" aria-label="Destination column">
      <span class="arr">=</span>
      <input class="k-val" value="${esc(k.value)}" placeholder="Value" aria-label="Fixed value">
      <button class="quiet k-del">Remove</button></div>`).join('')}
    <button id="k-add">Add a fixed value</button>`;
}

async function renderEditor() {
  const ed = $('#editor');
  const tm = current();
  if (!tm) { ed.innerHTML = '<p class="empty">Add a table mapping to start mapping columns.</p>'; return; }
  if (!S.conn.source || !S.conn.dest) { ed.innerHTML = '<p class="empty">Connect both environments to edit this mapping.</p>'; return; }
  let sCols, dCols;
  try {
    if (!S.cols.source.has(tm.source) || !S.cols.dest.has(tm.dest)) ed.innerHTML = '<p class="empty">Loading columns…</p>';
    [sCols, dCols] = await Promise.all([ensureCols('source', tm.source), ensureCols('dest', tm.dest)]);
  } catch (e) {
    ed.innerHTML = `<div class="note block">${esc(e.message)}</div>`;
    return;
  }
  if (current() !== tm) return;
  $('#dl-dest-cols').innerHTML = [...dCols.values()].filter(isDestWritable)
    .map(d => `<option value="${esc(d.name)}" label="${esc(d.display)} · ${esc(describeType(d))}"></option>`).join('');
  const opt = (v, l, cur) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`;
  const mode = tm.mode ?? 'upsert-id';
  ed.innerHTML = `
    <h3 class="ed-title">${tableLabel('source', tm.source)} <span class="arr">→</span> ${tableLabel('dest', tm.dest)}</h3>
    <div class="settings">
      <label>How rows are written<select data-set="mode">
        ${opt('upsert-id', 'Keep the source row IDs (safe to run again)', mode)}
        ${opt('match', 'Match existing rows on chosen columns', mode)}
        ${opt('create', 'Always create new rows', mode)}</select></label>
      ${mode === 'match' ? `<label>Match on destination columns<input data-set="matchOn" value="${esc((tm.matchOn ?? []).join(', '))}" placeholder="e.g. emailaddress1" spellcheck="false"></label>` : ''}
      ${mode !== 'create' ? `<label>If the row already exists<select data-set="onExisting">
        ${opt('update', 'Update it', tm.onExisting ?? 'update')}${opt('skip', 'Leave it alone', tm.onExisting ?? 'update')}</select></label>` : ''}
      <label>Only source rows where <span class="hint">OData filter, optional</span><input data-set="filter" value="${esc(tm.filter ?? '')}" placeholder="e.g. statecode eq 0" spellcheck="false"></label>
      <label>Row limit <span class="hint">optional</span><input data-set="limit" type="number" min="1" value="${esc(tm.limit ?? '')}" placeholder="all rows"></label>
    </div>
    ${mode === 'create' ? '<div class="note warn">Running this more than once creates duplicate rows.</div>' : ''}
    <div id="summary">${summaryHtml(tm, sCols, dCols)}</div>
    <div class="toolbar">
      <input id="col-search" type="search" placeholder="Find a column" value="${esc(S.filter.text)}" aria-label="Find a column">
      <select id="col-show" aria-label="Which columns to show">
        ${opt('all', 'All source columns', S.filter.show)}${opt('mapped', 'Mapped', S.filter.show)}
        ${opt('unmapped', 'Not mapped', S.filter.show)}${opt('attention', 'Needs attention', S.filter.show)}</select>
      <span id="grid-count" class="hint"></span>
      <span class="spacer"></span>
      <button id="automap">Match by name</button>
      <button id="clearmap" class="quiet">Clear all</button>
    </div>
    <div class="grid-wrap"><table id="grid">
      <thead><tr><th>Source column</th><th>Type</th><th></th><th>Destination column</th><th>Type</th><th>Compatibility</th><th></th></tr></thead>
      <tbody id="grid-body" hidden></tbody>
    </table></div>
    <div id="constants">${constantsHtml(tm)}</div>`;
  renderGrid();
}

function onEditorChange(e) {
  const tm = current();
  if (!tm) return;
  const t = e.target;
  const body = t.closest('tbody[data-src]');
  if (t.matches('.dest-in')) {
    const src = body.dataset.src;
    const value = t.value.trim().toLowerCase();
    let m = tm.columns.find(c => c.source === src);
    const old = m?.dest;
    if (!m) { m = { source: src, dest: '', opts: {} }; tm.columns.push(m); }
    if (old !== value) m.opts = {};
    m.dest = value;
    if (!value) { tm.columns = tm.columns.filter(c => c !== m); S.open.delete(src); }
    save();
    refreshRows([src, ...tm.columns.filter(c => c.dest && (c.dest === value || c.dest === old)).map(c => c.source)]);
  } else if (t.dataset.opt || t.dataset.optmap !== undefined) {
    const m = tm.columns.find(c => c.source === body.dataset.src);
    m.opts ??= {};
    if (t.dataset.opt) m.opts[t.dataset.opt] = t.value;
    else (m.opts.optionMap ??= {})[t.dataset.optmap] = t.value === '' ? null : Number(t.value);
    save();
    refreshRows([m.source]);
  } else if (t.dataset.set) {
    const key = t.dataset.set;
    tm[key] = key === 'matchOn' ? t.value.split(/[,\s]+/).map(x => x.trim().toLowerCase()).filter(Boolean) : t.value;
    save();
    if (key === 'mode') renderEditor();
  } else if (t.id === 'col-show') {
    S.filter.show = t.value;
    renderGrid();
  } else if (t.matches('.k-dest, .k-val')) {
    const k = tm.constants[Number(t.closest('.const').dataset.k)];
    if (t.matches('.k-dest')) k.dest = t.value.trim().toLowerCase(); else k.value = t.value;
    save();
    refreshRows(tm.columns.filter(c => c.dest === k.dest).map(c => c.source));
  }
}

function onEditorClick(e) {
  const tm = current();
  if (!tm) return;
  const t = e.target.closest('button');
  if (!t) return;
  const sCols = S.cols.source.get(tm.source), dCols = S.cols.dest.get(tm.dest);
  const redrawConstants = () => { $('#constants').innerHTML = constantsHtml(tm); refreshRows([]); };
  if (t.matches('.opt-btn')) {
    const src = t.closest('tbody').dataset.src;
    S.open.has(src) ? S.open.delete(src) : S.open.add(src);
    refreshRows([src]);
  } else if (t.id === 'automap') {
    const n = autoMap(tm, sCols, dCols);
    save();
    toast(n ? `${n} more columns matched by name.` : 'Nothing more to match by name.');
    renderGrid();
    refreshRows([]);
  } else if (t.id === 'clearmap') {
    tm.columns = [];
    S.open.clear();
    save();
    renderGrid();
    refreshRows([]);
  } else if (t.id === 'drop-gone') {
    tm.columns = tm.columns.filter(m => sCols.get(m.source));
    save();
    refreshRows([]);
  } else if (t.dataset.fix) {
    (tm.constants ??= []).push({ dest: t.dataset.fix, value: '' });
    save();
    redrawConstants();
    $('#constants .const:last-of-type .k-val')?.focus();
  } else if (t.id === 'k-add') {
    (tm.constants ??= []).push({ dest: '', value: '' });
    save();
    redrawConstants();
  } else if (t.matches('.k-del')) {
    tm.constants.splice(Number(t.closest('.const').dataset.k), 1);
    save();
    redrawConstants();
  }
}

// ───────────────────────── Run ─────────────────────────

const KIND = {
  'too-long': 'Text too long', 'out-of-range': 'Out of range', rounded: 'Not a whole number', 'unmapped-choice': 'Choice with no match',
  'not-a-number': 'Not a number', 'not-a-date': 'Not a date', 'not-a-guid': 'Not a GUID', 'lookup-not-found': 'Related row not found',
  'status-mismatch': 'Status and reason disagree', 'status-not-applied': 'Status not applied',
};
const STATE = { pending: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Stopped' };

function cleanPlan() {
  return {
    ...S.plan,
    concurrency: Number($('#concurrency').value) || 4,
    bypassPlugins: $('#bypass').checked,
    tables: S.plan.tables.map(t => ({
      ...t,
      columns: t.columns.filter(c => c.dest),
      constants: (t.constants ?? []).filter(k => k.dest && k.value !== ''),
    })),
  };
}

async function blockedMappings() {
  const out = [];
  for (const tm of S.plan.tables) {
    const [sCols, dCols] = await Promise.all([ensureCols('source', tm.source), ensureCols('dest', tm.dest)]);
    for (const m of tm.columns) {
      if (!m.dest) continue;
      const sc = sCols.get(m.source);
      if (!sc || check(tm, sc, dCols).a?.level === 'block') out.push(`${tm.source}.${m.source} → ${m.dest}`);
    }
  }
  return out;
}

async function prepare(dryRun) {
  if (!S.conn.source || !S.conn.dest) return toast('Connect both environments first.', true);
  if (!S.plan.tables.length) return toast('Add at least one table mapping first.', true);
  try {
    const blocked = await blockedMappings();
    if (blocked.length) return toast(`Fix these mappings first: ${blocked.slice(0, 4).join('; ')}${blocked.length > 4 ? '…' : ''}`, true);
  } catch (e) {
    return toast(e.message, true);
  }
  if (dryRun) return start(true);
  const d = S.conn.dest;
  $('#results').innerHTML = `<div class="confirm">
    <p><strong>This writes to ${esc(d.name)}</strong> (${esc(d.url.replace('https://', ''))}).</p>
    <p>${S.plan.tables.map(t => `${esc(t.source)} → ${esc(t.dest)}`).join(', ')}. Rows that already exist are handled the way each table says. There is no undo.</p>
    <button id="confirm-go" class="primary">Write to ${esc(d.name)}</button> <button id="confirm-no" class="quiet">Cancel</button>
  </div>`;
  $('#confirm-go').focus();
}

async function start(dryRun) {
  try {
    S.job = await api('run', { method: 'POST', body: { plan: cleanPlan(), dryRun, sampleLimit: Number($('#sample').value) || 200, confirmUrl: S.conn.dest.url } });
  } catch (e) {
    return toast(e.message, true);
  }
  renderJob();
  clearInterval(S.timer);
  S.timer = setInterval(poll, 1000);
}

async function poll() {
  try {
    S.job = await api(`jobs/${S.job.id}`);
  } catch { return; }
  renderJob();
  if (S.job.state !== 'running') clearInterval(S.timer);
}

function renderJob() {
  const j = S.job;
  const running = j.state === 'running';
  $('#run-cancel').hidden = !running;
  $('#run-check').disabled = $('#run-go').disabled = running;
  const verb = j.dryRun ? ['Would create', 'Would update'] : ['Created', 'Updated'];
  const head = running ? (j.dryRun ? 'Checking… nothing is being written.' : 'Migration running…')
    : j.state === 'cancelled' ? 'Stopped before finishing.'
    : j.dryRun ? 'Check finished. Nothing was written.' : j.state === 'failed' ? 'Finished with errors.' : 'Migration finished.';
  const d = j.deferred;
  const tables = j.tables.map(t => {
    const pct = t.total ? Math.min(100, Math.round((t.read / t.total) * 100)) : t.state === 'done' ? 100 : 0;
    return `<div class="res st-${t.state}">
      <div class="res-head"><strong>${esc(t.source)} → ${esc(t.dest)}</strong><span class="badge ${t.state === 'failed' ? 'block' : t.state === 'done' ? 'ok' : ''}">${STATE[t.state]}</span></div>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <div class="stats">
        <span><b>${t.read}</b>${t.total != null ? ` of ${t.total}${t.totalIsFloor ? '+' : ''}` : ''} read</span>
        <span><b>${t.created}</b> ${verb[0].toLowerCase()}</span><span><b>${t.updated}</b> ${verb[1].toLowerCase()}</span>
        <span><b>${t.skipped}</b> skipped</span><span class="${t.failed ? 'bad' : ''}"><b>${t.failed}</b> failed</span>
      </div>
      ${t.error ? `<div class="note block">${esc(t.error)}</div>` : ''}
      ${t.issues.length ? `<table class="issues"><thead><tr><th>Destination column</th><th>Problem</th><th>Rows</th><th>What happens</th><th>Examples</th></tr></thead><tbody>
        ${t.issues.map(i => `<tr><td><code>${esc(i.column)}</code></td><td>${esc(KIND[i.kind] ?? i.kind)}</td><td>${i.count}</td><td>${esc(i.outcome ?? '')}</td><td>${i.examples.map(esc).join('<br>')}</td></tr>`).join('')}
      </tbody></table>` : ''}
      ${t.errors.length ? `<details ${t.errors.length <= 5 ? 'open' : ''}><summary>${t.failed} row${t.failed === 1 ? '' : 's'} failed${t.failed > t.errors.length ? ` (first ${t.errors.length} shown)` : ''}</summary>
        <ul class="errors">${t.errors.map(x => `<li><code>${esc(x.id)}</code> ${esc(x.message)}</li>`).join('')}</ul></details>` : ''}
    </div>`;
  }).join('');
  $('#results').innerHTML = `<div class="job-head ${j.state}">
      <strong>${head}</strong>
      ${j.error ? `<div class="note block">${esc(j.error)}</div>` : ''}
      ${d.queued ? `<div class="hint">${j.dryRun
        ? `${d.queued} lookups point at rows that are created later in the run; they are linked in a final pass.`
        : `${d.queued} lookups waited for rows created later: ${d.linked} linked${d.unresolved ? `, ${d.unresolved} could not be linked` : ''}.`}</div>` : ''}
      ${j.hasLog ? `<a href="/api/jobs/${esc(j.id)}/log?t=${window.MIGRATOR_TOKEN}">Download the full log</a>` : ''}
    </div>${tables}`;
}

// ───────────────────────── Plans ─────────────────────────

function applyPlan(plan) {
  S.plan = { ...blankPlan(), ...plan };
  S.sel = 0;
  S.open.clear();
  for (const side of ['source', 'dest']) {
    const box = $(`.env[data-side="${side}"]`);
    $('.env-id', box).value = S.plan[side]?.env ?? '';
    $('.tenant', box).value = S.plan[side]?.tenant ?? '';
  }
  $('#plan-name').value = S.plan.name ?? '';
  save();
  renderTableList();
  renderEditor();
}

async function refreshPlans() {
  try {
    const names = await api('plans');
    $('#plan-load').innerHTML = `<option value="">Open plan…</option>${names.map(n => `<option>${esc(n)}</option>`).join('')}`;
  } catch { /* not critical */ }
}

async function savePlan() {
  const name = $('#plan-name').value.trim();
  if (!name) return toast('Give the plan a name first.', true);
  S.plan.name = name;
  save();
  try {
    await api(`plans/${encodeURIComponent(name)}`, { method: 'PUT', body: S.plan });
    toast(`Saved “${name}”.`);
    refreshPlans();
  } catch (e) {
    toast(e.message, true);
  }
}

// ───────────────────────── Wiring ─────────────────────────

function wire() {
  $$('.env').forEach(box => {
    $('.connect', box).addEventListener('click', () => connect(box.dataset.side));
    $('.env-id', box).addEventListener('keydown', e => { if (e.key === 'Enter') connect(box.dataset.side); });
  });
  $('#add-table').addEventListener('click', addTable);
  $('#add-src').addEventListener('change', e => {
    const v = e.target.value.trim().toLowerCase();
    if (S.tables.dest.has(v) && !$('#add-dst').value) $('#add-dst').value = v;
  });
  $('#add-dst').addEventListener('keydown', e => { if (e.key === 'Enter') addTable(); });

  $('#table-list').addEventListener('click', e => {
    const item = e.target.closest('.tm');
    if (!item) return;
    const i = Number(item.dataset.i);
    const act = e.target.closest('button')?.dataset.act;
    const list = S.plan.tables;
    const selected = current();
    if (act === 'remove') list.splice(i, 1);
    else if (act === 'up') [list[i - 1], list[i]] = [list[i], list[i - 1]];
    else if (act === 'down') [list[i + 1], list[i]] = [list[i], list[i + 1]];
    if (act) S.sel = Math.max(0, list.indexOf(selected)); else S.sel = i;
    if (!act || act === 'remove') S.open.clear();
    save();
    renderTableList();
    if (!act || act === 'remove') renderEditor();
  });
  $('#table-list').addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.tm')) { e.preventDefault(); e.target.click(); }
  });

  const ed = $('#editor');
  ed.addEventListener('change', onEditorChange);
  ed.addEventListener('click', onEditorClick);
  ed.addEventListener('input', e => {
    if (e.target.id === 'col-search') { S.filter.text = e.target.value; renderGrid(); }
  });

  $('#run-check').addEventListener('click', () => prepare(true));
  $('#run-go').addEventListener('click', () => prepare(false));
  $('#run-cancel').addEventListener('click', () => S.job && api(`jobs/${S.job.id}/cancel`, { method: 'POST' }).catch(e => toast(e.message, true)));
  $('#results').addEventListener('click', e => {
    if (e.target.id === 'confirm-go') start(false);
    if (e.target.id === 'confirm-no') $('#results').innerHTML = '';
  });

  $('#plan-save').addEventListener('click', savePlan);
  $('#plan-new').addEventListener('click', () => applyPlan({ ...blankPlan(), source: S.plan.source, dest: S.plan.dest }));
  $('#plan-load').addEventListener('change', async e => {
    const name = e.target.value;
    e.target.value = '';
    if (!name) return;
    try {
      applyPlan(await api(`plans/${encodeURIComponent(name)}`));
      toast(`Opened “${name}”.${S.conn.source && S.conn.dest ? '' : ' Connect both environments to continue.'}`);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function init() {
  wire();
  try { applyPlan(JSON.parse(localStorage.getItem(STORE)) ?? blankPlan()); } catch { applyPlan(blankPlan()); }
  refreshPlans();
  try {
    const st = await api('status');
    $('#account').textContent = st.account.signedIn
      ? `Signed in to Azure CLI as ${st.account.user}`
      : 'Azure CLI is not signed in. Run “az login --allow-no-subscriptions” in a terminal, then reload this page.';
    $('#account').classList.toggle('bad', !st.account.signedIn);
    for (const side of ['source', 'dest']) if (st[side]) await adopt(side, st[side]).catch(() => {});
    if (st.account.signedIn) {
      api('environments').then(list => {
        $('#envlist').innerHTML = list.filter(e => e.envId).map(e => `<option value="${esc(e.envId)}" label="${esc(e.name)} · ${esc(String(e.url).replace('https://', ''))}"></option>`).join('');
      }).catch(() => {});
    }
  } catch (e) {
    $('#account').textContent = e.message;
  }
}

init();
