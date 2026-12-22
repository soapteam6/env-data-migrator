// Local web server for the Environment Data Migrator. Listens on 127.0.0.1 only.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { getToken, whoIsSignedIn } from './lib/auth.js';
import { DataverseClient } from './lib/dataverse.js';
import { getTables, getColumns, newCache } from './lib/metadata.js';
import { runJob, newJob } from './lib/engine.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PLANS = path.join(ROOT, 'plans');
const LOGS = path.join(ROOT, 'logs');
const PORT = Number(process.env.PORT) || 4780;
// Every API call must carry this token, so other sites open in the browser cannot drive the tool.
const TOKEN = crypto.randomBytes(24).toString('hex');
const DISCOVERY = 'https://globaldisco.crm.dynamics.com/';

const conns = {};
const jobs = new Map();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const PLAN_NAME = /^[\w\- ]{1,80}$/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function listEnvironments(tenant) {
  const token = await getToken(DISCOVERY, tenant);
  const res = await fetch(`${DISCOVERY}api/discovery/v2.0/Instances`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Could not list environments (${res.status}).`);
  return (await res.json()).value.map(i => ({
    envId: i.EnvironmentId, orgId: i.Id, name: i.FriendlyName, uniqueName: i.UniqueName, urlName: i.UrlName, url: i.Url, tenant: i.TenantId,
  }));
}

/** Turn what the user typed (environment ID, or an org URL) into a connection. */
async function connect(side, input, tenant) {
  const text = String(input ?? '').trim();
  if (!text) throw new HttpError(400, 'Enter an environment ID.');
  tenant = String(tenant ?? '').trim() || undefined;
  let found;
  // Demo mode only (npm run demo): practice environments served from this machine.
  const demo = process.env.MIGRATOR_TEST_TOKEN && /^http:\/\/127\.0\.0\.1:\d+$/.test(text);
  if (demo) {
    found = { url: text, name: `Practice environment ${text.split(':').pop()}`, envId: text };
  } else if (/^https?:\/\//i.test(text) || /\.dynamics\.[a-z.]+\/?$/i.test(text)) {
    const u = new URL(/^https?:/i.test(text) ? text : `https://${text}`);
    found = { url: `https://${u.host}`, name: u.host, envId: null };
  } else {
    const envs = await listEnvironments(tenant);
    const key = text.toLowerCase();
    found = envs.find(e => [e.envId, e.orgId, e.uniqueName, e.urlName].some(v => String(v ?? '').toLowerCase() === key));
    if (!found) {
      throw new HttpError(404, `No environment with ID "${text}" is visible to your account${tenant ? ` in tenant ${tenant}` : ''}. Check the ID (Power Platform admin center → Environments → Environment ID), sign in to the right tenant with "az login --tenant <id>", or paste the environment URL instead.`);
    }
  }
  const url = found.url.replace(/\/+$/, '');
  const client = new DataverseClient({ url, getToken: demo ? async () => process.env.MIGRATOR_TEST_TOKEN : force => getToken(url, tenant, force) });
  const who = await client.get('WhoAmI');
  let user = null;
  try { user = (await client.get(`systemusers(${who.UserId})?$select=fullname,domainname`)); } catch { /* optional */ }
  const conn = { side, url, tenant, envId: found.envId ?? text, name: found.name, client, cache: newCache(), user: user?.fullname ?? null, userName: user?.domainname ?? null };
  conns[side] = conn;
  return describe(conn);
}

const describe = c => c && { side: c.side, url: c.url, envId: c.envId, name: c.name, tenant: c.tenant ?? null, user: c.user, userName: c.userName };

function need(side) {
  if (side !== 'source' && side !== 'dest') throw new HttpError(400, 'side must be "source" or "dest".');
  if (!conns[side]) throw new HttpError(409, `Connect the ${side === 'dest' ? 'destination' : 'source'} environment first.`);
  return conns[side];
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 20 * 1024 * 1024) throw new HttpError(413, 'Request too large.');
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function snapshot(job) {
  const { cancelled, ...rest } = job;
  return { ...rest, hasLog: !!job.logPath, logPath: undefined };
}

async function api(req, url) {
  const p = url.pathname;
  const q = url.searchParams;
  const m = req.method;

  if (p === '/api/status' && m === 'GET') {
    return { account: await whoIsSignedIn(), source: describe(conns.source) ?? null, dest: describe(conns.dest) ?? null };
  }
  if (p === '/api/environments' && m === 'GET') return listEnvironments(q.get('tenant') || undefined);
  if (p === '/api/connect' && m === 'POST') {
    const b = await readBody(req);
    if (b.side !== 'source' && b.side !== 'dest') throw new HttpError(400, 'side must be "source" or "dest".');
    return connect(b.side, b.env, b.tenant);
  }
  if (p === '/api/tables' && m === 'GET') {
    const tables = await getTables(need(q.get('side')));
    return [...tables.values()].filter(t => !t.isIntersect).sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
  if (p === '/api/columns' && m === 'GET') {
    const cols = await getColumns(need(q.get('side')), q.get('table') ?? '');
    return [...cols.values()].sort((a, b) => a.display.localeCompare(b.display));
  }

  if (p === '/api/plans' && m === 'GET') {
    if (!existsSync(PLANS)) return [];
    return (await readdir(PLANS)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
  }
  const plan = /^\/api\/plans\/(.+)$/.exec(p);
  if (plan) {
    const name = decodeURIComponent(plan[1]);
    if (!PLAN_NAME.test(name)) throw new HttpError(400, 'Plan names may use letters, numbers, spaces, hyphens and underscores.');
    const file = path.join(PLANS, `${name}.json`);
    if (m === 'GET') {
      if (!existsSync(file)) throw new HttpError(404, 'No such plan.');
      return JSON.parse(await readFile(file, 'utf8'));
    }
    if (m === 'PUT') {
      await mkdir(PLANS, { recursive: true });
      await writeFile(file, JSON.stringify(await readBody(req), null, 2));
      return { saved: name };
    }
  }

  if (p === '/api/run' && m === 'POST') {
    const b = await readBody(req);
    const src = need('source'), dst = need('dest');
    if (!b.plan?.tables?.length) throw new HttpError(400, 'Add at least one table mapping first.');
    if ([...jobs.values()].some(j => j.state === 'running')) throw new HttpError(409, 'A run is already in progress.');
    const dryRun = b.dryRun !== false;
    if (!dryRun && b.confirmUrl !== dst.url) throw new HttpError(400, 'The destination changed since you confirmed. Review and start again.');
    const id = `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${dryRun ? 'check' : 'run'}`;
    const job = newJob(id, b.plan, dryRun);
    await mkdir(LOGS, { recursive: true });
    job.logPath = path.join(LOGS, `${id}.jsonl`);
    await writeFile(job.logPath, JSON.stringify({ started: new Date().toISOString(), dryRun, source: src.url, dest: dst.url }) + '\n');
    jobs.set(id, job);
    runJob({ plan: b.plan, dryRun, src, dst, job, logPath: job.logPath, sampleLimit: dryRun ? b.sampleLimit : undefined });
    return snapshot(job);
  }
  const jm = /^\/api\/jobs\/([\w-]+)(\/cancel|\/log)?$/.exec(p);
  if (jm) {
    const job = jobs.get(jm[1]);
    if (!job) throw new HttpError(404, 'No such run.');
    if (!jm[2] && m === 'GET') return snapshot(job);
    if (jm[2] === '/cancel' && m === 'POST') { job.cancelled = true; return snapshot(job); }
    if (jm[2] === '/log' && m === 'GET') return { file: job.logPath };
  }
  throw new HttpError(404, 'Not found.');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(body);
  };
  try {
    const host = String(req.headers.host ?? '');
    if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return send(403, 'Forbidden');

    if (url.pathname.startsWith('/api/')) {
      const given = req.headers['x-migrator-token'] ?? url.searchParams.get('t');
      if (given !== TOKEN) return send(401, JSON.stringify({ error: 'This page is out of date. Reload it.' }), { 'Content-Type': 'application/json' });
      const out = await api(req, url);
      if (out?.file) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Content-Disposition': `attachment; filename="${path.basename(out.file)}"` });
        return createReadStream(out.file).pipe(res);
      }
      return send(200, JSON.stringify(out), { 'Content-Type': 'application/json' });
    }

    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep) || !existsSync(file)) return send(404, 'Not found');
    let data = await readFile(file);
    if (rel === 'index.html') data = data.toString('utf8').replace('__TOKEN__', TOKEN);
    send(200, data, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  } catch (e) {
    const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    send(e instanceof HttpError ? status : 502, JSON.stringify({ error: e.message }), { 'Content-Type': 'application/json' });
  }
});

server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Close the other copy, or set PORT to another number.` : e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const address = `http://127.0.0.1:${PORT}/`;
  console.log(`Environment Data Migrator is running at ${address}\nPress Ctrl+C to stop.`);
  if (!process.argv.includes('--no-open')) {
    const cmd = process.platform === 'win32' ? `start "" "${address}"` : process.platform === 'darwin' ? `open "${address}"` : `xdg-open "${address}"`;
    exec(cmd, () => {});
  }
});
