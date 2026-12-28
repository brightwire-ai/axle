// Minimal HTTP plumbing on node:http: a path-pattern router, JSON bodies with a
// size cap, and typed errors. No framework; the surface is small and every
// route is listed in openapi.yaml.

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const MAX_BODY = 256 * 1024;

export function readJsonWithRaw(req, maxBytes = MAX_BODY) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_BODY;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    };
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        // Pause, answer 413, then destroy. Destroying here resets the socket
        // before the response is written (ECONNRESET).
        req.pause();
        fail(new HttpError(413, 'body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      if (chunks.length === 0) return resolve({ body: {}, rawBody: Buffer.alloc(0) });
      const rawBody = Buffer.concat(chunks);
      try {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return fail(new HttpError(400, 'body must be a JSON object'));
        }
        resolve({ body: parsed, rawBody });
      } catch {
        fail(new HttpError(400, 'invalid JSON body'));
      }
    });
    req.on('error', fail);
  });
}

export async function readJson(req, maxBytes = MAX_BODY) {
  const { body } = await readJsonWithRaw(req, maxBytes);
  return body;
}

export function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

/** Compile "/api/tenants/:slug/directives" into a matcher. */
function compile(pattern) {
  const keys = [];
  const re = new RegExp(
    '^' +
      pattern.replace(/\/:([a-zA-Z]+)/g, (_, k) => {
        keys.push(k);
        return '/([^/]+)';
      }) +
      '/?$',
  );
  return { re, keys };
}

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, ...handlers) {
    this.routes.push({ method, pattern, ...compile(pattern), handlers });
    return this;
  }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        params[k] = decodeURIComponent(m[i + 1]);
      });
      return { route: r, params };
    }
    return { route: null, pathMatched };
  }
}
