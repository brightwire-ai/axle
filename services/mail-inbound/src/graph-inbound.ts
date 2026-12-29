import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import type { GraphInboxEvent } from './graph-queue.js';
import { SLUG_RE } from './tenants.js';

export const graphBinding = z.object({
  tenantId: z.string().uuid(),
  mailboxId: z.string().uuid(),
  subscriptionId: z.string().uuid().nullable(),
  clientState: z.string().min(32).max(128),
});
export type Binding = z.infer<typeof graphBinding>;

const notification = z.object({
  changeType: z.literal('created'),
  tenantId: z.string().uuid(),
  subscriptionId: z.string().uuid(),
  clientState: z.string().max(128),
  resource: z.string().max(4096),
  resourceData: z.object({
    '@odata.type': z.string().regex(/^#microsoft\.graph\.message$/i),
    id: z
      .string()
      .min(1)
      .max(2048)
      .regex(/^[A-Za-z0-9+/_=-]+$/),
  }),
});
const lifecycle = z.object({
  value: z
    .array(
      notification.pick({ tenantId: true, subscriptionId: true, clientState: true }).extend({
        lifecycleEvent: z.enum(['reauthorizationRequired', 'subscriptionRemoved', 'missed']),
      }),
    )
    .min(1)
    .max(1000),
});
export type LifecycleEvent = z.infer<typeof lifecycle>['value'][number]['lifecycleEvent'];
const batch = z.object({ value: z.array(notification).min(1).max(1000) });

function sameState(actual: string, expected: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

function boundSubscription(
  n: { subscriptionId: string; tenantId: string; clientState: string },
  b: Binding,
): boolean {
  return (
    !!b.subscriptionId &&
    n.subscriptionId.toLowerCase() === b.subscriptionId.toLowerCase() &&
    n.tenantId.toLowerCase() === b.tenantId.toLowerCase() &&
    sameState(n.clientState, b.clientState)
  );
}

function boundMessage(n: z.infer<typeof notification>, b: Binding): boolean {
  if (!boundSubscription(n, b)) return false;
  const match = /^\/?users\/([^/]+)\/messages\/(.+)$/i.exec(n.resource);
  if (!match) return false;
  const owner = match[1]?.toLowerCase();
  const mailbox = b.mailboxId.toLowerCase();
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  if (owner !== mailbox && owner !== mailbox + '@' + b.tenantId.toLowerCase()) return false;
  // The opaque id may be URL encoded. Only the validated resourceData id is passed to the worker.
  try {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    return decodeURIComponent(match[2]!) === n.resourceData.id;
  } catch {
    return false;
  }
}

export function createGraphApp(deps: {
  bindingFor: (slug: string) => Binding | null;
  lifecycle?: (slug: string, binding: Binding, events: LifecycleEvent[]) => void | Promise<void>;
  enqueueBatch: (events: GraphInboxEvent[]) => void | Promise<void>;
}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'mail-inbound', profile: 'graph' });
  });
  app.post(
    ['/graph/:slug', '/graph/:slug/lifecycle'],
    (req, res, next) => {
      const slug = String(req.params.slug ?? '');
      const binding = SLUG_RE.test(slug) ? deps.bindingFor(slug) : null;
      if (!binding) {
        res.sendStatus(404);
        return;
      }
      res.locals.binding = binding;
      res.locals.slug = slug;
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      res.locals.lifecycle = req.path.replace(/\/$/, '') === '/graph/' + slug + '/lifecycle';
      if (req.query.validationToken !== undefined) {
        const token = req.query.validationToken;
        if (typeof token !== 'string' || !token.length || token.length > 4096) {
          res.sendStatus(400);
          return;
        }
        res
          .set('Cache-Control', 'no-store')
          .set('X-Content-Type-Options', 'nosniff')
          .type('text/plain')
          .send(token);
        return;
      }
      if (!req.is('application/json')) {
        res.sendStatus(415);
        return;
      }
      next();
    },
    express.json({ limit: '512kb' }),
    async (req, res) => {
      const b: Binding = res.locals.binding;
      if (!b.subscriptionId) {
        res.sendStatus(503);
        return;
      }
      if (res.locals.lifecycle) {
        const data = lifecycle.safeParse(req.body);
        if (!data.success) {
          res.sendStatus(400);
          return;
        }
        if (!data.data.value.every((n) => boundSubscription(n, b))) {
          res.sendStatus(403);
          return;
        }
        if (!deps.lifecycle) {
          res.sendStatus(503);
          return;
        }
        try {
          await deps.lifecycle(
            String(res.locals.slug),
            b,
            data.data.value.map((n) => n.lifecycleEvent),
          );
          res.sendStatus(202);
        } catch {
          res.sendStatus(503);
        }
        return;
      }
      const parsed = batch.safeParse(req.body);
      if (!parsed.success) {
        res.sendStatus(400);
        return;
      }
      if (!parsed.data.value.every((n) => boundMessage(n, b))) {
        res.sendStatus(403);
        return;
      }
      const events = parsed.data.value.map((n) => ({
        slug: String(res.locals.slug),
        tenantId: b.tenantId.toLowerCase(),
        mailboxId: b.mailboxId.toLowerCase(),
        messageId: n.resourceData.id,
      }));
      try {
        await deps.enqueueBatch(events);
        res.sendStatus(202);
      } catch {
        res.sendStatus(503);
      }
    },
  );
  app.use(
    (
      err: { status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.sendStatus(err.status === 413 ? 413 : err.status === 400 ? 400 : 503);
    },
  );
  return app;
}
