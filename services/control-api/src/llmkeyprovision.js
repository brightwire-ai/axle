// Mint one tenant LiteLLM key directly into Secret Manager. The raw key exists only in this
// process between /key/generate and addSecretVersion; callers and audit receive metadata only.

import { actorOf } from './auth.js';
import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { normaliseBudgets, readBudgetsBlock } from './llmbudget.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';

export function validateLlmKeyInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'body must be an object');
  const unknown = Object.keys(body).filter((key) => !['reason', 'ticket'].includes(key));
  if (unknown.length) throw new HttpError(400, `unknown field(s): ${unknown.join(', ')}`);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const ticket =
    body.ticket === undefined ? null : typeof body.ticket === 'string' ? body.ticket.trim() : '';
  if (reason.length < 8 || reason.length > 240)
    throw new HttpError(400, 'reason must be 8-240 characters');
  if (ticket !== null && (ticket.length < 1 || ticket.length > 120))
    throw new HttpError(400, 'ticket must be 1-120 characters');
  return {
    reason: redactSecrets(reason).text,
    ticket: ticket === null ? null : redactSecrets(ticket).text,
  };
}

export class LlmKeyProvision {
  constructor({ llmproxy, github, gcp, tenants, secrets, audit, fleet, hubSlug = 'hub' } = {}) {
    Object.assign(this, { llmproxy, github, gcp, tenants, secrets, audit, fleet, hubSlug });
    this.running = new Set();
  }

  get enabled() {
    return Boolean(
      this.llmproxy?.enabled &&
        this.github &&
        this.gcp &&
        this.tenants &&
        this.secrets?.enabled &&
        this.fleet?.repo,
    );
  }

  async provision(slug, body, principal) {
    if (!this.enabled) throw new HttpError(503, 'LiteLLM key provisioning is not configured');
    if (!SLUG_RE.test(slug) || slug === this.hubSlug)
      throw new HttpError(400, 'invalid spoke slug');
    const input = validateLlmKeyInput(body);
    await this.tenants.mustExist(slug);
    const secretName = `tenant--${slug}--LLM_PROXY_KEY`;
    // Reuse the secret-provision name policy; no caller can select a different secret.
    await this.secrets.authorize(secretName, { routeSlug: slug, principal });
    if (this.running.has(slug)) throw new HttpError(409, 'key provisioning in progress');
    this.running.add(slug);
    try {
      const alias = `tenant-${slug}`;
      let existing;
      let versionCount;
      try {
        existing = await this.gcp.getSecret(secretName);
        versionCount = existing ? await this.gcp.countSecretVersions(secretName) : 0;
      } catch {
        throw new HttpError(502, 'Secret Manager metadata unavailable');
      }
      const rows = await this.llmproxy.listKeyRows();
      const aliasExists = rows.some((row) => row.key_alias === alias);
      if (
        existing &&
        (existing.labels?.['axle-managed-by'] !== 'control-api' ||
          existing.labels?.['axle-purpose'] !== 'llm-proxy-key')
      ) {
        throw new HttpError(409, 'existing secret is not owned by LiteLLM key provisioning');
      }
      if (versionCount > 0 && aliasExists)
        return { alias, secretName, created: false, alreadyExists: true, versionCount };
      if (versionCount > 0 || aliasExists)
        throw new HttpError(
          409,
          'LiteLLM alias and Secret Manager state disagree; manual recovery required',
        );

      const path = `spokes/${slug}/values.yaml`;
      let file;
      try {
        file = await this.github.getFile(this.fleet.repo, path, this.fleet.base || 'main');
      } catch {
        throw new HttpError(503, 'fleet budget file unavailable');
      }
      if (!file) throw new HttpError(503, 'fleet budget file unavailable');
      let budget;
      try {
        budget = normaliseBudgets(readBudgetsBlock(file.text)).monthlyUsd;
      } catch {
        throw new HttpError(503, 'fleet budget unreadable');
      }
      if (!(budget > 0)) throw new HttpError(409, 'positive fleet monthly budget required');
      const allow = await this.llmproxy.allowlist();
      if (!allow.models.length) throw new HttpError(409, 'model allowlist is empty');

      const actor = actorOf(principal);
      await this.audit.append({
        slug,
        event: 'llmproxy.key_provision_requested',
        actor,
        subject: alias,
        data: {
          secretName,
          budgetUsd: budget,
          budgetSha: file.sha || null,
          allowlistSha: allow.sha,
          reason: input.reason,
          ticket: input.ticket,
        },
      });
      let rawKey;
      try {
        const minted = await this.llmproxy.request('POST', '/key/generate', {
          body: {
            key_alias: alias,
            models: allow.models,
            max_budget: budget,
            budget_duration: '30d',
            metadata: {
              tags: [`tenant:${slug}`],
              tenant: slug,
              minted_by: 'control-api',
              purpose: 'tenant provisioning',
            },
          },
        });
        rawKey = minted?.key;
        if (typeof rawKey !== 'string' || !rawKey) throw new Error('LiteLLM returned no key');
        // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
      } catch (err) {
        await this.audit.append({
          slug,
          event: 'llmproxy.key_provision_failed',
          actor,
          subject: alias,
          data: { stage: 'mint', ticket: input.ticket },
        });
        throw new HttpError(502, 'LiteLLM key mint failed');
      }
      try {
        if (!existing) {
          const created = await this.gcp.createSecret(secretName, {
            'axle-managed-by': 'control-api',
            'axle-purpose': 'llm-proxy-key',
            'axle-tenant': slug,
          });
          if (!created) throw new Error('secret appeared during mint');
        }
        await this.gcp.addSecretVersion(secretName, rawKey);
        // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
      } catch (err) {
        let revoked = false;
        try {
          await this.llmproxy.request('POST', '/key/delete', { body: { key_aliases: [alias] } });
          revoked = true;
        } catch (revokeErr) {
          log.error('LiteLLM key rollback failed', { alias, error: revokeErr.message });
        }
        await this.audit.append({
          slug,
          event: 'llmproxy.key_provision_failed',
          actor,
          subject: alias,
          data: { stage: 'secret', ticket: input.ticket, revoked },
        });
        throw new HttpError(502, 'Secret Manager key storage failed');
      } finally {
        rawKey = null;
      }
      await this.audit.append({
        slug,
        event: 'llmproxy.key_provisioned',
        actor,
        subject: alias,
        data: {
          secretName,
          budgetUsd: budget,
          budgetSha: file.sha || null,
          allowlistSha: allow.sha,
          ticket: input.ticket,
        },
      });
      return {
        alias,
        secretName,
        created: true,
        alreadyExists: false,
        versionCount: 1,
        budgetUsd: budget,
        modelCount: allow.models.length,
      };
    } finally {
      this.running.delete(slug);
    }
  }
}
