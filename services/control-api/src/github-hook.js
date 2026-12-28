// Hub-admin inspection and repair for the Control API GitHub App webhook (#1732).
// Secrets are never returned, logged, or echoed in error messages.

import { HttpError } from './http.js';

export const WANTED_EVENTS = Object.freeze([
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
]);

/** Scrub any known webhook secret strings from an error or log message. */
export function textWithoutSecrets(message, secrets = []) {
  let out = String(message || '');
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

/** Return only the non-secret fields of a GitHub App hook configuration. */
export function publicHook(current) {
  return {
    url: String(current?.url || ''),
    contentType: String(current?.content_type || ''),
    insecureSsl: String(current?.insecure_ssl ?? ''),
  };
}

/**
 * Compare the live GitHub App hook with the deployment's desired hook config.
 * Subscribed events are not writable through PATCH /app/hook/config, so missing
 * wanted events are reported in `events.unchangeable` for an org owner to accept.
 */
export function hookDrift({ current, events, url }) {
  const hook = publicHook(current);
  const fields = [];
  if (hook.url !== url) fields.push({ field: 'url', actual: hook.url, wanted: url });
  if (hook.contentType !== 'json') {
    fields.push({ field: 'content_type', actual: hook.contentType, wanted: 'json' });
  }
  if (hook.insecureSsl !== '0') {
    fields.push({ field: 'insecure_ssl', actual: hook.insecureSsl, wanted: '0' });
  }
  const subscribed = [
    ...new Set((Array.isArray(events) ? events : []).map((event) => String(event))),
  ];
  const unchangeable = WANTED_EVENTS.filter((event) => !subscribed.includes(event));
  return {
    drifted: fields.length > 0,
    fields,
    hook,
    events: {
      subscribed,
      wanted: [...WANTED_EVENTS],
      unchangeable,
      note: unchangeable.length
        ? 'Subscribed events are not updated through /app/hook/config. An org owner accepts them on the App.'
        : '',
    },
    secretConfigured: true,
  };
}

/** Extract metadata from the latest ping delivery without request or response bodies. */
export function pingDelivery(deliveries) {
  const list = Array.isArray(deliveries) ? deliveries : [];
  const ping = list.find((row) => row && (row.event === 'ping' || row.action === 'ping'));
  if (!ping) return null;
  return {
    id: ping.id ?? null,
    statusCode: ping.status_code ?? null,
    deliveredAt: ping.delivered_at || null,
    event: 'ping',
    redelivery: Boolean(ping.redelivery),
  };
}

/** Build the public webhook status view (never includes secrets). */
export function webhookStatus({ webhook, config, issueFollow, appConfigured }) {
  const metrics = typeof webhook?.metrics === 'function' ? webhook.metrics() : {};
  const rejected = metrics.rejected || {};
  const mode = config?.mode || 'auto';
  const secretOn = Boolean(config?.secret);
  const enabled = mode !== 'off' && secretOn && Boolean(appConfigured);
  let reason = 'ok';
  if (mode === 'off') reason = 'disabled';
  else if (!secretOn) reason = 'webhook secret is not configured';
  else if (!appConfigured) reason = 'github app is not configured';

  const pollSelected = Boolean(config?.pollFallback);
  const pollActive = Boolean(issueFollow?.enabled);
  let pollReason = '';
  if (pollSelected && pollActive) pollReason = 'no ingress; the issue-follow sweep is on';
  else if (pollSelected) pollReason = 'no ingress; the issue-follow sweep is not running';
  else if (pollActive) pollReason = 'the issue-follow sweep is on';

  return {
    enabled,
    mode,
    url: config?.url || null,
    ingress: Boolean(config?.ingress),
    reason,
    lastDeliveryAt: metrics.lastDeliveryAt || null,
    signatureFailures: (rejected.bad_signature || 0) + (rejected.missing_signature || 0),
    unmapped: metrics.unmapped || 0,
    deduped: metrics.deduped || 0,
    pollingSweep: { active: pollActive, selected: pollSelected, reason: pollReason },
    repairOnStart: Boolean(config?.repairOnStart),
  };
}

/** Require hub token, or a human/service-account hub-admin bound to `hub`. */
export function assertGithubHookAdmin(principal) {
  if (principal?.kind === 'hub') return;
  if (
    (principal?.kind === 'human' || principal?.kind === 'service-account') &&
    principal.role === 'hub-admin' &&
    principal.binding === 'hub'
  ) {
    return;
  }
  throw new HttpError(403, 'github webhook admin is only for a hub admin');
}

export class GithubHookAdmin {
  constructor({ github = null, webhook = null, config, issueFollow = null } = {}) {
    this.github = github;
    this.webhook = webhook;
    this.config = config || {};
    this.issueFollow = issueFollow;
  }

  secrets() {
    return [this.config.secret, this.config.previous].filter(
      (value) => typeof value === 'string' && value.length > 0,
    );
  }

  fail(err) {
    if (err instanceof HttpError) return err;
    return new HttpError(
      502,
      textWithoutSecrets(err?.message || 'github hook request failed', this.secrets()) ||
        'github hook request failed',
    );
  }

  status({ ping = false } = {}) {
    const view = webhookStatus({
      webhook: this.webhook,
      config: this.config,
      issueFollow: this.issueFollow,
      appConfigured: Boolean(this.github),
    });
    if (!ping) return Promise.resolve(view);
    return this.pingCheck().then((row) => ({ ...view, ping: row }));
  }

  async pingCheck() {
    if (!this.github) return { available: false, reason: 'github app is not configured' };
    try {
      const ping = pingDelivery(await this.github.hookDeliveries());
      return ping ? { available: true, found: true, ...ping } : { available: true, found: false };
    } catch (err) {
      return {
        available: false,
        reason: textWithoutSecrets(err?.message || 'ping check failed', this.secrets()),
      };
    }
  }

  async read() {
    if (!this.github) throw new HttpError(503, 'github app is not configured');
    try {
      const current = await this.github.hookConfig();
      const events = await this.github.appEvents();
      const report = hookDrift({ current, events, url: this.config.url || '' });
      report.secretConfigured = Boolean(this.config.secret);
      return report;
    } catch (err) {
      throw this.fail(err);
    }
  }

  /**
   * PATCH /app/hook/config. Subscribed events cannot be changed by this API and remain
   * in `events.unchangeable`. `redeliverPing` is off unless explicitly requested.
   */
  async repair({ redeliverPing = false } = {}) {
    if (!this.github) throw new HttpError(503, 'github app is not configured');
    if (!this.config.secret) throw new HttpError(409, 'webhook secret is not configured');
    if (!this.config.url) throw new HttpError(409, 'webhook url is not configured');
    let report;
    try {
      const current = await this.github.hookConfig();
      const events = await this.github.appEvents();
      report = hookDrift({ current, events, url: this.config.url });
      await this.github.updateHookConfig({
        url: this.config.url,
        content_type: 'json',
        secret: this.config.secret,
        insecure_ssl: '0',
      });
    } catch (err) {
      throw this.fail(err);
    }
    const out = { ...report, repaired: true };
    if (redeliverPing) out.ping = await this.redeliverPing();
    return out;
  }

  async redeliverPing() {
    try {
      const ping = pingDelivery(await this.github.hookDeliveries());
      if (!ping?.id) return { redelivered: false, reason: 'no ping delivery' };
      await this.github.redeliverHook(ping.id);
      return {
        redelivered: true,
        id: ping.id,
        statusCode: ping.statusCode,
        deliveredAt: ping.deliveredAt,
      };
    } catch (err) {
      throw this.fail(err);
    }
  }
}

/** Optional startup repair (off unless `enabled` is true). Never throws. */
export function scheduleHookRepair(admin, { enabled, logger }) {
  if (!enabled || !admin) return null;
  const log = logger || { info() {}, warn() {} };
  return Promise.resolve()
    .then(() => admin.repair())
    .then((report) => {
      log.info('github webhook repair', {
        reason: 'startup',
        drifted: Boolean(report?.drifted),
        unchangeable: report?.events?.unchangeable || [],
      });
      return report;
    })
    .catch((err) => {
      log.warn('github webhook repair failed', {
        reason: 'startup',
        error: textWithoutSecrets(err?.message || 'repair failed', admin.secrets()),
      });
      return null;
    });
}

/** Register hub-admin-only GitHub webhook inspection and repair routes. */
export function addGithubHookRoutes(router, githubHook) {
  router.add('GET', '/api/github/webhooks/status', async ({ principal, query }) => {
    assertGithubHookAdmin(principal);
    if (!githubHook) throw new HttpError(503, 'github webhook admin is not configured');
    const ping = query?.get?.('ping');
    return githubHook.status({ ping: ping === 'true' || ping === '1' });
  });
  router.add('GET', '/api/github/hook/config', async ({ principal }) => {
    assertGithubHookAdmin(principal);
    if (!githubHook) throw new HttpError(503, 'github webhook admin is not configured');
    return githubHook.read();
  });
  router.add('POST', '/api/github/hook/config', async ({ principal, body }) => {
    assertGithubHookAdmin(principal);
    if (!githubHook) throw new HttpError(503, 'github webhook admin is not configured');
    if (body?.repair !== true) {
      throw new HttpError(400, 'set repair to true to update the GitHub App hook');
    }
    if (body.redeliverPing != null && typeof body.redeliverPing !== 'boolean') {
      throw new HttpError(400, 'redeliverPing must be a boolean');
    }
    return githubHook.repair({ redeliverPing: body.redeliverPing === true });
  });
}
