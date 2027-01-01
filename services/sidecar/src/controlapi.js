// Sidecar -> Control API (ADR-003 channels 2 and 3, upward half): telemetry,
// directive results, audit events, expected hashes. Tenant token scoped to
// this slug. Every failure is logged and swallowed by the caller: the sidecar
// must keep enforcing locally when the hub is unreachable.

export class ControlApiClient {
  constructor({ baseUrl, token, slug, fetchImpl = fetch }) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.slug = slug;
    this.fetch = fetchImpl;
    this.lastError = null;
    this.lastOkAt = null;
  }

  get enabled() {
    return Boolean(this.token);
  }

  async call(method, path, body) {
    if (!this.enabled) throw new Error('control api token not configured');
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      this.lastError = { at: new Date().toISOString(), status: res.status, path };
      const err = new Error(
        `control api ${method} ${path} -> ${res.status}: ${json.error || 'error'}`,
      );
      err.status = res.status;
      throw err;
    }
    this.lastOkAt = new Date().toISOString();
    return json;
  }

  postTelemetry(body) {
    return this.call('POST', `/api/tenants/${this.slug}/telemetry`, body);
  }

  getDirective(id) {
    return this.call('GET', `/api/tenants/${this.slug}/directives/${encodeURIComponent(id)}`);
  }

  postDirectiveResult(id, status, result) {
    return this.call(
      'POST',
      `/api/tenants/${this.slug}/directives/${encodeURIComponent(id)}/result`,
      { status, result },
    );
  }

  /** Model-auth lane progress (device code for the hub sign-in dialog). 409 once the directive is terminal. */
  postDirectiveProgress(id, progress) {
    return this.call(
      'POST',
      `/api/tenants/${this.slug}/directives/${encodeURIComponent(id)}/progress`,
      { progress },
    );
  }

  /** Model sign-in status snapshot for this tenant's gateway (no tokens; accountEmail only for hub readers). */
  putModelAuthStatus(body) {
    return this.call('PUT', `/api/tenants/${this.slug}/model-auth/status`, body);
  }

  /** Persisted model-auth config for this tenant (e.g. failoverOrder: ['xai', 'openai'] | ['openai', 'xai']). */
  getModelAuthConfig() {
    return this.call('GET', `/api/tenants/${this.slug}/model-auth/config`);
  }

  postAudit(event, data, subject = '') {
    return this.call('POST', `/api/tenants/${this.slug}/audit`, { event, data, subject });
  }

  /** Short-lived tenant or persona JWT for the governed MCP gateway (returned once, never stored hub-side). */
  mintMcpToken({ persona, ttlSeconds } = {}) {
    const body = {};
    if (persona !== undefined && persona !== null && persona !== '') body.persona = persona;
    if (ttlSeconds !== undefined && ttlSeconds !== null) body.ttlSeconds = ttlSeconds;
    return this.call('POST', `/api/tenants/${this.slug}/mcp-token`, body);
  }

  async getExpectedHashes() {
    const out = await this.call('GET', `/api/tenants/${this.slug}/expected-hashes`);
    return out?.hashes || null;
  }

  /** Active, pending and retired specialists for this spoke. The reconciler projects active rows. */
  getSpecialists() {
    return this.call('GET', `/api/tenants/${this.slug}/specialists`);
  }
}
