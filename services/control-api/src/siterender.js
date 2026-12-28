// siterender.js — render a tenant's website page through that tenant's gateway browser.
//
// The operator tool `tenants.site_render` (GET /api/tenants/:slug/site-render?env=dev|prod&path=/&width=&height=&fullPage=)
// asks the tenant's sidecar (`GET /render`, services/sidecar render.js) to load the page in the pod's headless
// Chromium and returns the PNG (base64) with the HTTP status, title and console errors. The dev site is reached
// over its in-cluster service, which the SSO gate never sees; production over its public host. Reachability is
// network position (the same as the spoke agents' browser tool, pulse-website-review PRD S5): no site credential
// exists anywhere. Audited as site.rendered; the image itself is never stored.

import { HttpError } from './http.js';

const ENVS = new Set(['dev', 'prod']);
const PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;

/** The tenant-scoped inputs a caller may set, validated. */
export function renderRequest(query = {}) {
  const env = String(query.env || 'dev');
  if (!ENVS.has(env)) throw new HttpError(400, 'env must be dev or prod');
  const path = String(query.path || '/');
  if (!PATH_RE.test(path) || path.includes('..') || path.includes('//') || path.length > 512)
    throw new HttpError(400, 'path must be a site path like /learn/');
  const num = (v, d, lo, hi) => {
    if (v === undefined || v === null || v === '') return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi)
      throw new HttpError(400, `expected an integer between ${lo} and ${hi}`);
    return n;
  };
  const width = num(query.width, 1280, 320, 1920);
  const height = num(query.height, 1600, 400, 4000);
  const fullPage = query.fullPage === true || query.fullPage === 'true';
  return { env, path, width, height, fullPage };
}

export class SiteRender {
  /**
   * sidecarUrlTemplate / devUrlTemplate take {namespace} and {slug}; namespaceOf(slug) resolves the tenant namespace;
   * prodUrlOf(slug) returns the public production origin (from the site-review read model) or null.
   */
  constructor({
    fetch: fetchImpl = globalThis.fetch,
    sidecarUrlTemplate = '',
    devUrlTemplate = '',
    namespaceOf,
    prodUrlOf = async () => null,
    audit = null,
    timeoutMs = 45_000,
    now = Date.now,
  } = {}) {
    this.fetch = fetchImpl;
    this.sidecarUrlTemplate = String(sidecarUrlTemplate || '');
    this.devUrlTemplate = String(devUrlTemplate || '');
    this.namespaceOf = namespaceOf || (async (slug) => `spoke-${slug}`);
    this.prodUrlOf = prodUrlOf;
    this.audit = audit;
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  get enabled() {
    return Boolean(this.sidecarUrlTemplate && this.devUrlTemplate);
  }

  fill(template, { slug, namespace }) {
    return template
      .replaceAll('{namespace}', namespace)
      .replaceAll('{slug}', slug)
      .replace(/\/$/, '');
  }

  async targetUrl(slug, env, path, namespace) {
    if (env === 'dev') return `${this.fill(this.devUrlTemplate, { slug, namespace })}${path}`;
    const prod = await this.prodUrlOf(slug);
    if (!prod)
      throw new HttpError(
        409,
        'production site URL unknown for this tenant (no production manifest)',
      );
    return `${String(prod).replace(/\/$/, '')}${path}`;
  }

  /** @returns {Promise<object>} the sidecar's render reply plus slug/env/path/requested. */
  async render(slug, query = {}, { actor = 'operator' } = {}) {
    if (!this.enabled)
      throw new HttpError(
        503,
        'site render is not configured (SIDECAR_URL_TEMPLATE and SITE_DEV_URL_TEMPLATE)',
      );
    const req = renderRequest(query);
    const namespace = await this.namespaceOf(slug);
    const url = await this.targetUrl(slug, req.env, req.path, namespace);
    const sidecar = this.fill(this.sidecarUrlTemplate, { slug, namespace });
    const qs = new URLSearchParams({
      url,
      width: String(req.width),
      height: String(req.height),
      fullPage: String(req.fullPage),
    });
    let res;
    try {
      res = await this.fetch(`${sidecar}/render?${qs}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new HttpError(
        502,
        `tenant sidecar unreachable: ${String(err?.message || err).slice(0, 120)}`,
      );
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const detail = body?.error ? String(body.error).slice(0, 200) : `status ${res.status}`;
      // The sidecar's own refusals and failures pass through with their status; anything else is a bad gateway.
      throw new HttpError(
        res.status === 400 || res.status === 503 || res.status === 502 ? res.status : 502,
        `render failed: ${detail}`,
      );
    }
    if (!body?.image?.base64) throw new HttpError(502, 'render failed: sidecar returned no image');
    const renderedAt = new Date(this.now()).toISOString();
    await this.audit?.append({
      slug,
      event: 'site.rendered',
      actor,
      subject: req.path,
      data: {
        env: req.env,
        path: req.path,
        width: req.width,
        height: body.height ?? req.height,
        fullPage: req.fullPage,
        status: body.status ?? null,
        consoleErrors: Array.isArray(body.consoleErrors) ? body.consoleErrors.length : 0,
      },
    });
    return { slug, env: req.env, path: req.path, requested: url, ...body, renderedAt };
  }
}
