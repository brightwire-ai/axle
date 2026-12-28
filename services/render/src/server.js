// render-api HTTP surface. No framework; four routes.
//
//   GET  /healthz     liveness (process up)
//   GET  /readyz      Chromium launches and Gotenberg answers /health
//   POST /v1/mermaid  {tenant, source, format?, scale?, theme?, brand?, layout?, background?, maxEdge?, maxNodes?}
//   POST /v1/html     {tenant, html, paper?, landscape?, marginsIn?, printBackground?, preferCssPageSize?, scale?, previews?}
//
// Both POSTs need `Authorization: Bearer <render JWT>` (auth.js) whose tenant equals body.tenant, then wait for a
// slot in the fair queue (scheduler.js; module callers ride the batch lane). Replies carry base64 bytes and never
// touch disk beyond the PDF preview scratch directory, which is removed per call (N3: stateless, no cache).

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { assertTenant, bearer } from './auth.js';
import { RenderError } from './errors.js';
import { drawioRequest, htmlRequest, mermaidRequest } from './validate.js';

const LIMITS = {
  '/v1/mermaid': 256 * 1024,
  '/v1/drawio': 2 * 1024 * 1024,
  '/v1/html': 24 * 1024 * 1024,
};

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new RenderError(413, 'too_large', 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new Error('not an object');
        resolve(body);
      } catch {
        reject(new RenderError(400, 'invalid_request', 'body must be a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const b64 = (buf) => Buffer.from(buf).toString('base64');

/**
 * @param {{ auth: { verify(token: string): object }, scheduler: { run: Function }, mermaid: { render: Function },
 *   html: { render: Function }, audit: Function, ready?: () => Promise<boolean>, maxPreviewPages?: number }} deps
 */
export function createRenderServer(deps) {
  const {
    auth,
    scheduler,
    mermaid,
    drawio,
    html,
    audit,
    ready = async () => true,
    maxPreviewPages,
  } = deps;

  async function handle(kind, req, res) {
    const started = Date.now();
    const traceId = randomUUID();
    let identity = null;
    let inputHash = '';
    try {
      identity = auth.verify(bearer(req.headers.authorization));
      const body = await readBody(req, LIMITS[`/v1/${kind}`]);
      assertTenant(identity, body.tenant);
      const parsed =
        kind === 'mermaid'
          ? mermaidRequest(body)
          : kind === 'drawio'
            ? drawioRequest(body)
            : htmlRequest(body, { maxPreviewPages });
      const input =
        kind === 'mermaid' ? parsed.source : kind === 'drawio' ? parsed.xml : parsed.html;
      inputHash = sha256(input);
      const lane = identity.caller === 'module' ? 'batch' : 'interactive';
      let queueMs = 0;
      const out = await scheduler.run({ tenant: identity.slug, lane }, async (meta) => {
        queueMs = meta.queueMs;
        if (kind === 'mermaid') return mermaid.render(parsed);
        if (kind === 'drawio') {
          if (!drawio)
            throw new RenderError(503, 'engine_unavailable', 'drawio engine not configured');
          return drawio.render(parsed);
        }
        return html.render(parsed, { traceId });
      });
      const renderMs = Date.now() - started - queueMs;
      const common = {
        tenant: identity.slug,
        caller: identity.caller,
        sourceSha256: inputHash,
        inputBytes: Buffer.byteLength(input, 'utf8'),
        outputBytes: out.artifact.data.length,
        queueMs,
        renderMs,
        engine: out.engine || {},
      };
      audit('render.performed', {
        traceId,
        kind,
        actor: identity.actor,
        jti: identity.jti,
        ...common,
        ...(kind === 'mermaid' || kind === 'drawio'
          ? {
              format: parsed.format,
              checks: { errors: out.summary.errors, warnings: out.summary.warnings },
            }
          : { pages: out.artifact.pages }),
      });
      if (kind === 'mermaid' || kind === 'drawio') {
        send(res, 200, {
          kind,
          ...common,
          format: parsed.format,
          summary: out.summary,
          checks: out.checks,
          artifact: {
            mimeType: out.artifact.mimeType,
            bytes: out.artifact.data.length,
            width: out.artifact.width,
            height: out.artifact.height,
            base64: b64(out.artifact.data),
          },
          preview: {
            mimeType: out.preview.mimeType,
            width: out.preview.width,
            height: out.preview.height,
            base64: b64(out.preview.data),
          },
        });
      } else {
        send(res, 200, {
          kind,
          ...common,
          artifact: {
            mimeType: out.artifact.mimeType,
            base64: b64(out.artifact.data),
            bytes: out.artifact.data.length,
            pages: out.artifact.pages,
          },
          previews: out.previews.map((p) => ({
            page: p.page,
            mimeType: p.mimeType,
            base64: b64(p.data),
            width: p.width,
            height: p.height,
          })),
        });
      }
    } catch (err) {
      const e =
        err instanceof RenderError
          ? err
          : new RenderError(500, 'engine_unavailable', 'render failed');
      if (!(err instanceof RenderError))
        process.stderr.write(
          `${JSON.stringify({ level: 'error', msg: 'render crashed', traceId, error: String(err?.message || err).slice(0, 300) })}\n`,
        );
      audit('render.refused', {
        traceId,
        kind,
        code: e.code,
        status: e.status,
        tenant: identity?.slug || null,
        caller: identity?.caller || null,
        actor: identity?.actor || null,
        sourceSha256: inputHash || null,
        ms: Date.now() - started,
      });
      send(res, e.status, {
        error: e.message,
        code: e.code,
        ...(e.details ? { details: e.details } : {}),
      });
    }
  }

  return createServer(async (req, res) => {
    const path = (req.url || '').split('?', 1)[0];
    if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && path === '/readyz') {
      const ok = await ready().catch(() => false);
      return send(res, ok ? 200 : 503, { ok });
    }
    if (req.method === 'POST' && path === '/v1/mermaid') return handle('mermaid', req, res);
    if (req.method === 'POST' && path === '/v1/drawio') return handle('drawio', req, res);
    if (req.method === 'POST' && path === '/v1/html') return handle('html', req, res);
    return send(res, 404, { error: 'not found', code: 'not_found' });
  });
}
