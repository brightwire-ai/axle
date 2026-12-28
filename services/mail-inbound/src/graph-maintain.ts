import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { graphBinding } from './graph-inbound.js';
import { GraphInboxQueue } from './graph-queue.js';
import { maintainGraphSubscription, sweepGraphInbox } from './graph-sync.js';
import { Identity } from './identity.js';
import { SLUG_RE } from './tenants.js';

const env = process.env;
const slug = env.GRAPH_INBOUND_SLUG ?? '';
if (
  !SLUG_RE.test(slug) ||
  !isAbsolute(env.GRAPH_INBOUND_BINDINGS_DIR ?? '') ||
  !isAbsolute(env.GRAPH_INBOUND_DATABASE ?? '') ||
  !env.GRAPH_INBOUND_NOTIFICATION_URL
) {
  throw new Error('invalid Graph maintenance configuration');
}
function readBinding() {
  try {
    return graphBinding.parse(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      JSON.parse(readFileSync(join(env.GRAPH_INBOUND_BINDINGS_DIR!, slug + '.json'), 'utf8')),
    );
  } catch {
    throw new Error('Graph binding is missing or invalid');
  }
}
const bind = readBinding();
if (bind.subscriptionId) throw new Error('automatic maintenance requires a managed subscription');
if (env.AZURE_TENANT_ID?.toLowerCase() !== bind.tenantId.toLowerCase())
  throw new Error('Graph identity tenant mismatch');
const identity = new Identity({
  provider: 'azure',
  azure: {
    clientId: env.AZURE_CLIENT_ID,
    tenantId: bind.tenantId,
    federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE,
  },
});
// biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
const queue = new GraphInboxQueue(env.GRAPH_INBOUND_DATABASE!);
const opts = {
  queue,
  scope: { slug, tenantId: bind.tenantId.toLowerCase(), mailboxId: bind.mailboxId.toLowerCase() },
  notificationUrl: env.GRAPH_INBOUND_NOTIFICATION_URL,
  clientState: bind.clientState,
  token: () => identity.token('graph'),
};
// Preserve the independent delta recovery path when subscription creation or renewal is unavailable.
try {
  const results = await Promise.allSettled([
    maintainGraphSubscription(opts),
    sweepGraphInbox(opts),
  ]);
  if (results.some((r) => r.status === 'rejected')) {
    console.error(
      JSON.stringify({
        type: 'graph-inbound.maintenance',
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        subscription: results[0]!.status,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        delta: results[1]!.status,
      }),
    );
    process.exitCode = 1;
  }
} finally {
  queue.close();
}
