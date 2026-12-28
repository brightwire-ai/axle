/**
 * Express app for site-forms. Store, mail, clock, catalog, and id are
 * injectable so tests run without network or real mounts.
 *
 * POST /v1/:slug/:formId
 *   200 {ok:true,id}  stored (mail may still be failed or skipped)
 *   200 {ok:true,id}  honeypot; store and mail are not called
 *   400               invalid body
 *   403               origin missing or not on this form's list (no CORS allow header)
 *   404               bad slug, unknown slug, unknown form, or tenant disabled
 *   413               body over the size cap
 *   415               not application/json
 *   429               rate limit; store is not called
 *   503               store failed, or the config file could not be read
 */
import { randomBytes } from 'node:crypto';
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { clientAddress } from './client-address.js';
import {
  type Catalog,
  type Config,
  FORM_ID_RE,
  type FormConfig,
  loadCatalog,
  SLUG_RE,
  type TenantConfig,
} from './config.js';
import { RateLimiter } from './rate.js';
import type { Mailer, Store } from './store.js';
import { parseSubmission } from './validate.js';

export const VERSION = '0.1.0';

export interface AppDeps {
  config: Config;
  /** When set, used instead of reading config.configFile. */
  catalog?: Catalog;
  store: Store;
  mailer: Mailer;
  nowMs?: () => number;
  log?: (line: object) => void;
  newId?: () => string;
}

interface AuditLine {
  type: 'site.form';
  ts: string;
  tenant: string;
  form: string;
  decision: 'accepted' | 'rejected' | 'unauthorized';
  reason?: string;
  originHost: string;
  bytes: number;
  stored: boolean;
  mail: 'sent' | 'failed' | 'skipped';
  id?: string;
}

interface RawRequest extends Request {
  rawBytes?: number;
}

function headerOne(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  if (Array.isArray(v)) return v.join(',');
  return v;
}

function originHost(origin: string | undefined): string {
  if (!origin) return '';
  try {
    return new URL(origin).hostname;
  } catch {
    return '';
  }
}

function listedOrigin(origin: string | undefined, form: FormConfig): origin is string {
  if (!origin || /[\r\n]/.test(origin)) return false;
  return form.origins.includes(origin);
}

function applyCors(res: Response, origin: string): void {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Max-Age', '600');
}

function contentLength(req: Request): number {
  const raw = headerOne(req, 'content-length');
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function createApp(deps: AppDeps): express.Express {
  const cfg = deps.config;
  const nowMs = deps.nowMs ?? Date.now;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const log = deps.log ?? ((line: object) => process.stdout.write(JSON.stringify(line) + '\n'));
  const newId = deps.newId ?? (() => randomBytes(16).toString('hex'));
  const rate = new RateLimiter(cfg.maxPerClientHour, cfg.maxPerFormHour);
  const jsonParser = express.json({
    limit: cfg.maxBodyBytes,
    type: () => true,
    verify: (req, _res, buf) => {
      (req as RawRequest).rawBytes = buf.length;
    },
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  function resolveCatalog(): { ok: true; catalog: Catalog } | { ok: false } {
    if (deps.catalog) return { ok: true, catalog: deps.catalog };
    return loadCatalog(cfg.configFile);
  }

  function audit(a: Omit<AuditLine, 'type' | 'ts'>): void {
    const line: AuditLine = { type: 'site.form', ts: new Date(nowMs()).toISOString(), ...a };
    log(line);
  }

  app.get('/healthz', (_req, res) => {
    const cat = resolveCatalog();
    const configured = cat.ok ? cat.catalog.tenants.filter((t) => t.enabled).length : 0;
    res.json({
      ok: true,
      service: 'site-forms',
      version: VERSION,
      tenantsConfigured: configured,
      configOk: cat.ok,
    });
  });

  async function handle(req: Request, res: Response, method: 'POST' | 'OPTIONS'): Promise<void> {
    const slug = String(req.params.slug ?? '');
    const formId = String(req.params.formId ?? '');
    const origin = headerOne(req, 'origin');
    const host = originHost(origin);
    const bytesHint = contentLength(req);

    if (!SLUG_RE.test(slug) || !FORM_ID_RE.test(formId)) {
      audit({
        tenant: SLUG_RE.test(slug) ? slug : '',
        form: FORM_ID_RE.test(formId) ? formId : '',
        decision: 'rejected',
        reason: 'not-found',
        originHost: host,
        bytes: bytesHint,
        stored: false,
        mail: 'skipped',
      });
      res.status(404).json({ error: 'not found' });
      return;
    }

    const cat = resolveCatalog();
    if (!cat.ok) {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: 'config',
        originHost: host,
        bytes: bytesHint,
        stored: false,
        mail: 'skipped',
      });
      res.status(503).json({ error: 'config' });
      return;
    }

    const tenant: TenantConfig | undefined = cat.catalog.tenants.find((t) => t.slug === slug);
    const form: FormConfig | undefined = tenant?.forms.find((f) => f.id === formId);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!tenant || !tenant.enabled || !form) {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: !tenant ? 'unknown-tenant' : !tenant.enabled ? 'disabled' : 'unknown-form',
        originHost: host,
        bytes: bytesHint,
        stored: false,
        mail: 'skipped',
      });
      res.status(404).json({ error: 'not found' });
      return;
    }

    if (!listedOrigin(origin, form)) {
      // Vary without an allow-origin header, so a cache cannot reuse this 403 for a listed origin.
      res.setHeader('Vary', 'Origin');
      audit({
        tenant: slug,
        form: formId,
        decision: 'unauthorized',
        reason: 'origin',
        originHost: host,
        bytes: bytesHint,
        stored: false,
        mail: 'skipped',
      });
      res.status(403).json({ error: 'origin' });
      return;
    }
    applyCors(res, origin);

    if (method === 'OPTIONS') {
      audit({
        tenant: slug,
        form: formId,
        decision: 'accepted',
        reason: 'preflight',
        originHost: host,
        bytes: 0,
        stored: false,
        mail: 'skipped',
      });
      res.status(204).end();
      return;
    }

    const ct = (headerOne(req, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (ct !== 'application/json') {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: 'media-type',
        originHost: host,
        bytes: bytesHint,
        stored: false,
        mail: 'skipped',
      });
      res.status(415).json({ error: 'unsupported media type' });
      return;
    }

    const parsed = await new Promise<
      { ok: true; body: unknown; bytes: number } | { ok: false; status: 400 | 413 }
    >((resolve) => {
      jsonParser(req, res, (err: unknown) => {
        if (err) {
          const e = err as { status?: number; type?: string };
          resolve({
            ok: false,
            status: e.status === 413 || e.type === 'entity.too.large' ? 413 : 400,
          });
          return;
        }
        resolve({ ok: true, body: req.body, bytes: (req as RawRequest).rawBytes ?? bytesHint });
      });
    });
    if (!parsed.ok) {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: parsed.status === 413 ? 'too-large' : 'invalid',
        originHost: host,
        bytes: bytesHint,
        stored: false,
        mail: 'skipped',
      });
      res.status(parsed.status).json({ error: parsed.status === 413 ? 'too large' : 'invalid' });
      return;
    }

    const submission = parseSubmission(parsed.body);
    if (submission.kind === 'honeypot') {
      const id = newId();
      audit({
        tenant: slug,
        form: formId,
        decision: 'accepted',
        reason: 'honeypot',
        originHost: host,
        bytes: parsed.bytes,
        stored: false,
        mail: 'skipped',
        id,
      });
      res.status(200).json({ ok: true, id });
      return;
    }
    if (submission.kind === 'invalid') {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: submission.reason,
        originHost: host,
        bytes: parsed.bytes,
        stored: false,
        mail: 'skipped',
      });
      res
        .status(400)
        .json({ error: submission.reason === 'invalid-email' ? 'invalid email' : 'invalid' });
      return;
    }

    const address = clientAddress({
      socketPeer: req.socket.remoteAddress ?? '',
      xForwardedFor: headerOne(req, 'x-forwarded-for'),
      trustedCidrs: cfg.trustedCidrs,
    });
    const limited = rate.check(`${slug}\n${formId}\n${address}`, `${slug}\n${formId}`, nowMs());
    if (limited) {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: limited,
        originHost: host,
        bytes: parsed.bytes,
        stored: false,
        mail: 'skipped',
      });
      res.status(429).json({ error: 'rate limited' });
      return;
    }

    const id = newId();
    const receivedAt = new Date(nowMs()).toISOString();
    try {
      await deps.store.put({
        id,
        tenant: slug,
        form: formId,
        receivedAt,
        store: form.store,
        name: submission.value.name,
        email: submission.value.email,
        message: submission.value.message,
        ...(submission.value.phone ? { phone: submission.value.phone } : {}),
      });
    } catch {
      audit({
        tenant: slug,
        form: formId,
        decision: 'rejected',
        reason: 'store',
        originHost: host,
        bytes: parsed.bytes,
        stored: false,
        mail: 'skipped',
      });
      res.status(503).json({ error: 'store' });
      return;
    }

    let mail: 'sent' | 'failed' | 'skipped' = 'skipped';
    if (form.mailbox) {
      try {
        mail = await deps.mailer.send({
          id,
          tenant: slug,
          form: formId,
          mailbox: form.mailbox,
          replyTo: submission.value.email,
          name: submission.value.name,
          email: submission.value.email,
          message: submission.value.message,
          ...(submission.value.phone ? { phone: submission.value.phone } : {}),
        });
      } catch {
        mail = 'failed';
      }
    }

    audit({
      tenant: slug,
      form: formId,
      decision: 'accepted',
      originHost: host,
      bytes: parsed.bytes,
      stored: true,
      mail,
      id,
    });
    res.status(200).json({ ok: true, id });
  }

  const route =
    (method: 'POST' | 'OPTIONS') => (req: Request, res: Response, next: express.NextFunction) => {
      handle(req, res, method).catch(next);
    };
  app.options('/v1/:slug/:formId', route('OPTIONS'));
  app.post('/v1/:slug/:formId', route('POST'));

  const onError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ error: 'error' });
  };
  app.use(onError);

  return app;
}
