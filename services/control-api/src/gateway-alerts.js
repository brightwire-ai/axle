// Gateway container OOMKilled / restart notices for hub and spoke gateways.
// The first successful pod list in a namespace is a baseline: the restart that
// is already on the pod is not posted. A later new restartCount or finishedAt
// posts once. A failed Mattermost post is retried on the next tick.

import { log } from './log.js';

const GATEWAY_LABEL = 'axle.dev/component';

/** Tenant namespace: an explicit override (the hub uses `hub`), otherwise prefix + slug. */
export function tenantNamespace(tenant, prefix = 'spoke-') {
  const override = typeof tenant?.namespace === 'string' ? tenant.namespace.trim() : '';
  if (override) return override;
  if (!tenant?.slug) return '';
  return `${prefix}${tenant.slug}`;
}

/** The gateway container only. Sidecar, browser, and init containers are ignored. */
export function gatewayContainerStates(pod) {
  const statuses = pod?.status?.containerStatuses || [];
  return statuses
    .filter((c) => c?.name === 'gateway')
    .map((c) => {
      const terminated = c.lastState?.terminated || {};
      return {
        name: 'gateway',
        restartCount: Number(c.restartCount) || 0,
        reason: terminated.reason || '',
        exitCode: terminated.exitCode ?? null,
        finishedAt: terminated.finishedAt || '',
      };
    });
}

export function restartFingerprint(namespace, pod, container) {
  const uid = pod?.metadata?.uid || pod?.metadata?.name || '';
  return `${namespace}/${uid}/gateway/${container.restartCount}/${container.finishedAt}`;
}

export function restartMessage({ namespace, podName, container }) {
  const exit = container.exitCode == null ? 'unknown' : String(container.exitCode);
  const finished = container.finishedAt || 'unknown';
  const reason = container.reason || 'unknown';
  return [
    '**Gateway container restarted**',
    `namespace: ${namespace}`,
    `pod: ${podName}`,
    'container: gateway',
    `restartCount: ${container.restartCount}`,
    `lastTermination: ${reason} exit ${exit} finished ${finished}`,
  ].join('\n');
}

export class GatewayAlerts {
  constructor({ kube, tenants, notifier, audit = null, namespacePrefix = 'spoke-' }) {
    this.kube = kube;
    this.tenants = tenants;
    this.notifier = notifier;
    this.audit = audit;
    this.namespacePrefix = namespacePrefix;
    this.seen = new Set();
    this.primed = new Set();
    this.running = false;
  }

  get enabled() {
    return Boolean(this.kube && this.tenants && this.notifier?.enabled);
  }

  async tick() {
    if (!this.enabled) return { posted: 0, skipped: true };
    if (this.running) return { posted: 0, skipped: true };
    this.running = true;
    try {
      return await this.scan();
    } finally {
      this.running = false;
    }
  }

  async scan() {
    const rows = await this.tenants.list();
    let posted = 0;
    for (const tenant of rows || []) {
      if (!tenant?.slug || tenant.status === 'decommissioned') continue;
      const ns = tenantNamespace(tenant, this.namespacePrefix);
      if (!ns) continue;
      let listed;
      try {
        listed = await this.kube.listPods(ns);
      } catch (err) {
        log.warn('gateway alert pod list failed', { namespace: ns, error: err.message });
        continue;
      }
      const items = Array.isArray(listed?.items) ? listed.items : [];
      const primed = this.primed.has(ns);
      const live = new Set();
      for (const pod of items) {
        if (pod?.metadata?.labels?.[GATEWAY_LABEL] !== 'gateway') continue;
        const podName = pod.metadata?.name || '';
        for (const container of gatewayContainerStates(pod)) {
          const id = restartFingerprint(ns, pod, container);
          live.add(id);
          const interesting = container.restartCount >= 1 || container.reason === 'OOMKilled';
          if (!primed || this.seen.has(id) || !interesting) {
            this.seen.add(id);
            continue;
          }
          const message = restartMessage({ namespace: ns, podName, container });
          const result = await this.notifier.post(message, { gateway_alert: true });
          if (!result?.ok) {
            log.warn('gateway alert post failed', {
              namespace: ns,
              pod: podName,
              reason: result?.reason || 'post failed',
            });
            continue;
          }
          this.seen.add(id);
          posted += 1;
          if (this.audit?.append) {
            try {
              await this.audit.append({
                slug: tenant.slug,
                event: 'gateway.restarted',
                actor: 'hub',
                subject: `${ns}/${podName}/gateway`,
                data: {
                  namespace: ns,
                  pod: podName,
                  container: 'gateway',
                  restartCount: container.restartCount,
                  reason: container.reason,
                  exitCode: container.exitCode,
                  finishedAt: container.finishedAt,
                },
              });
            } catch (err) {
              log.warn('gateway alert audit failed', {
                namespace: ns,
                pod: podName,
                error: err.message,
              });
            }
          }
        }
      }
      this.primed.add(ns);
      for (const id of [...this.seen]) {
        if (id.startsWith(`${ns}/`) && !live.has(id)) this.seen.delete(id);
      }
    }
    return { posted };
  }
}
