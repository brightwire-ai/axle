// Inbound webhooks. LiteLLM budget alerting (general_settings.alerting:
// ["webhook"], env WEBHOOK_URL) posts a WebhookEvent with only a content-type
// header, so the shared secret rides in the URL query (?secret=) or, for
// callers that can, in X-Axle-Webhook-Secret. Compared in constant time; the
// tenant is resolved from the key alias (tenant-<slug>) or user id, never
// trusted from a free-text field. Records budget.alert / budget.exceeded on the
// tenant audit stream and notifies hub chat (PRD 17 budget guardrails, 18).

import { safeEqual } from './auth.js';
import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { log } from './log.js';

export const LITELLM_EVENT_MAP = Object.freeze({
  budget_crossed: 'budget.exceeded',
  threshold_crossed: 'budget.alert',
  soft_budget_crossed: 'budget.alert',
  projected_limit_exceeded: 'budget.alert',
  spend_tracked: 'budget.spend',
});

/**
 * Tenant of a LiteLLM webhook event: the spoke team (budget reconcile, llmbudget.js: team_alias `tenant-<slug>`,
 * team_id `axle-tenant-<slug>`), the tenant-<slug> key alias, a `tenant:<slug>` tag, or user_id / team_alias /
 * customer_id shaped like a slug. The team comes first: a team event (event_group team) names no key alias.
 */
export function resolveTenantFromLitellm(body, knownSlug = () => true) {
  const candidates = [];
  const tid = /^axle-tenant-([a-z][a-z0-9-]{1,30}[a-z0-9])$/.exec(String(body.team_id || ''));
  if (tid) candidates.push(tid[1]);
  const talias = /^tenant-([a-z][a-z0-9-]{1,30}[a-z0-9])$/.exec(String(body.team_alias || ''));
  if (talias) candidates.push(talias[1]);
  const alias = String(body.key_alias || '');
  const m = /^tenant-([a-z][a-z0-9-]{1,30}[a-z0-9])$/.exec(alias);
  if (m) candidates.push(m[1]);
  if (Array.isArray(body.tags))
    for (const t of body.tags)
      if (typeof t === 'string' && t.startsWith('tenant:')) candidates.push(t.slice(7));
  for (const k of ['user_id', 'team_alias', 'customer_id'])
    if (typeof body[k] === 'string' && SLUG_RE.test(body[k])) candidates.push(body[k]);
  for (const c of candidates) if (SLUG_RE.test(c) && knownSlug(c)) return c;
  return null;
}

export function createLitellmHook({ secret, audit, chat = null, tenants = null, hubSlug = 'hub' }) {
  return async function handle({ body, query, headers }) {
    if (!secret) throw new HttpError(503, 'litellm webhook not configured');
    const presented = headers['x-axle-webhook-secret'] || query.get('secret') || '';
    if (!presented || !safeEqual(presented, secret))
      throw new HttpError(401, 'invalid webhook secret');
    const event = String(body.event || '');
    const mapped = LITELLM_EVENT_MAP[event] || 'budget.event';
    const known = tenants ? async (s) => Boolean(await tenants.get(s)) : async () => true;
    // resolveTenantFromLitellm is sync; check candidates against the tenant table.
    let slug = resolveTenantFromLitellm(body);
    if (slug && !(await known(slug))) slug = null;
    const data = {
      litellmEvent: event,
      eventGroup: body.event_group || null,
      message: String(body.event_message || '').slice(0, 500),
      spend: typeof body.spend === 'number' ? body.spend : Number(body.spend) || 0,
      maxBudget: body.max_budget ?? null,
      softBudget: body.soft_budget ?? null,
      projectedSpend: typeof body.projected_spend === 'number' ? body.projected_spend : null,
      keyAlias: body.key_alias || null,
      teamId: typeof body.team_id === 'string' ? body.team_id.slice(0, 80) : null,
      teamAlias: typeof body.team_alias === 'string' ? body.team_alias.slice(0, 80) : null,
      // the hashed key only, never a plaintext key
      tokenHash: typeof body.token === 'string' ? body.token.slice(0, 64) : null,
      resolved: Boolean(slug),
    };
    const rec = await audit.append({
      slug: slug || hubSlug,
      event: mapped,
      actor: 'llm-proxy',
      subject: body.key_alias || body.token || '',
      data,
    });
    log.info('litellm webhook', { event, mapped, slug: slug || null });
    if (chat?.enabled && mapped !== 'budget.spend') {
      const icon = mapped === 'budget.exceeded' ? ':rotating_light:' : ':warning:';
      const who = slug
        ? `tenant **${slug}**`
        : `unresolved ${data.teamAlias ? `team \`${data.teamAlias}\`` : `key \`${data.keyAlias || 'n/a'}\``}`;
      const scope = data.eventGroup
        ? ` (${data.eventGroup}${data.keyAlias ? ` ${data.keyAlias}` : ''})`
        : '';
      const msg = `${icon} **${mapped}** for ${who}${scope}: ${data.message || event}. Spend ${data.spend} / max ${data.maxBudget ?? 'n/a'} USD${data.softBudget != null ? `, soft ${data.softBudget}` : ''}. Audit ${rec.id}.`;
      chat.post(msg, { audit: rec.id, slug }).catch(() => {});
    }
    return { status: 202, body: { accepted: true, event: mapped, slug, auditId: rec.id } };
  };
}
