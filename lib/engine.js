// The migration engine: reads source rows, converts each mapped value, resolves lookups, writes to the destination.
// A dry run does everything except write.
import { appendFile } from 'node:fs/promises';
import { analyze, makeConverter, isLookup } from '../public/shared/compat.js';
import { getTables, getColumns } from './metadata.js';

const FMT = '@OData.Community.Display.V1.FormattedValue';
const LOOKUP_TABLE = '@Microsoft.Dynamics.CRM.lookuplogicalname';
// Tables whose rows are matched on a business key rather than by ID or display name.
const SPECIAL_KEY = { systemuser: 'domainname', transactioncurrency: 'isocurrencycode' };
const MAX_ERRORS_KEPT = 50;

export function newJob(id, plan, dryRun) {
  return {
    id, dryRun, state: 'running', startedAt: Date.now(), finishedAt: null, error: null, cancelled: false,
    tables: plan.tables.map(t => ({
      source: t.source, dest: t.dest, state: 'pending', total: null, read: 0,
      created: 0, updated: 0, skipped: 0, failed: 0, issues: [], errors: [], error: null,
    })),
    deferred: { queued: 0, linked: 0, unresolved: 0 },
  };
}

export async function runJob({ plan, dryRun, src, dst, job, logPath, sampleLimit }) {
  const log = logPath ? entry => appendFile(logPath, JSON.stringify(entry) + '\n').catch(() => {}) : () => {};
  try {
    const [srcTables, dstTables] = await Promise.all([getTables(src), getTables(dst)]);
    const tableMap = {};
    for (const t of plan.tables) tableMap[t.source] ??= t.dest;
    const resolver = new Resolver({ src: src.client, dst: dst.client, srcTables, dstTables, tableMap });
    const deferred = [];
    const ctx = { plan, dryRun, src, dst, job, log, srcTables, dstTables, tableMap, resolver, deferred, sampleLimit };

    for (let i = 0; i < plan.tables.length && !job.cancelled; i++) {
      const st = job.tables[i];
      st.state = 'running';
      try {
        await runTable(ctx, i);
        st.state = job.cancelled ? 'cancelled' : 'done';
      } catch (e) {
        st.state = 'failed';
        st.error = e.message;
        log({ table: st.source, level: 'fatal', message: e.message });
      }
    }
    if (!dryRun && !job.cancelled && deferred.length) await linkDeferred(ctx);
    job.state = job.cancelled ? 'cancelled' : job.tables.some(t => t.state === 'failed') ? 'failed' : 'done';
  } catch (e) {
    job.state = 'failed';
    job.error = e.message;
  }
  job.finishedAt = Date.now();
}

async function runTable(ctx, index) {
  const { plan, dryRun, src, dst, job, log, srcTables, dstTables, tableMap, resolver, deferred } = ctx;
  const tm = plan.tables[index];
  const st = job.tables[index];
  const sT = srcTables.get(tm.source), dT = dstTables.get(tm.dest);
  if (!sT) throw new Error(`Table ${tm.source} does not exist in the source environment.`);
  if (!dT) throw new Error(`Table ${tm.dest} does not exist in the destination environment.`);
  const [sCols, dCols] = await Promise.all([getColumns(src, tm.source), getColumns(dst, tm.dest)]);
  const mode = tm.mode ?? 'upsert-id';
  const onExisting = tm.onExisting ?? 'update';

  // Resolve the mappings into ready-to-run column plans.
  const cols = [];
  const seenDest = new Set();
  for (const m of tm.columns ?? []) {
    if (!m.dest) continue;
    const sc = sCols.get(m.source), dc = dCols.get(m.dest);
    if (!sc) throw new Error(`Source column ${tm.source}.${m.source} no longer exists.`);
    if (!dc) throw new Error(`Destination column ${tm.dest}.${m.dest} no longer exists.`);
    if (seenDest.has(m.dest)) throw new Error(`Destination column ${m.dest} is mapped more than once.`);
    seenDest.add(m.dest);
    const check = analyze(sc, dc, m.opts ?? {}, { tableMap });
    if (check.level === 'block') throw new Error(`${m.source} → ${m.dest}: ${check.notes.find(n => n.level === 'block').text}`);
    cols.push({
      sc, dc, opts: m.opts ?? {}, policy: m.opts?.onBad ?? 'adjust',
      key: isLookup(sc.type) ? `_${sc.name}_value` : sc.name,
      conv: isLookup(dc.type) ? null : makeConverter(sc, dc, m.opts ?? {}),
    });
  }
  if (!cols.length && !(tm.constants ?? []).length) throw new Error('No columns are mapped for this table.');

  // Fixed values for destination columns that have no source.
  const fixed = { body: {}, vals: {}, state: null, status: null };
  for (const k of tm.constants ?? []) {
    if (!k.dest) continue;
    const dc = dCols.get(k.dest);
    if (!dc) throw new Error(`Destination column ${tm.dest}.${k.dest} no longer exists.`);
    if (seenDest.has(k.dest)) throw new Error(`Destination column ${k.dest} has both a mapping and a fixed value.`);
    seenDest.add(k.dest);
    if (isLookup(dc.type)) {
      const [a, b] = String(k.value).split(':').map(x => x.trim());
      const table = b ? a : dc.targets?.[0];
      const id = b ?? a;
      const nav = dc.navProps?.[table];
      if (!nav || !dstTables.get(table)) throw new Error(`Fixed value for ${k.dest} must be "table:guid" naming one of ${dc.targets?.join(', ')}.`);
      fixed.body[`${nav}@odata.bind`] = `/${dstTables.get(table).entitySetName}(${id})`;
      fixed.vals[dc.name] = { lookup: id };
      continue;
    }
    const r = makeConverter({ type: 'string', name: '(fixed value)' }, dc, {})(k.value, null);
    if (r.issue) throw new Error(`Fixed value for ${k.dest}: ${r.issue.msg}.`);
    if (dc.type === 'state') fixed.state = r.value;
    else if (dc.type === 'status') fixed.status = r.value;
    else { fixed.body[dc.name] = r.value; fixed.vals[dc.name] = r.value; }
  }

  const matchOn = mode === 'match' ? (tm.matchOn ?? []).filter(Boolean) : [];
  if (mode === 'match') {
    if (!matchOn.length) throw new Error('Write mode "match on columns" needs at least one destination column to match on.');
    for (const name of matchOn) {
      if (!dCols.get(name)) throw new Error(`Match column ${name} does not exist in ${tm.dest}.`);
      if (!seenDest.has(name)) throw new Error(`Match column ${name} must be mapped or given a fixed value.`);
    }
  }
  const dStatus = [...dCols.values()].find(c => c.type === 'status');
  const laterTables = new Set(plan.tables.slice(index).map(t => t.dest));

  const issues = new Map();
  const issue = (column, kind, msg, id, outcome) => {
    const k = `${column}|${kind}`;
    let e = issues.get(k);
    if (!e) { e = { column, kind, outcome, count: 0, examples: [] }; issues.set(k, e); st.issues.push(e); }
    e.count++;
    if (e.examples.length < 3) e.examples.push(msg);
    log({ table: tm.source, id, level: 'warning', column, kind, message: msg });
  };

  async function transform(row) {
    const id = row[sT.primaryId];
    const body = { ...fixed.body }, vals = { ...fixed.vals }, later = [];
    let state = fixed.state, status = fixed.status;
    for (const c of cols) {
      if (isLookup(c.dc.type)) {
        const refId = row[c.key];
        if (refId == null) continue;
        const refTable = row[c.key + LOOKUP_TABLE] ?? (c.sc.targets?.length === 1 ? c.sc.targets[0] : null);
        const name = row[c.key + FMT];
        const r = await resolver.resolve(refTable, refId, c.opts.lookup ?? 'auto', name);
        let hit = r.hit, reason = r.reason;
        if (hit && !c.dc.navProps?.[hit.table]) { reason = `the destination column does not accept ${hit.table} rows`; hit = null; }
        if (!hit) {
          if (r.destTable && c.dc.navProps?.[r.destTable] && laterTables.has(r.destTable)) {
            later.push({ column: c.dc.name, refTable, refId, name, strategy: c.opts.lookup ?? 'auto' });
            continue;
          }
          issue(c.dc.name, 'lookup-not-found', `${name ?? refId} (${refTable ?? 'unknown table'}): ${reason}`, id, c.policy === 'skip' ? 'Row skipped' : 'Left blank');
          if (c.policy === 'skip') return { skip: true };
          continue;
        }
        body[`${c.dc.navProps[hit.table]}@odata.bind`] = `/${dstTables.get(hit.table).entitySetName}(${hit.id})`;
        vals[c.dc.name] = { lookup: hit.id };
        continue;
      }
      const r = c.conv(row[c.key], row[c.key + FMT]);
      let value = r.value;
      if (r.issue) {
        const fits = c.policy === 'adjust' && 'adjusted' in r;
        issue(c.dc.name, r.issue.kind, r.issue.msg, id, c.policy === 'skip' ? 'Row skipped'
          : !fits ? 'Left blank' : r.issue.kind === 'too-long' ? 'Truncated' : r.issue.kind === 'rounded' ? 'Rounded' : 'Kept the choices that match');
        if (c.policy === 'skip') return { skip: true };
        value = c.policy === 'adjust' && 'adjusted' in r ? r.adjusted : null;
      }
      if (c.dc.type === 'state') state = value;
      else if (c.dc.type === 'status') status = value;
      else { body[c.dc.name] = value; vals[c.dc.name] = value; }
    }

    // Status: active rows take their status reason on create; anything else is applied afterwards.
    let stateBody = null;
    if (status != null && dStatus) {
      const implied = dStatus.options?.find(o => o.value === status)?.state;
      if (state == null && implied != null) state = implied;
      else if (implied != null && state != null && implied !== state) {
        issue(dStatus.name, 'status-mismatch', `status reason ${status} does not belong to status ${state}; status reason left at its default`, id, 'Default status reason used');
        status = null;
      }
    }
    if (state != null && state !== 0) stateBody = { statecode: state, ...(status != null ? { statuscode: status } : {}) };
    else if (status != null) body.statuscode = status;
    return { id, body, vals, stateBody, later };
  }

  const pk = dT.primaryId;
  const set = dT.entitySetName;
  const writeHeaders = { Prefer: 'return=representation', ...(plan.bypassPlugins ? { 'MSCRM.BypassCustomPluginExecution': 'true' } : {}) };

  async function findMatch(vals) {
    const parts = matchOn.map(name => {
      const v = vals[name];
      const dc = dCols.get(name);
      if (v == null) return `${isLookup(dc.type) ? `_${name}_value` : name} eq null`;
      if (typeof v === 'object') return `_${name}_value eq ${v.lookup}`;
      if (typeof v === 'string' && dc.type !== 'datetime' && dc.type !== 'uniqueid') return `${name} eq '${v.replace(/'/g, "''")}'`;
      return `${name} eq ${v}`;
    });
    const found = await dst.client.get(`${set}?$select=${pk}&$filter=${encodeURIComponent(parts.join(' and '))}&$top=2`);
    if (found.value.length > 1) throw new Error(`More than one destination row matches ${matchOn.join(' + ')}.`);
    return found.value[0]?.[pk] ?? null;
  }

  /** Returns { action: 'created'|'updated'|'skipped', id }. */
  async function write(t) {
    if (mode === 'upsert-id') {
      if (dryRun) {
        const exists = await resolver.exists(tm.dest, t.id);
        return { action: !exists ? 'created' : onExisting === 'skip' ? 'skipped' : 'updated', id: t.id };
      }
      try {
        const r = await dst.client.request('PATCH', `${set}(${t.id})?$select=${pk}`, {
          body: t.body, headers: { ...writeHeaders, ...(onExisting === 'skip' ? { 'If-None-Match': '*' } : {}) },
        });
        return { action: r.status === 201 ? 'created' : 'updated', id: t.id };
      } catch (e) {
        if (e.status === 412 && onExisting === 'skip') return { action: 'skipped', id: t.id };
        throw e;
      }
    }
    const existing = mode === 'match' ? await findMatch(t.vals) : null;
    if (existing) {
      if (onExisting === 'skip') return { action: 'skipped', id: existing };
      if (!dryRun) await dst.client.request('PATCH', `${set}(${existing})?$select=${pk}`, { body: t.body, headers: { ...writeHeaders, 'If-Match': '*' } });
      return { action: 'updated', id: existing };
    }
    if (dryRun) return { action: 'created', id: null };
    const r = await dst.client.request('POST', `${set}?$select=${pk}`, { body: t.body, headers: writeHeaders });
    return { action: 'created', id: r.data?.[pk] ?? /\(([0-9a-f-]{36})\)\s*$/i.exec(r.headers.get('odata-entityid') ?? '')?.[1] ?? null };
  }

  async function processRow(row) {
    const srcId = row[sT.primaryId];
    try {
      const t = await transform(row);
      if (t.skip) { st.skipped++; return; }
      const res = await write(t);
      st[res.action]++;
      // Remember where this row went so lookups in later rows and tables can point at it.
      resolver.remember(tm.source, srcId, tm.dest, res.id ?? srcId, dryRun && !res.id);
      if (res.action === 'skipped') return;
      if (t.stateBody && !dryRun) {
        try {
          await dst.client.request('PATCH', `${set}(${res.id})`, { body: t.stateBody, headers: plan.bypassPlugins ? { 'MSCRM.BypassCustomPluginExecution': 'true' } : {} });
        } catch (e) {
          issue('statecode', 'status-not-applied', `row saved, but its status could not be set: ${e.message}`, srcId, 'Row saved as active');
        }
      }
      for (const d of t.later) {
        job.deferred.queued++;
        if (!dryRun) deferred.push({ ...d, tableIndex: index, source: tm.source, dest: tm.dest, destId: res.id, srcId });
      }
    } catch (e) {
      st.failed++;
      if (st.errors.length < MAX_ERRORS_KEPT) st.errors.push({ id: srcId, message: e.message });
      log({ table: tm.source, id: srcId, level: 'error', message: e.message });
    }
  }

  // Read the source page by page and write with a small worker pool.
  const select = [...new Set([sT.primaryId, ...cols.map(c => c.key)])];
  const limit = Math.min(...[tm.limit, ctx.sampleLimit].map(Number).filter(n => n > 0), Infinity);
  const pageSize = Math.min(500, limit);
  const concurrency = mode === 'match' ? 1 : Math.max(1, Math.min(Number(plan.concurrency) || 4, 16));
  let next = `${sT.entitySetName}?$select=${select.join(',')}&$count=true${tm.filter?.trim() ? `&$filter=${encodeURIComponent(tm.filter.trim())}` : ''}`;
  const readHeaders = { Prefer: `odata.include-annotations="*",odata.maxpagesize=${pageSize}` };
  while (next && !job.cancelled && st.read < limit) {
    const page = await src.client.get(next, readHeaders);
    if (st.total == null && typeof page['@odata.count'] === 'number') {
      st.total = Math.min(page['@odata.count'], limit);
      st.totalIsFloor = page['@odata.count'] >= 5000 && limit > 5000;
    }
    const rows = page.value.slice(0, limit - st.read);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      while (cursor < rows.length && !job.cancelled) {
        const row = rows[cursor++];
        await processRow(row);
        st.read++;
      }
    }));
    next = page['@odata.nextLink'] ?? null;
  }
  if (st.total == null || st.read > st.total || !next) st.total = st.read;
}

/** Second pass: fill in lookups whose target row did not exist yet when the row was written. */
async function linkDeferred({ job, log, plan, dst, dstTables, resolver, deferred, src }) {
  resolver.forgetMisses();
  for (const d of deferred) {
    if (job.cancelled) return;
    const st = job.tables[d.tableIndex];
    try {
      const dCols = await getColumns(dst, d.dest);
      const dc = dCols.get(d.column);
      const r = await resolver.resolve(d.refTable, d.refId, d.strategy, d.name);
      if (!r.hit || !dc.navProps?.[r.hit.table]) {
        job.deferred.unresolved++;
        const msg = `${d.name ?? d.refId} (${d.refTable}): ${r.reason ?? 'not found in the destination'}`;
        let e = st.issues.find(i => i.column === d.column && i.kind === 'lookup-not-found');
        if (!e) { e = { column: d.column, kind: 'lookup-not-found', outcome: 'Left blank', count: 0, examples: [] }; st.issues.push(e); }
        e.count++;
        if (e.examples.length < 3) e.examples.push(msg);
        log({ table: d.source, id: d.srcId, level: 'warning', column: d.column, kind: 'lookup-not-found', message: msg });
        continue;
      }
      await dst.client.request('PATCH', `${dstTables.get(d.dest).entitySetName}(${d.destId})`, {
        body: { [`${dc.navProps[r.hit.table]}@odata.bind`]: `/${dstTables.get(r.hit.table).entitySetName}(${r.hit.id})` },
        headers: { 'If-Match': '*', ...(plan.bypassPlugins ? { 'MSCRM.BypassCustomPluginExecution': 'true' } : {}) },
      });
      job.deferred.linked++;
    } catch (e) {
      job.deferred.unresolved++;
      log({ table: d.source, id: d.srcId, level: 'error', column: d.column, message: `could not link ${d.column}: ${e.message}` });
    }
  }
}

/** Finds the destination row that corresponds to a source row a lookup points at. */
class Resolver {
  constructor(o) {
    Object.assign(this, o);
    this.idMap = new Map();
    this.cache = new Map();
    this.keyCache = new Map();
  }

  remember(srcTable, srcId, destTable, destId, virtual = false) {
    this.idMap.set(`${srcTable}:${srcId}`.toLowerCase(), { table: destTable, id: destId, virtual });
  }

  forgetMisses() {
    this.cache.clear();
    this.keyCache.clear();
  }

  async exists(destTable, id) {
    const t = this.dstTables.get(destTable);
    try {
      await this.dst.get(`${t.entitySetName}(${id})?$select=${t.primaryId}`);
      return true;
    } catch (e) {
      if (e.status === 404) return false;
      throw e;
    }
  }

  /** Returns { hit: {table, id} | null, destTable, reason }. */
  async resolve(srcTable, id, strategy, nameHint) {
    if (!srcTable) return { hit: null, destTable: null, reason: 'the related table could not be determined' };
    const destTable = this.tableMap[srcTable] ?? srcTable;
    if (!this.dstTables.get(destTable)) return { hit: null, destTable: null, reason: `table ${destTable} does not exist in the destination` };
    const k = `${srcTable}:${id}`.toLowerCase();
    const known = this.idMap.get(k);
    if (known) return { hit: known, destTable };
    const ck = `${k}|${strategy}`;
    if (!this.cache.has(ck)) {
      this.cache.set(ck, this.lookup(srcTable, destTable, id, strategy, nameHint).catch(e => ({ hit: null, reason: e.message })));
    }
    return { ...(await this.cache.get(ck)), destTable };
  }

  async lookup(srcTable, destTable, id, strategy, nameHint) {
    const keyFirst = SPECIAL_KEY[srcTable] || srcTable === 'businessunit';
    const order = strategy === 'id' ? ['id'] : strategy === 'name' ? ['key'] : keyFirst ? ['key', 'id'] : ['id', 'key'];
    const reasons = {};
    for (const step of order) {
      if (step === 'id') {
        if (await this.exists(destTable, id)) return { hit: { table: destTable, id } };
        reasons.id = 'no destination row has the same ID';
      } else {
        const r = await this.byKey(srcTable, destTable, id, nameHint);
        if (r.id) return { hit: { table: destTable, id: r.id } };
        reasons.key = r.reason;
      }
    }
    // The name/key miss is the more useful explanation when both were tried.
    return { hit: null, reason: reasons.key ?? reasons.id ?? 'not found in the destination' };
  }

  async byKey(srcTable, destTable, id, nameHint) {
    const sT = this.srcTables.get(srcTable), dT = this.dstTables.get(destTable);
    if (!sT) return { reason: `table ${srcTable} is not readable in the source` };
    const sAttr = SPECIAL_KEY[srcTable] ?? sT.primaryName;
    const dAttr = SPECIAL_KEY[destTable] ?? dT.primaryName;
    if (!sAttr || !dAttr) return { reason: 'there is no name column to match on' };

    let value;
    if (srcTable === 'businessunit' && destTable === 'businessunit') {
      // The root business unit is usually named after the organisation, so match root to root.
      const row = await this.src.get(`businessunits(${id})?$select=name,_parentbusinessunitid_value`);
      if (row._parentbusinessunitid_value == null) {
        const root = await this.dst.get('businessunits?$select=businessunitid&$filter=_parentbusinessunitid_value eq null&$top=1');
        if (root.value[0]) return { id: root.value[0].businessunitid };
      }
      value = row.name;
    } else if (!SPECIAL_KEY[srcTable] && nameHint != null) {
      value = nameHint;
    } else {
      value = (await this.src.get(`${sT.entitySetName}(${id})?$select=${sAttr}`))[sAttr];
    }
    if (value == null || value === '') return { reason: 'the source row has no name to match on' };

    const ck = `${destTable}|${String(value).toLowerCase()}`;
    if (!this.keyCache.has(ck)) {
      const filter = encodeURIComponent(`${dAttr} eq '${String(value).replace(/'/g, "''")}'`);
      this.keyCache.set(ck, this.dst.get(`${dT.entitySetName}?$select=${dT.primaryId}&$filter=${filter}&$top=2`).then(r => r.value.map(x => x[dT.primaryId])));
    }
    const ids = await this.keyCache.get(ck);
    if (ids.length === 1) return { id: ids[0] };
    const what = SPECIAL_KEY[destTable] ? `has ${dAttr} “${value}”` : `is named “${value}”`;
    return { reason: ids.length ? `more than one ${destTable} row ${what}` : `no ${destTable} row ${what}` };
  }
}
