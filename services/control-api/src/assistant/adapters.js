import { HttpError } from '../http.js';

const contexts = new WeakMap();

/** Share turn config and registered adapters with the queue API and sweep bound to the same queue instance. */
export function registerTurnContext(queue, context) {
  if (queue && typeof queue === 'object') contexts.set(queue, context);
}

export function turnContextFor(queue) {
  return queue && typeof queue === 'object' ? contexts.get(queue) || null : null;
}

// Capabilities describe delivery, never authority supplied by a client.
export class AdapterRegistry {
  constructor() {
    this.adapters = new Map();
  }

  register(door, adapter) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(door) || this.adapters.has(door))
      throw new TypeError('invalid or duplicate adapter');
    if (
      !adapter?.capabilities ||
      typeof adapter.capabilities !== 'object' ||
      Array.isArray(adapter.capabilities)
    )
      throw new TypeError('adapter needs capabilities');
    this.adapters.set(
      door,
      Object.freeze({
        capabilities: Object.freeze(structuredClone(adapter.capabilities)),
        ...(typeof adapter.deliver === 'function' ? { deliver: adapter.deliver } : {}),
        ...(typeof adapter.deliverFollowup === 'function'
          ? { deliverFollowup: adapter.deliverFollowup }
          : {}),
      }),
    );
    return this;
  }

  has(door) {
    return this.adapters.has(door);
  }

  get(door) {
    const adapter = this.adapters.get(door);
    if (!adapter) throw new HttpError(503, 'assistant adapter unavailable');
    return adapter;
  }
}

export function configuredAdapters(config) {
  const registry = new AdapterRegistry();
  for (const rule of config?.rules || []) {
    if (!rule?.door || registry.has(rule.door)) continue;
    registry.register(rule.door, {
      capabilities: { reply: 'pull', attachments: false, progress: true },
    });
  }
  return registry;
}
