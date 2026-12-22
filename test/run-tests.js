// End-to-end tests of the engine against two mock environments with deliberately mismatched schemas.
import assert from 'node:assert/strict';
import { createMock } from './mock-dataverse.js';
import { id, sourceSchema, destSchema, sourceRows, destRows } from './fixtures.js';
import { DataverseClient } from '../lib/dataverse.js';
import { getColumns, newCache } from '../lib/metadata.js';
import { runJob, newJob } from '../lib/engine.js';
import { analyze, suggestDest } from '../public/shared/compat.js';

const accountMap = (extra = {}) => ({
  source: 'account', dest: 'account', mode: 'upsert-id', onExisting: 'update',
  columns: ['name', 'notes', 'employees', 'score', 'revenue', 'vip', 'industry', 'opened', 'legacyref', 'parentaccountid', 'primarycontactid', 'ownerid', 'statecode', 'statuscode']
    .map(c => ({ source: c, dest: c })).concat([{ source: 'createdon', dest: 'overriddencreatedon' }, { source: 'accountid', dest: 'sourceid' }]),
  ...extra,
});
const contactMap = (extra = {}) => ({
  source: 'contact', dest: 'contact', mode: 'match', matchOn: ['emailaddress1'], onExisting: 'update',
  columns: ['fullname', 'emailaddress1', 'parentcustomerid'].map(c => ({ source: c, dest: c })), ...extra,
});

async function setup(opts) {
  const s = await createMock(sourceSchema(), sourceRows());
  const d = await createMock(destSchema(), destRows(), opts);
  const conn = m => ({ url: m.url, cache: newCache(), client: new DataverseClient({ url: m.url, getToken: async () => 'test-token', retryScale: 1 }) });
  return { s, d, src: conn(s), dst: conn(d), close: () => Promise.all([s.close(), d.close()]) };
}

async function run(env, plan, dryRun = false, extra = {}) {
  const job = newJob('t', plan, dryRun);
  await runJob({ plan, dryRun, src: env.src, dst: env.dst, job, ...extra });
  return job;
}

const issueOf = (t, column, kind) => t.issues.find(i => i.column === column && i.kind === kind);
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('schema analysis flags incompatibilities before any data moves', async () => {
  const env = await setup();
  const sc = await getColumns(env.src, 'account'), dc = await getColumns(env.dst, 'account');
  const a = (s, d, o) => analyze(sc.get(s), dc.get(d), o, {});
  assert.equal(a('name', 'name').level, 'warn');
  assert.match(a('name', 'name').notes[0].text, /20 characters.*truncated/);
  assert.match(a('name', 'name', { onBad: 'skip' }).notes[0].text, /skipped/);
  assert.equal(a('score', 'score').level, 'warn');
  assert.match(a('industry', 'industry').notes.map(n => n.text).join(' '), /1 source choice has no match.*Other/);
  assert.equal(a('industry', 'industry', { optionMap: { 3: 200 } }).level, 'ok');
  assert.equal(a('opened', 'opened').level, 'warn');
  assert.equal(a('name', 'total').level, 'block');
  assert.equal(a('name', 'createdon').level, 'block');
  assert.equal(a('name', 'parentaccountid').level, 'block');
  assert.equal(a('primarycontactid', 'parentaccountid').level, 'block');
  assert.equal(analyze(sc.get('primarycontactid'), dc.get('parentaccountid'), {}, { tableMap: { contact: 'account' } }).level, 'info');
  assert.equal(a('vip', 'vip').level, 'ok');
  assert.equal(suggestDest(sc.get('createdon'), dc), 'overriddencreatedon');
  assert.equal(suggestDest(sc.get('name'), dc), 'name');
  assert.equal(suggestDest(sc.get('accountid'), dc), null);
  await env.close();
});

test('dry run reports problems and writes nothing', async () => {
  const env = await setup();
  const before = env.d.stats.writes;
  const job = await run(env, { tables: [accountMap(), contactMap()] }, true);
  assert.equal(job.state, 'done');
  assert.equal(env.d.stats.writes, before);
  assert.equal(env.d.store.get('account').size, 0);
  const [acc, con] = job.tables;
  assert.deepEqual([acc.read, acc.created, acc.failed], [3, 3, 0]);
  assert.deepEqual([con.created, con.updated], [1, 1]);
  assert.ok(issueOf(acc, 'name', 'too-long'));
  assert.ok(issueOf(acc, 'employees', 'out-of-range'));
  assert.ok(issueOf(acc, 'industry', 'unmapped-choice'));
  assert.ok(issueOf(acc, 'legacyref', 'not-a-date'));
  assert.ok(issueOf(acc, 'ownerid', 'lookup-not-found'));
  assert.equal(job.deferred.queued, 2);
  await env.close();
});

test('full run converts values, links lookups and survives throttling', async () => {
  const env = await setup({ throttleEvery: 4 });
  const plan = { tables: [accountMap(), contactMap()], concurrency: 3 };
  const job = await run(env, plan);
  assert.equal(job.state, 'done', JSON.stringify(job.tables.map(t => [t.error, t.errors])));
  const [acc, con] = job.tables;
  assert.deepEqual([acc.created, acc.updated, acc.failed], [3, 0, 0], JSON.stringify(acc.errors));
  assert.deepEqual([con.created, con.updated, con.failed], [1, 1, 0], JSON.stringify(con.errors));
  assert.ok(env.d.stats.throttled > 0);

  const A = env.d.store.get('account');
  const child = A.get(id(1)), parent = A.get(id(2)), obrien = A.get(id(3));
  assert.equal(child.name, 'Child Co');
  assert.equal(child.score, 5);
  assert.equal(child.vip, 10);
  assert.equal(child.industry, 100);
  assert.equal(child.opened, '2024-03-05');
  assert.equal(child.legacyref, '2020-01-02T00:00:00.000Z');
  assert.equal(child.overriddencreatedon, '2019-05-05T10:00:00Z');
  assert.equal(child.sourceid, id(1));
  assert.equal(child.revenue, 1500.5);
  assert.deepEqual(child._ownerid_value, { table: 'systemuser', id: id(701) });
  assert.deepEqual(child._parentaccountid_value, { table: 'account', id: id(2) });
  assert.equal(parent.name, 'A parent company wit');
  assert.equal(parent.notes.length, 30);
  assert.equal(parent.employees, null);
  assert.equal(parent.industry, null);
  assert.equal(parent.vip, 20);
  assert.equal(parent.legacyref, null);
  assert.equal(parent._ownerid_value, undefined);
  assert.deepEqual([parent.statecode, parent.statuscode], [1, 2]);
  assert.deepEqual([child.statecode, child.statuscode], [0, 1]);
  assert.equal(obrien.name, "O'Brien & Sons");

  const C = env.d.store.get('contact');
  assert.equal(C.size, 2);
  const sam = C.get(id(55)), pat = [...C.values()].find(c => c.emailaddress1 === 'pat@example.com');
  assert.equal(sam.fullname, 'Sam Roe');
  assert.deepEqual(pat._parentcustomerid_value, { table: 'account', id: id(1) });
  assert.deepEqual(sam._parentcustomerid_value, { table: 'contact', id: pat.contactid });
  // account.primarycontactid pointed at a contact that did not exist yet: linked in the second pass, to the new ID.
  assert.deepEqual(child._primarycontactid_value, { table: 'contact', id: pat.contactid });
  assert.deepEqual(job.deferred, { queued: 2, linked: 2, unresolved: 0 });

  // Running again updates in place instead of duplicating.
  const again = await run(env, plan);
  assert.deepEqual([again.tables[0].created, again.tables[0].updated], [0, 3]);
  assert.deepEqual([again.tables[1].created, again.tables[1].updated], [0, 2]);
  assert.equal(A.size, 3);
  assert.equal(C.size, 2);
  await env.close();
});

test('policies: skip row, skip existing, choice map, fixed values, filter and limit', async () => {
  const env = await setup();
  env.d.store.get('account').set(id(3), { accountid: id(3), name: 'Already here', statecode: 0, statuscode: 1 });
  const tm = accountMap({ onExisting: 'skip', constants: [{ dest: 'revenue', value: '42' }] });
  tm.columns = tm.columns.filter(c => !['revenue', 'legacyref'].includes(c.source));
  tm.columns.find(c => c.source === 'employees').opts = { onBad: 'skip' };
  tm.columns.find(c => c.source === 'industry').opts = { optionMap: { 3: 200 } };
  const job = await run(env, { tables: [tm] });
  const acc = job.tables[0];
  assert.deepEqual([acc.created, acc.skipped, acc.failed], [1, 2, 0], JSON.stringify(acc.errors));
  const A = env.d.store.get('account');
  assert.equal(A.get(id(3)).name, 'Already here');
  assert.equal(A.has(id(2)), false);
  assert.equal(A.get(id(1)).revenue, 42);
  // The parent was skipped, so the child's parent link stays unresolved; contact is not in this plan, so that miss is immediate.
  assert.equal(job.deferred.unresolved, 1);
  assert.equal(issueOf(acc, 'parentaccountid', 'lookup-not-found').count, 1);
  assert.equal(issueOf(acc, 'primarycontactid', 'lookup-not-found').count, 1);

  const limited = await run(env, { tables: [{ source: 'contact', dest: 'contact', mode: 'create', filter: "emailaddress1 eq 'pat@example.com'", columns: [{ source: 'fullname', dest: 'fullname' }] }] });
  assert.deepEqual([limited.tables[0].read, limited.tables[0].created], [1, 1]);
  const capped = await run(env, { tables: [accountMap()] }, true, { sampleLimit: 2 });
  assert.equal(capped.tables[0].read, 2);
  await env.close();
});

test('bad plans fail the table with a clear message, not the whole process', async () => {
  const env = await setup();
  const blocked = await run(env, { tables: [{ source: 'account', dest: 'account', columns: [{ source: 'name', dest: 'total' }] }, contactMap()] });
  assert.equal(blocked.state, 'failed');
  assert.match(blocked.tables[0].error, /Calculated column/);
  assert.equal(blocked.tables[1].state, 'done');
  const noKey = await run(env, { tables: [contactMap({ matchOn: [] })] });
  assert.match(noKey.tables[0].error, /at least one destination column/);
  await env.close();
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${String(e.stack ?? e).split('\n').slice(0, 6).join('\n      ')}`);
  }
}
console.log(failed ? `\n${failed} of ${tests.length} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
