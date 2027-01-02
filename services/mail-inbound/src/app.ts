/**
 * Express app for mail-inbound. Dependencies (fetch, clock, tenants dir) are
 * injectable so tests run without network or real mounts.
 *
 * Mailgun response contract: 200 accepted; 406 rejected permanently (no
 * retry); anything else -> Mailgun retries for up to 8 hours.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { AttachmentStore, type FetchLike, type IncomingFile } from './attachments.js';
import type { Config } from './config.js';
import { checkAllowlist, checkMessageGuards, RateGuard } from './guards.js';
import { domainOf, type FormFields, HeaderMap, normalizeRecipient } from './headers.js';
import { contentLengthExceeds, parseInboundBody } from './parse-body.js';
import { buildPayload, envelopeOf } from './payload.js';
import { ReplayCache, verifySignature } from './signature.js';
import { loadTenant, SLUG_RE } from './tenants.js';

export const VERSION = '0.1.0';

export interface AppDeps {
  config: Config;
  fetch?: FetchLike;
  nowMs?: () => number;
  log?: (line: Record<string, unknown>) => void;
  attachmentStore?: AttachmentStore;
}

interface AuditLine {
  type: 'mail.inbound';
  ts: string;
  tenant: string;
  decision: 'accepted' | 'rejected' | 'unauthorized' | 'error';
  reason?: string;
  fromDomain: string;
  messageIdHash: string;
  attachments: number;
  gatewayStatus?: number;
}

export function createApp(deps: AppDeps): express.Express {
  const cfg = deps.config;
  const nowMs = deps.nowMs ?? Date.now;
  const fetchImpl: FetchLike = deps.fetch ?? ((i, init) => fetch(i, init));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const log = deps.log ?? ((line) => process.stdout.write(JSON.stringify(line) + '\n'));
  const replay = new ReplayCache();
  const rate = new RateGuard(cfg.maxPerSenderHour, cfg.maxPerTenantHour);
  const store =
    deps.attachmentStore ??
    new AttachmentStore({
      bucketTemplate: cfg.attachmentBucketTemplate,
      prefix: cfg.attachmentPrefix,
      maxBytes: cfg.maxAttachmentBytes,
      metadataUrl: cfg.gceMetadataUrl,
      fetch: fetchImpl,
      nowMs,
    });

  const app = express();
  app.disable('x-powered-by');

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  function audit(a: Omit<AuditLine, 'type' | 'ts'>): void {
    log({ type: 'mail.inbound', ts: new Date(nowMs()).toISOString(), ...a });
  }

  function rejectAndClose(req: Request, res: Response, status: number, error: string): void {
    res.setHeader('Connection', 'close');
    res.status(status).json({ error });
    res.on('finish', () => req.destroy());
  }

  function parseBody(req: Request, res: Response, next: NextFunction): void {
    if (contentLengthExceeds(req, cfg.maxBodyBytes)) {
      rejectAndClose(req, res, 413, 'too large');
      return;
    }
    void parseInboundBody(
      req,
      {
        maxBodyBytes: cfg.maxBodyBytes,
        maxFileBytes: cfg.maxFileBytes,
        maxFiles: cfg.maxFiles,
        maxFields: cfg.maxFields,
        maxFieldBytes: cfg.maxFieldBytes,
      },
      { key: cfg.signingKey, skewSeconds: cfg.timestampSkewSeconds, nowMs },
    )
      .then((parsed) => {
        if (!parsed.ok) {
          if (parsed.status === 401) {
            const fields = parsed.fields;
            const headers = HeaderMap.fromFields(fields);
            const recipient = normalizeRecipient(
              typeof fields.recipient === 'string' ? fields.recipient : undefined,
            );
            const env = envelopeOf(fields, headers, recipient);
            audit({
              tenant: String(req.params.slug ?? ''),
              decision: 'unauthorized',
              reason: parsed.reason,
              fromDomain: domainOf(env.from.address),
              messageIdHash: env.msgHash.slice(0, 24),
              attachments: 0,
            });
          }
          const error =
            parsed.status === 401
              ? 'signature'
              : parsed.status === 413
                ? 'too large'
                : parsed.error;
          if (parsed.status === 413) rejectAndClose(req, res, 413, error);
          else res.status(parsed.status).json({ error });
          return;
        }
        req.body = parsed.fields;
        (req as Request & { inboundFiles?: IncomingFile[] }).inboundFiles = parsed.files;
        next();
      })
      .catch(() => {
        res.status(400).json({ error: 'bad form' });
      });
  }

  app.post(
    '/inbound/:slug',
    (req, res, next) => {
      const slug = String(req.params.slug ?? '');
      if (!SLUG_RE.test(slug)) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      parseBody(req, res, next);
    },
    async (req: Request, res: Response) => {
      const slug = String(req.params.slug);
      const fields: FormFields = (req.body ?? {}) as FormFields;
      const files: IncomingFile[] =
        (req as Request & { inboundFiles?: IncomingFile[] }).inboundFiles ?? [];

      const headers = HeaderMap.fromFields(fields);
      const recipient = normalizeRecipient(
        typeof fields.recipient === 'string' ? fields.recipient : undefined,
      );
      const env = envelopeOf(fields, headers, recipient);
      const fromDomain = domainOf(env.from.address);
      const base = {
        tenant: slug,
        fromDomain,
        messageIdHash: env.msgHash.slice(0, 24),
        attachments: files.length,
      };

      // 3. signature (replay cache; cryptographic check already ran during parse)
      const sig = verifySignature(
        { timestamp: fields.timestamp, token: fields.token, signature: fields.signature },
        { key: cfg.signingKey, skewSeconds: cfg.timestampSkewSeconds, nowMs, replay },
      );
      if (!sig.ok) {
        audit({ ...base, decision: 'unauthorized', reason: sig.reason });
        res.status(401).json({ error: 'signature' });
        return;
      }

      // 4. tenant enabled
      const tenant = loadTenant(cfg.tenantsDir, slug);
      if (!tenant) {
        audit({ ...base, decision: 'rejected', reason: 'tenant-not-enabled' });
        res.status(406).json({ error: 'tenant not enabled' });
        return;
      }

      // 5. recipient
      const expected = `${cfg.localpart}@${slug}.${cfg.mailDomainSuffix}`;
      if (recipient !== expected) {
        audit({ ...base, decision: 'rejected', reason: 'recipient-mismatch' });
        res.status(406).json({ rejected: true, reason: 'recipient-mismatch' });
        return;
      }

      // 6. guards
      const reason =
        checkMessageGuards({
          headers,
          fromAddress: env.from.address,
          senderAddress: env.sender,
          recipient,
          localpart: cfg.localpart,
          mailDomainSuffix: cfg.mailDomainSuffix,
        }) ??
        checkAllowlist(env.from.address, cfg.globalAllowedSenders, tenant.allowedSenders) ??
        rate.check(slug, env.from.address, nowMs());
      if (reason) {
        audit({ ...base, decision: 'rejected', reason });
        res.status(406).json({ rejected: true, reason });
        return;
      }

      // 7. payload, attachments, forward
      const attachments = await store.process(slug, env.msgHash, files);
      const payload = buildPayload({
        fields,
        headers,
        envelope: env,
        tenant: slug,
        now: new Date(nowMs()),
        maxTextChars: cfg.maxTextChars,
        attachments,
      });
      const url = cfg.gatewayHookUrlTemplate.replaceAll('{slug}', slug);
      let status = 0;
      try {
        const gw = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tenant.hooksToken}`,
            'Content-Type': 'application/json',
            'X-Axle-Tenant': slug,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(cfg.gatewayTimeoutMs),
        });
        status = gw.status;
        try {
          await gw.arrayBuffer();
        } catch {
          // body irrelevant
        }
      } catch {
        status = 0;
      }
      if (status >= 200 && status < 300) {
        audit({ ...base, decision: 'accepted', gatewayStatus: status });
        res.status(200).json({ ok: true, id: payload.id });
        return;
      }
      audit({ ...base, decision: 'error', reason: 'gateway', gatewayStatus: status });
      res.status(502).json({ error: 'gateway' });
    },
  );

  // Unknown routes and unexpected errors never leak internals.
  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status;
    res.status(status && status >= 400 && status < 600 ? status : 500).json({ error: 'internal' });
  });
  return app;
}
