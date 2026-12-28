// renderservice.js — the Control API's client for the hub render service (fleet-rendering PRD phase 1,
// services/render): Mermaid -> SVG/PNG with geometry checks, HTML -> PDF with page previews.
//
// `POST /api/tenants/:slug/render/diagram` and `/render/html` (app.js). Per call the Control API mints a render
// token with its tenant JWT key (jwt.js mintRender: aud axle-render, sub tenant:<slug>, caller agent, actor = the
// principal), forwards the request body with `tenant` set to the path slug, and appends `render.performed` to the
// tenant's audit log: kind, actor, sizes, the source hash, timings and check counts. Never the source, the document
// or the artifact. render-api writes its own content-free line too, so a render is visible on both sides.
//
// Phase 1 callers are the hub token, hub personas and the hub-realm hub-admin (app.js). Phase 2 (plan unit P2-1)
// admits a tenant token on render/diagram for its own slug when the slug is on RENDER_TENANTS (app.js admission,
// with the per-tenant daily cap; the day's count rides this audit row as dayCount); Akaunting in phase 4 with a
// module credential minted per tenant.
//
// Two deployments, one client. `auth: none` is the in-cluster Service (chart render.enabled, off by default).
// `auth: gcp-identity` is Cloud Run (chart render.cloudRun): a Workload Identity ID token goes in
// X-Serverless-Authorization and the render JWT stays in Authorization. That path retries once on a dropped
// connection or a front-end 502/503/504/429, which is what a scale-from-zero cold start looks like. A render-api
// JSON code (busy, parse_error, …) is not retried.

import { HttpError } from './http.js';

const PASS_THROUGH = new Set([400, 403, 413, 422, 429]);
const AUTHS = new Set(['none', 'gcp-identity']);
const METADATA_IDENTITY =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/identity';

// Cloud Run checks this header for the Google ID token and leaves Authorization for the render JWT
// (https://cloud.google.com/run/docs/authenticating/service-to-service). The in-cluster service has no IAM
// front end, so that path sends only the render JWT.
const SERVERLESS_AUTH = 'x-serverless-authorization';

function orderRenderReply(out, { includeArtifact, includePreview }) {
  const { summary, checks, artifact, preview, ...rest } = out;
  const formatMedia = (obj, includeBase64) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const { base64, ...meta } = obj;
    return includeBase64 && base64 !== undefined ? { ...meta, base64 } : meta;
  };
  return {
    ...rest,
    ...(summary !== undefined ? { summary } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(artifact !== undefined ? { artifact: formatMedia(artifact, includeArtifact) } : {}),
    ...(preview !== undefined ? { preview: formatMedia(preview, includePreview) } : {}),
  };
}

function jwtExpMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return Number(payload.exp) * 1000 || Date.now() + 5 * 60_000;
  } catch {
    return Date.now() + 5 * 60_000;
  }
}

async function metadataIdToken(audience, fetchImpl) {
  const url = `${METADATA_IDENTITY}?audience=${encodeURIComponent(audience)}&format=full`;
  const res = await fetchImpl(url, { headers: { 'metadata-flavor': 'Google' } });
  if (!res.ok) throw new Error(`metadata identity: ${res.status}`);
  return res.text();
}

function retryable(status, message, details) {
  const err = new HttpError(status, message, details);
  err.retryable = true;
  return err;
}

export class RenderService {
  constructor({
    url = '',
    signer = null,
    audit = null,
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 90_000,
    auth = 'none',
    audience = '',
    coldStartRetries = 0,
    retryDelayMs = 1000,
    idToken = (aud) => metadataIdToken(aud, fetchImpl),
  } = {}) {
    this.url = String(url || '').replace(/\/$/, '');
    this.signer = signer;
    this.audit = audit;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.auth = String(auth || 'none');
    if (!AUTHS.has(this.auth))
      throw new Error(`RENDER_AUTH must be none or gcp-identity, got ${JSON.stringify(this.auth)}`);
    this.audience = String(audience || '').replace(/\/$/, '') || this.url;
    this.coldStartRetries =
      this.auth === 'gcp-identity' ? Math.max(0, Math.min(3, coldStartRetries)) : 0;
    this.retryDelayMs = retryDelayMs;
    this.idToken = idToken;
    this.cachedId = null;
  }

  get enabled() {
    return Boolean(this.url && this.signer);
  }

  get disabledReason() {
    if (!this.url) return 'render service is not configured (RENDER_URL)';
    return 'render service needs tenant JWT signing (TENANT_JWT_SIGNING_KEY)';
  }

  diagram(slug, body, ctx) {
    return this.#call('diagram', '/v1/mermaid', slug, body, ctx);
  }

  drawio(slug, body, ctx) {
    return this.#call('drawio', '/v1/drawio', slug, body, ctx);
  }

  html(slug, body, ctx) {
    return this.#call('html', '/v1/html', slug, body, ctx);
  }

  async #googleIdToken() {
    const audience = this.audience;
    if (this.cachedId?.aud === audience && this.cachedId.exp - 60_000 > Date.now())
      return this.cachedId.token;
    let token = '';
    try {
      token = String((await this.idToken(audience)) || '').trim();
    } catch {
      throw retryable(502, 'render service identity token unavailable', {
        code: 'engine_unavailable',
      });
    }
    if (!token)
      throw retryable(502, 'render service identity token unavailable', {
        code: 'engine_unavailable',
      });
    this.cachedId = { token, aud: audience, exp: jwtExpMs(token) };
    return token;
  }

  async #call(kind, path, slug, body, { actor, dayCount = null, caller = 'agent' }) {
    if (!this.enabled) throw new HttpError(503, this.disabledReason);
    if (body?.tenant !== undefined && body.tenant !== slug)
      throw new HttpError(400, 'tenant in the body must match the path (or be omitted)');
    const isDiagram = kind === 'diagram' || kind === 'drawio';
    const isPlainBody = Boolean(body && typeof body === 'object' && !Array.isArray(body));
    const includeArtifact = isDiagram && isPlainBody ? (body.includeArtifact ?? true) : true;
    const includePreview = isDiagram && isPlainBody ? (body.includePreview ?? true) : true;
    if (isDiagram) {
      if (typeof includeArtifact !== 'boolean')
        throw new HttpError(400, 'includeArtifact must be a boolean');
      if (typeof includePreview !== 'boolean')
        throw new HttpError(400, 'includePreview must be a boolean');
    }
    let upstreamBody = body;
    if (isDiagram && isPlainBody) {
      const { includeArtifact: _ia, includePreview: _ip, ...rest } = body;
      upstreamBody = rest;
    }
    const { token, jti } = this.signer.mintRender(slug, { caller, actor });
    const attempts = 1 + this.coldStartRetries;
    let last;
    for (let i = 0; i < attempts; i++) {
      try {
        const out = await this.#once(kind, path, slug, upstreamBody, {
          actor,
          dayCount,
          caller,
          token,
          jti,
        });
        return isDiagram ? orderRenderReply(out, { includeArtifact, includePreview }) : out;
      } catch (err) {
        last = err;
        if (!err?.retryable || i === attempts - 1) throw err;
        if (this.retryDelayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
    }
    throw last;
  }

  async #once(kind, path, slug, body, { actor, dayCount, caller, token, jti }) {
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.auth === 'gcp-identity')
      headers[SERVERLESS_AUTH] = `Bearer ${await this.#googleIdToken()}`;
    let res;
    try {
      res = await this.fetch(`${this.url}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...body, tenant: slug }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw retryable(
        timedOut ? 504 : 502,
        timedOut ? 'render timed out' : 'render service unreachable',
        { code: timedOut ? 'timeout' : 'engine_unavailable' },
      );
    }
    let out = null;
    try {
      out = JSON.parse((await res.text()) || 'null');
    } catch {
      out = null;
    }
    if (out === null || typeof out !== 'object' || Array.isArray(out)) out = null;
    if (!res.ok) {
      const code = typeof out?.code === 'string' ? out.code : 'engine_unavailable';
      const message =
        typeof out?.error === 'string'
          ? out.error.slice(0, 2000)
          : `render failed (status ${res.status})`;
      const details = {
        code,
        ...(out?.details && typeof out.details === 'object' ? { renderDetails: out.details } : {}),
      };
      // 401 from render-api means our own token was refused (key mismatch): a configuration fault, not the caller's.
      const status = PASS_THROUGH.has(res.status)
        ? res.status
        : res.status === 504
          ? 504
          : res.status === 503
            ? 503
            : 502;
      const httpErr = new HttpError(
        status,
        res.status === 401
          ? 'render service refused the Control API token (check render.jwtPublicKey)'
          : message,
        details,
      );
      // A JSON `code` is render-api (busy, parse_error, …). A bare 502/503/504/429 is the Cloud Run
      // front end during a cold start, before the container answered.
      if (
        !out?.code &&
        (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429)
      )
        httpErr.retryable = true;
      throw httpErr;
    }
    if (!out?.artifact?.base64)
      throw new HttpError(502, 'render service returned no artifact', {
        code: 'engine_unavailable',
      });
    await this.audit?.append({
      slug,
      event: 'render.performed',
      actor,
      subject: kind,
      data: {
        kind,
        jti,
        caller,
        ...(Number.isInteger(dayCount) ? { dayCount } : {}),
        sourceSha256: out.sourceSha256 ?? null,
        inputBytes: out.inputBytes ?? null,
        outputBytes: out.outputBytes ?? null,
        format: out.format ?? out.artifact.mimeType ?? null,
        ...(kind === 'html'
          ? { pages: out.artifact.pages ?? null }
          : {
              checks: out.summary
                ? { errors: out.summary.errors, warnings: out.summary.warnings }
                : null,
            }),
        queueMs: out.queueMs ?? null,
        renderMs: out.renderMs ?? null,
        engine: out.engine ?? null,
      },
    });
    return out;
  }
}
