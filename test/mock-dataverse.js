// An in-memory stand-in for the Dataverse Web API, strict enough to catch malformed writes.
import http from 'node:http';

const FMT = '@OData.Community.Display.V1.FormattedValue';
const LBL = text => ({ UserLocalizedLabel: { Label: text } });
const LOOKUPS = new Set(['Lookup', 'Owner', 'Customer']);

/**
 * tables: { logicalName: { set, pk, name, cols: { col: { t, max, min, maxv, options: [[value,label,state]], targets, behavior, create, update } } } }
 * rows:   { logicalName: [ { ...values, lookups as { col: [table, id] } } ] }
 */
export async function createMock(tables, rows = {}, { throttleEvery = 0 } = {}) {
  const store = new Map();
  const stats = { writes: 0, throttled: 0, requests: 0 };
  for (const [name, t] of Object.entries(tables)) {
    t.logicalName = name;
    t.cols[t.pk] = { t: 'Uniqueidentifier', pk: true };
    store.set(name, new Map());
    for (const r of rows[name] ?? []) store.get(name).set(r[t.pk], normalizeSeed(t, r));
  }
  const bySet = new Map(Object.values(tables).map(t => [t.set, t]));

  function normalizeSeed(t, r) {
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      if (LOOKUPS.has(t.cols[k]?.t) && Array.isArray(v)) out[`_${k}_value`] = { table: v[0], id: v[1] };
      else out[k] = v;
    }
    return out;
  }

  const fail = (status, message) => Object.assign(new Error(message), { status });

  function attrJson(t, name, c) {
    const a = {
      '@odata.type': `#Microsoft.Dynamics.CRM.${c.t}AttributeMetadata`,
      LogicalName: name, DisplayName: LBL(c.label ?? name), AttributeType: c.t, AttributeTypeName: { Value: `${c.t}Type` },
      RequiredLevel: { Value: c.required ?? 'None' }, IsValidForCreate: c.create ?? !c.pk, IsValidForUpdate: c.update ?? !c.pk,
      IsValidForRead: true, IsPrimaryId: !!c.pk, IsPrimaryName: name === t.name, AttributeOf: null, IsCustomAttribute: false, SourceType: c.sourceType ?? 0,
    };
    if (c.max != null) a.MaxLength = c.max;
    if (c.min != null) a.MinValue = c.min;
    if (c.maxv != null) a.MaxValue = c.maxv;
    if (c.t === 'DateTime') { a.DateTimeBehavior = { Value: c.behavior ?? 'UserLocal' }; a.Format = c.behavior === 'DateOnly' ? 'DateOnly' : 'DateAndTime'; }
    if (LOOKUPS.has(c.t)) a.Targets = c.targets;
    return a;
  }

  const navName = (col, c, target) => (c.t !== 'Owner' && c.targets.length > 1 ? `${col}_${target}` : col);

  function project(t, row, select) {
    const out = {};
    const names = select ?? Object.keys(t.cols).map(k => (LOOKUPS.has(t.cols[k].t) ? `_${k}_value` : k));
    for (const n of names) {
      const lk = /^_(.+)_value$/.exec(n);
      if (lk && LOOKUPS.has(t.cols[lk[1]]?.t)) {
        const ref = row[n];
        out[n] = ref?.id ?? null;
        if (ref) {
          out[`${n}@Microsoft.Dynamics.CRM.lookuplogicalname`] = ref.table;
          const target = store.get(ref.table)?.get(ref.id);
          if (target) out[n + FMT] = target[tables[ref.table].name];
        }
        continue;
      }
      const c = t.cols[n];
      if (!c) throw fail(400, `Could not find a property named '${n}' on type 'Microsoft.Dynamics.CRM.${t.logicalName}'.`);
      if (LOOKUPS.has(c.t)) throw fail(400, `Could not find a property named '${n}' on type 'Microsoft.Dynamics.CRM.${t.logicalName}'.`);
      out[n] = row[n] ?? null;
      const opt = c.options?.find(o => o[0] === out[n]);
      if (opt) out[n + FMT] = opt[1];
      if (c.t === 'Boolean' && out[n] != null) out[n + FMT] = out[n] ? 'Yes' : 'No';
    }
    return out;
  }

  function applyBody(t, row, body, creating) {
    for (const [k, v] of Object.entries(body)) {
      const bind = /^(.+)@odata\.bind$/.exec(k);
      if (bind) {
        const entry = Object.entries(t.cols).find(([col, c]) => LOOKUPS.has(c.t) && c.targets.some(tg => navName(col, c, tg) === bind[1]));
        if (!entry) throw fail(400, `An undeclared property '${bind[1]}' which only has property annotations in the payload was found.`);
        const m = /^\/(\w+)\(([0-9a-f-]{36})\)$/i.exec(v ?? '');
        if (!m) throw fail(400, `Bad bind value ${v}`);
        const target = bySet.get(m[1]);
        if (!target || !entry[1].targets.includes(target.logicalName) || navName(entry[0], entry[1], target.logicalName) !== bind[1]) throw fail(400, `Navigation property ${bind[1]} cannot reference ${m[1]}.`);
        if (!store.get(target.logicalName).has(m[2])) throw fail(404, `${target.logicalName} With Id = ${m[2]} Does Not Exist`);
        row[`_${entry[0]}_value`] = { table: target.logicalName, id: m[2] };
        continue;
      }
      const c = t.cols[k];
      if (!c || LOOKUPS.has(c.t)) throw fail(400, `Could not find a property named '${k}' on type 'Microsoft.Dynamics.CRM.${t.logicalName}'.`);
      if (v == null) { row[k] = null; continue; }
      if (creating && k === 'statecode') throw fail(400, 'statecode cannot be set on create in this mock.');
      switch (c.t) {
        case 'String': case 'Memo':
          if (typeof v !== 'string') throw fail(400, `${k}: expected Edm.String`);
          if (c.max && v.length > c.max) throw fail(400, `A validation error occurred. The length of the '${k}' attribute exceeded the maximum allowed length of '${c.max}'.`);
          break;
        case 'Integer':
          if (!Number.isInteger(v)) throw fail(400, `${k}: Cannot convert the literal '${v}' to the expected type 'Edm.Int32'.`);
          if ((c.min != null && v < c.min) || (c.maxv != null && v > c.maxv)) throw fail(400, `${k}: value ${v} is outside the valid range.`);
          break;
        case 'Decimal': case 'Money': case 'Double':
          if (typeof v !== 'number') throw fail(400, `${k}: expected a number`);
          break;
        case 'Boolean':
          if (typeof v !== 'boolean') throw fail(400, `${k}: expected Edm.Boolean`);
          break;
        case 'Picklist': case 'State': case 'Status':
          if (!c.options.some(o => o[0] === v)) throw fail(400, `A validation error occurred. The value ${v} of '${k}' is outside the valid range.`);
          break;
        case 'DateTime':
          if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw fail(400, `${k}: bad date`);
          if (c.behavior === 'DateOnly' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw fail(400, `${k}: expected Edm.Date`);
          break;
        default:
      }
      row[k] = v;
    }
  }

  function matches(t, row, filter) {
    return filter.split(/\s+and\s+/).every(part => {
      const m = /^(\S+)\s+eq\s+(.+)$/.exec(part.trim());
      if (!m) throw fail(400, `Unsupported filter: ${part}`);
      let actual = row[m[1]];
      if (actual && typeof actual === 'object') actual = actual.id;
      if (!/^_.+_value$/.test(m[1]) && !t.cols[m[1]]) throw fail(400, `Could not find a property named '${m[1]}'.`);
      const lit = m[2].trim();
      if (lit === 'null') return actual == null;
      if (lit.startsWith("'")) return String(actual ?? '').toLowerCase() === lit.slice(1, -1).replace(/''/g, "'").toLowerCase();
      return String(actual) === lit;
    });
  }

  async function handle(req, url, body) {
    const p = decodeURIComponent(url.pathname.replace('/api/data/v9.2/', ''));
    const q = url.searchParams;
    const prefer = String(req.headers.prefer ?? '');
    if (p === 'WhoAmI') return [200, { UserId: '00000000-0000-0000-0000-00000000aaaa', OrganizationId: 'org' }];

    if (p === 'EntityDefinitions') {
      return [200, { value: Object.values(tables).map(t => ({
        LogicalName: t.logicalName, DisplayName: LBL(t.label ?? t.logicalName), EntitySetName: t.set, PrimaryIdAttribute: t.pk,
        PrimaryNameAttribute: t.name, IsCustomEntity: false, IsIntersect: false, IsActivity: false, OwnershipType: 'UserOwned',
      })) }];
    }
    const md = /^EntityDefinitions\(LogicalName='(\w+)'\)\/(.+)$/.exec(p);
    if (md) {
      const t = tables[md[1]];
      if (!t) throw fail(404, 'Entity does not exist');
      if (md[2] === 'Attributes') return [200, { value: Object.entries(t.cols).map(([n, c]) => attrJson(t, n, c)) }];
      if (md[2] === 'ManyToOneRelationships') {
        const value = [];
        for (const [n, c] of Object.entries(t.cols)) {
          if (!LOOKUPS.has(c.t)) continue;
          for (const tg of c.t === 'Owner' ? ['owner'] : c.targets) value.push({ ReferencingAttribute: n, ReferencedEntity: tg, ReferencingEntityNavigationPropertyName: navName(n, c, tg) });
        }
        return [200, { value }];
      }
      const cast = /^Attributes\/Microsoft\.Dynamics\.CRM\.(\w+)AttributeMetadata$/.exec(md[2]);
      if (cast) {
        const value = Object.entries(t.cols).filter(([, c]) => c.t === cast[1]).map(([n, c]) => ({
          LogicalName: n,
          OptionSet: c.t === 'Boolean'
            ? { TrueOption: { Value: 1, Label: LBL('Yes') }, FalseOption: { Value: 0, Label: LBL('No') } }
            : { Options: (c.options ?? []).map(o => ({ Value: o[0], Label: LBL(o[1]), ...(c.t === 'Status' ? { State: o[2] ?? 0 } : {}) })) },
        }));
        return [200, { value }];
      }
      throw fail(404, 'Unknown metadata path');
    }

    const rec = /^(\w+)(?:\(([0-9a-f-]{36})\))?$/i.exec(p);
    const t = rec && bySet.get(rec[1]);
    if (!t) throw fail(404, `Resource not found for the segment '${p}'.`);
    const data = store.get(t.logicalName);
    const select = q.get('$select')?.split(',');
    const id = rec[2]?.toLowerCase();

    if (req.method === 'GET' && id) {
      const row = data.get(id);
      if (!row) throw fail(404, `${t.logicalName} With Id = ${id} Does Not Exist`);
      return [200, project(t, row, select)];
    }
    if (req.method === 'GET') {
      let list = [...data.values()];
      if (q.get('$filter')) list = list.filter(r => matches(t, r, q.get('$filter')));
      const total = list.length;
      const top = Number(q.get('$top')) || Infinity;
      const size = Math.min(Number(/odata\.maxpagesize=(\d+)/.exec(prefer)?.[1]) || 5000, top);
      const skip = Number(q.get('$skiptoken')) || 0;
      const page = list.slice(skip, skip + size).map(r => project(t, r, select));
      const out = { value: page };
      if (q.get('$count') === 'true') out['@odata.count'] = total;
      if (skip + size < Math.min(total, top)) {
        const next = new URL(url);
        next.searchParams.set('$skiptoken', String(skip + size));
        out['@odata.nextLink'] = next.toString();
      }
      return [200, out];
    }

    // Writes
    stats.writes++;
    if (throttleEvery && stats.writes % throttleEvery === 0) { stats.throttled++; throw Object.assign(fail(429, 'Number of requests exceeded the limit'), { headers: { 'Retry-After': '0' } }); }
    if (req.method === 'POST' && !id) {
      const newId = crypto.randomUUID();
      const row = { [t.pk]: newId, ...defaults(t) };
      applyBody(t, row, body, true);
      data.set(newId, row);
      return [201, project(t, row, select), { 'OData-EntityId': `${url.origin}/api/data/v9.2/${t.set}(${newId})` }];
    }
    if (req.method === 'PATCH' && id) {
      const existing = data.get(id);
      if (existing && req.headers['if-none-match'] === '*') throw fail(412, 'A record with matching key values already exists.');
      if (!existing && req.headers['if-match'] === '*') throw fail(404, `${t.logicalName} With Id = ${id} Does Not Exist`);
      const row = existing ? { ...existing } : { [t.pk]: id, ...defaults(t) };
      applyBody(t, row, body, !existing);
      data.set(id, row);
      if (!/return=representation/.test(prefer)) return [204, null];
      return [existing ? 200 : 201, project(t, row, select)];
    }
    throw fail(405, 'Method not allowed');
  }

  function defaults(t) {
    const d = {};
    if (t.cols.statecode) d.statecode = 0;
    if (t.cols.statuscode) d.statuscode = t.cols.statuscode.options.find(o => (o[2] ?? 0) === 0)[0];
    return d;
  }

  const server = http.createServer(async (req, res) => {
    stats.requests++;
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      if (req.headers.authorization !== 'Bearer test-token') throw fail(401, 'Unauthorized');
      const [status, data, headers = {}] = await handle(req, new URL(req.url, `http://${req.headers.host}`), body);
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(data == null ? '' : JSON.stringify(data));
    } catch (e) {
      res.writeHead(e.status ?? 500, { 'Content-Type': 'application/json', ...(e.headers ?? {}) });
      res.end(JSON.stringify({ error: { code: '0x0', message: e.message } }));
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, store, stats, close: () => new Promise(r => server.close(r)) };
}
