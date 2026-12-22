// Minimal Dataverse Web API client with retry on throttling and transient failures.

export class DvError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class DataverseClient {
  /** getToken(force) must return a bearer token for this environment. */
  constructor({ url, getToken, retryScale = 1000 }) {
    this.url = url.replace(/\/+$/, '');
    this.base = `${this.url}/api/data/v9.2/`;
    this.getToken = getToken;
    this.retryScale = retryScale;
  }

  async request(method, path, { body, headers = {} } = {}) {
    const url = /^https?:/i.test(path) ? path : this.base + path;
    let refresh = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(refresh);
      refresh = false;
      let res;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'OData-MaxVersion': '4.0',
            'OData-Version': '4.0',
            ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
            ...headers,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        if (attempt < 4) { await sleep(this.retryScale * 2 ** attempt); continue; }
        throw new DvError(0, 'network', `Could not reach ${new URL(url).host}: ${e.cause?.message ?? e.message}`);
      }
      if ([429, 502, 503, 504].includes(res.status) && attempt < 6) {
        const after = Number(res.headers.get('retry-after'));
        await res.arrayBuffer().catch(() => {});
        await sleep(after > 0 ? after * 1000 : this.retryScale * 2 ** attempt);
        continue;
      }
      if (res.status === 401 && attempt < 1) { await res.arrayBuffer().catch(() => {}); refresh = true; continue; }
      const text = await res.text();
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch { /* not JSON */ } }
      if (!res.ok) {
        throw new DvError(res.status, data?.error?.code ?? null, data?.error?.message ?? (text.slice(0, 300) || res.statusText));
      }
      return { status: res.status, data, headers: res.headers };
    }
  }

  async get(path, headers) {
    return (await this.request('GET', path, { headers })).data;
  }

  /** Follow @odata.nextLink until the collection is exhausted. */
  async getAll(path, headers) {
    const rows = [];
    let next = path;
    while (next) {
      const data = await this.get(next, headers);
      rows.push(...(data.value ?? []));
      next = data['@odata.nextLink'] ?? null;
    }
    return rows;
  }
}
