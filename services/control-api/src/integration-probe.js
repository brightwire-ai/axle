// Connect Mercury (PULSE-MERCURY-1). Pulse asks whether this tenant may use Mercury and whether
// int--mercury--<slug>--MERCURY_BANK_TOKEN exists (metadata only), and runs mercury_status through
// the governed gateway. The tool reports that the mounted token is present; it does not call Mercury.
// Answers are allowlisted. A token, a tool field, or an upstream error string never leaves this module.

import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';

export const MERCURY_SERVER = 'mercury';
export const MERCURY_TOKEN_KEY = 'MERCURY_BANK_TOKEN';
export const MERCURY_TOOL = 'mercury_status';
export const TESTED_EVENT = 'integration.tested';

const PASS_DETAIL = 'mercury_status passed. The read-only token is present for this workspace.';
const MISSING_DETAIL = 'mercury_status did not find a token for this workspace.';

/** Secret Manager name the tile writes. The alias MERCURY_API_TOKEN is not this probe. */
export function mercurySecretName(slug) {
  if (!SLUG_RE.test(slug)) throw new HttpError(400, 'invalid tenant');
  return `int--${MERCURY_SERVER}--${slug}--${MERCURY_TOKEN_KEY}`;
}

/**
 * True when hub/values.yaml mcp.servers.mercury admits this slug.
 * An empty tenant list means the server is offered to every tenant (the value write checks only
 * that the server is in the catalog). A missing server admits nobody.
 */
export function mercuryAdmitted(catalog, slug) {
  if (!catalog || typeof catalog.has !== 'function' || !catalog.has(MERCURY_SERVER)) return false;
  const tenants = catalog.get(MERCURY_SERVER);
  if (!Array.isArray(tenants) || tenants.length === 0) return true;
  return tenants.includes(slug);
}

/** Strip bearer tokens and token-shaped runs. Status words and the fixed details survive. */
export function scrubProbeText(input) {
  const text = redactSecrets(String(input ?? ''))
    .text.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9+/_=-]{24,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return text || 'mercury_status failed';
}

/**
 * mercury_status document -> pass/fail. Only `configured` is read. Every other field, including
 * anything a broken server might echo, is dropped.
 */
export function mercuryResult(doc) {
  const configured = Boolean(
    doc && typeof doc === 'object' && !Array.isArray(doc) && doc.configured === true,
  );
  if (configured) return { pass: true, status: 'healthy', detail: PASS_DETAIL };
  return { pass: false, status: 'not configured', detail: MISSING_DETAIL };
}

/** A gateway or tool failure. The message is scrubbed; the raw error is not returned. */
export function mercuryFailure(err) {
  return {
    pass: false,
    status: 'error',
    detail: scrubProbeText(err?.message || 'mercury_status failed'),
  };
}

export class MercuryProbe {
  constructor({ secrets = null, gateway = null, audit = null, now = Date.now } = {}) {
    this.secrets = secrets;
    this.gateway = gateway;
    this.audit = audit;
    this.now = now;
  }

  async isPermitted(slug) {
    if (typeof this.secrets?.catalog !== 'function') return false;
    let catalog;
    try {
      catalog = await this.secrets.catalog();
    } catch {
      throw new HttpError(503, 'MCP catalog unavailable');
    }
    return mercuryAdmitted(catalog, slug);
  }

  /** Metadata only: the secret container exists or it does not. Never a payload. */
  async read(slug) {
    const permitted = await this.isPermitted(slug);
    if (!this.secrets?.enabled || typeof this.secrets.gcp?.getSecret !== 'function')
      throw new HttpError(503, 'Mercury status is not configured');
    let meta;
    try {
      meta = await this.secrets.gcp.getSecret(mercurySecretName(slug));
    } catch {
      throw new HttpError(502, 'could not read Mercury credential status');
    }
    const configured = Boolean(meta);
    return {
      server: MERCURY_SERVER,
      permitted,
      configured,
      status: configured ? 'configured' : 'not configured',
      checkedAt: null,
    };
  }

  /** Run mercury_status as this tenant. The result is pass/fail plus a fixed or scrubbed detail. */
  async test(slug, actor) {
    if (typeof this.gateway?.call !== 'function')
      throw new HttpError(503, 'Mercury test is not configured (governed gateway and tenant JWT)');
    const checkedAt = new Date(this.now()).toISOString();
    let result;
    try {
      result = mercuryResult(await this.gateway.call(slug, MERCURY_TOOL, {}));
    } catch (err) {
      result = mercuryFailure(err);
    }
    if (this.audit) {
      await this.audit.append({
        slug,
        event: TESTED_EVENT,
        actor: actor || 'unknown',
        subject: MERCURY_SERVER,
        data: {
          server: MERCURY_SERVER,
          tool: MERCURY_TOOL,
          pass: result.pass,
          status: result.status,
        },
      });
    }
    return {
      server: MERCURY_SERVER,
      tool: MERCURY_TOOL,
      pass: result.pass,
      status: result.status,
      detail: result.detail,
      checkedAt,
    };
  }
}
