import { z } from 'zod';
import type { GraphInboxQueue, InboxScope } from './graph-queue.js';

export interface GraphSyncOptions {
  queue: GraphInboxQueue;
  scope: InboxScope;
  notificationUrl: string;
  clientState: string;
  token: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
}
const root = 'https://graph.microsoft.com/v1.0/';
const subscriptionRow = z.object({
  id: z.string().uuid(),
  expirationDateTime: z.string().datetime({ offset: true }),
  notificationUrl: z.string(),
  resource: z.string(),
  changeType: z.string(),
});
const pageSchema = z.object({
  value: z.array(
    z.object({
      id: z
        .string()
        .min(1)
        .max(2048)
        .regex(/^[A-Za-z0-9+/_=-]+$/),
      receivedDateTime: z.string().datetime({ offset: true }).optional(),
      '@removed': z.object({}).optional(),
    }),
  ),
  '@odata.deltaLink': z.string().optional(),
  '@odata.nextLink': z.string().optional(),
});

async function graph(
  opts: GraphSyncOptions,
  url: string,
  method = 'GET',
  body?: object,
): Promise<Response> {
  return (opts.fetch ?? fetch)(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      Authorization: 'Bearer ' + (await opts.token()),
      Prefer: 'IdType="ImmutableId"',
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

// Scope every persisted checkpoint before attaching the bearer token, including on restart.
function deltaUrl(raw: string, mailbox: string): string {
  const url = new URL(raw);
  // Graph emits both slash-separated keys and OData string-key notation.
  const path = url.pathname.replace(/%27/gi, "'");
  const match =
    /^\/v1\.0\/(?:users\/([^/]+)|users\('([^']+)'\))\/(?:mailfolders\/[^/]+|mailfolders\('[^'/]+'\))\/messages\/delta$/i.exec(
      path,
    );
  if (
    url.origin !== 'https://graph.microsoft.com' ||
    url.username ||
    url.password ||
    url.hash ||
    !match ||
    (match[1] ?? match[2])?.toLowerCase() !== mailbox.toLowerCase()
  ) {
    throw new Error('unexpected Graph delta path');
  }
  return url.toString();
}

export async function sweepGraphInbox(opts: GraphSyncOptions, pageBudget = 20): Promise<void> {
  const { scope, queue } = opts;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const base = root + 'users/' + scope.mailboxId + '/mailFolders/inbox/messages/delta';
  for (let i = 0; i < pageBudget; i++) {
    const state = queue.state(scope);
    const url = deltaUrl(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      state.cursor ?? base + '?changeType=created&$select=id,receivedDateTime',
      scope.mailboxId,
    );
    const res = await graph(opts, url);
    if (res.status === 410 && state.cursor) {
      queue.checkpoint(scope, state.cursor, null, []);
      continue;
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    if (!res.ok) throw new Error('Graph delta HTTP ' + res.status);
    const page = pageSchema.parse(await res.json());
    const next = page['@odata.nextLink'];
    const delta = page['@odata.deltaLink'];
    if (Boolean(next) === Boolean(delta)) throw new Error('Graph page needs one checkpoint');
    const events = [];
    for (const msg of page.value) {
      if (msg['@removed']) continue;
      if (!msg.receivedDateTime) throw new Error('Graph message lacks received time');
      if (Date.parse(msg.receivedDateTime) >= state.started)
        events.push({ ...scope, messageId: msg.id });
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    queue.checkpoint(scope, state.cursor, deltaUrl((next ?? delta)!, scope.mailboxId), events);
    if (!next) break;
  }
}

export async function maintainGraphSubscription(opts: GraphSyncOptions): Promise<void> {
  const { scope, queue } = opts;
  const state = queue.state(scope);
  const now = (opts.now ?? Date.now)();
  if (state.subscriptionId && state.expiresAt - now > 12 * 3_600_000) return;
  const expirationDateTime = new Date(now + 23 * 3_600_000).toISOString();
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const resource = 'users/' + scope.mailboxId + "/mailFolders('inbox')/messages";
  const target = new URL(opts.notificationUrl);
  if (
    target.protocol !== 'https:' ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    target.pathname !== '/graph/' + scope.slug
  )
    throw new Error('invalid Graph notification target');
  const check = (s: z.infer<typeof subscriptionRow>) =>
    s.resource.toLowerCase().replace(/^\//, '') === resource.toLowerCase() &&
    s.changeType === 'created' &&
    s.notificationUrl === target.toString();
  let res: Response;
  if (state.subscriptionId) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await graph(opts, root + 'subscriptions/' + state.subscriptionId, 'PATCH', {
      expirationDateTime,
    });
    if (res.status === 404 || res.status === 410) {
      queue.setSubscription(scope, state.subscriptionId, null, 0);
      return maintainGraphSubscription(opts);
    }
  } else {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await graph(opts, root + 'subscriptions', 'POST', {
      changeType: 'created',
      resource,
      notificationUrl: target.toString(),
      clientState: opts.clientState,
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      lifecycleNotificationUrl: target.toString() + '/lifecycle',
      expirationDateTime,
    });
  }
  if (res.status === 409 && !state.subscriptionId) {
    // Creation may have succeeded before the local commit. Recover only an exact single match owned by this app.
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const list = await graph(opts, root + 'subscriptions');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    if (!list.ok) throw new Error('Graph subscription reconciliation HTTP ' + list.status);
    const data = z
      .object({ value: z.array(subscriptionRow), '@odata.nextLink': z.string().optional() })
      .parse(await list.json());
    const matches = data.value.filter(check);
    if (data['@odata.nextLink'] || matches.length !== 1)
      throw new Error('Graph subscription ownership requires reconciliation');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const candidate = matches[0]!;
    queue.setSubscription(scope, null, candidate.id, Date.parse(candidate.expirationDateTime));
    return;
  }
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  if (!res.ok) throw new Error('Graph subscription HTTP ' + res.status);
  const row = subscriptionRow.parse(await res.json());
  if (
    !check(row) ||
    (state.subscriptionId && row.id.toLowerCase() !== state.subscriptionId.toLowerCase())
  )
    throw new Error('unexpected Graph subscription response');
  queue.setSubscription(scope, state.subscriptionId, row.id, Date.parse(row.expirationDateTime));
}
