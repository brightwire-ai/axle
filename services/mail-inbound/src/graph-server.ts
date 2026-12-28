import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createGraphApp, graphBinding } from './graph-inbound.js';
import { GraphInboxQueue } from './graph-queue.js';

/** Standalone profile. The default Mailgun entry point and credentials stay independent. */
const bindings = process.env.GRAPH_INBOUND_BINDINGS_DIR;
const database = process.env.GRAPH_INBOUND_DATABASE;
const port = Number(process.env.PORT ?? 8080);
if (!bindings || !isAbsolute(bindings) || !database || !isAbsolute(database)) {
  throw new Error('Graph profile requires absolute mounted bindings and database paths');
}
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid PORT');
const queue = new GraphInboxQueue(database);
createGraphApp({
  bindingFor(slug) {
    let content: string;
    try {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      content = readFileSync(join(bindings!, slug + '.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('Graph binding unavailable');
    }
    const result = graphBinding.safeParse(JSON.parse(content));
    if (!result.success) throw new Error('Invalid Graph binding');
    const configured = result.data;
    if (!configured.subscriptionId)
      configured.subscriptionId = queue.state({ slug, ...configured }).subscriptionId;
    return configured;
  },
  lifecycle(slug, binding, events) {
    const scope = { slug, tenantId: binding.tenantId, mailboxId: binding.mailboxId };
    const state = queue.state(scope);
    // Periodic maintenance sweeps the cursor even without a lifecycle message.
    if (state.subscriptionId !== binding.subscriptionId)
      throw new Error("subscription isn't managed by this receiver");
    if (events.includes('subscriptionRemoved'))
      queue.setSubscription(scope, binding.subscriptionId, null, 0);
    else if (events.includes('reauthorizationRequired'))
      queue.setSubscription(scope, binding.subscriptionId, binding.subscriptionId, 0);
  },
  enqueueBatch: (events) => queue.enqueueBatch(events),
}).listen(port);
