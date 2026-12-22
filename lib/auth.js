// Tokens come from the Azure CLI (`az login`), so the tool never sees or stores a password.
import { execFile } from 'node:child_process';

const RESOURCE = /^https:\/\/[a-z0-9.-]+\/?$/i;
const TENANT = /^[a-z0-9.-]+$/i;
const cache = new Map();

function az(args) {
  const win = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    // Arguments are validated against strict patterns before they reach here, because .cmd needs a shell on Windows.
    execFile(win ? 'az.cmd' : 'az', args, { shell: win, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const text = String(stderr || err.message);
      if (err.code === 'ENOENT' || /not recognized|not found/i.test(text)) return reject(new Error('The Azure CLI (az) is not installed or not on PATH.'));
      if (/az login|AADSTS|No subscription found|not logged in/i.test(text)) {
        const first = text.split(/\r?\n/).find(l => /AADSTS|ERROR/.test(l)) ?? '';
        return reject(new Error(`Azure CLI could not get a token. Run "az login --allow-no-subscriptions" (add "--tenant <tenant id>" for another tenant), then try again. ${first}`.trim()));
      }
      reject(new Error(text.trim().split(/\r?\n/).slice(-3).join(' ')));
    });
  });
}

export async function getToken(resource, tenant, force = false) {
  if (!RESOURCE.test(resource)) throw new Error(`Not a valid service URL: ${resource}`);
  if (tenant && !TENANT.test(tenant)) throw new Error(`Not a valid tenant: ${tenant}`);
  const key = `${resource.toLowerCase()}|${tenant ?? ''}`;
  const hit = cache.get(key);
  if (hit && !force && hit.expires - Date.now() > 5 * 60_000) return hit.token;
  const args = ['account', 'get-access-token', '--resource', resource.replace(/\/$/, ''), '-o', 'json'];
  if (tenant) args.push('--tenant', tenant);
  const out = JSON.parse(await az(args));
  const expires = out.expires_on ? Number(out.expires_on) * 1000 : Date.now() + 45 * 60_000;
  cache.set(key, { token: out.accessToken, expires });
  return out.accessToken;
}

export async function whoIsSignedIn() {
  try {
    const out = JSON.parse(await az(['account', 'show', '-o', 'json']));
    return { signedIn: true, user: out.user?.name ?? null, tenant: out.tenantId ?? null };
  } catch (e) {
    return { signedIn: false, error: e.message };
  }
}
