// Hub runners for Axle MCP (docs/runbooks/axle-mcp-hub-runners.md).
//
// A hub admin lands code through a coding runner instead of local git. The
// route is pinned to tenant hub and sits outside the generic operator routes,
// where runners:create / runners:read stay forbidden. The runner is created by
// the existing Runners service with the human principal, so the requester and
// the runner.created audit actor are `human:<email> via <client>`. Repository
// policy fails closed: a RUNNER_REPO_POLICIES entry must name principal
// `human`, and every op must be inside its paths. The PR is a draft with review
// on. pullRequest false is the direct preview push: the Control API applies the
// same site-preview/<slug> content-repo check as a tenant runner brief. Nothing
// here merges.

import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import {
  assertRunnersArguments,
  HUB_RUNNERS_CLIENTS,
  HUB_RUNNERS_MAX_LIST,
  hubRunnersTool,
} from './hub-runners-contract.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import { previewBranch } from './runners.js';

export const HUMAN_REQUESTER_PREFIX = 'human:';
const UNKNOWN = 'unknown runner on this edge';

function redacted(text, max) {
  if (text == null || text === '') return null;
  return redactSecrets(String(text).slice(0, max)).text;
}

/** A direct preview push recorded on the spoke: no pull request, branch site-preview/<slug>. */
export function isDirectPreview(r) {
  return r?.pullRequest === false && r.branch === previewBranch(r.slug);
}

function previewPush(result) {
  const push = result?.push;
  if (!push || typeof push !== 'object') return null;
  const sha = typeof push.sha === 'string' ? push.sha : '';
  const ref = typeof push.ref === 'string' ? push.ref : '';
  if (!sha && !ref) return null;
  return { sha, ref };
}

function usageCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function usageView(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  return {
    requests: usageCount(usage.requests),
    failed: usageCount(usage.failed),
    promptTokens: usageCount(usage.promptTokens),
    completionTokens: usageCount(usage.completionTokens),
    totalTokens: usageCount(usage.totalTokens),
    cost: 'unknown',
  };
}

/** Fields safe to show the hub admin. No log, no LLM key alias, no fetch URL, no op contents. */
export function hubRunnerView(r) {
  if (!r) return null;
  const task = r.task && typeof r.task === 'object' ? r.task : {};
  const ops = Array.isArray(task.ops)
    ? task.ops.map((op) => ({ op: op.op, path: op.path }))
    : undefined;
  const pr =
    r.pr && typeof r.pr === 'object'
      ? { url: r.pr.url, number: r.pr.number, branch: r.pr.branch || null }
      : null;
  return {
    id: r.id,
    status: r.status,
    requester: r.requester,
    repo: r.repo,
    base: r.base,
    branch: r.branch,
    title: r.title,
    reason: r.reason,
    review: r.review,
    pullRequest: r.pullRequest !== false,
    card: r.card || null,
    budgetUsd: r.budgetUsd ?? null,
    timeoutSeconds: r.timeoutSeconds ?? null,
    task: {
      kind: task.kind === 'edit' ? 'ops' : task.kind,
      draft: task.draft === true,
      ...(ops ? { ops } : {}),
    },
    pr,
    push: previewPush(r.result),
    error: redacted(r.result?.error, 2048),
    usage: usageView(r.result?.usage),
    createdAt: r.createdAt || null,
    claimedAt: r.claimedAt || null,
    completedAt: r.completedAt || null,
  };
}

/** The card URL is the brief. pullRequest and branch are passed beside it and are not card fields. */
export function runnerBodyFromArgs(args) {
  return { card: args.card };
}

export class HubRunners {
  /** runners: the Runners service (runners.js). Null leaves the route at 503. */
  constructor({ slug = 'hub', config, audit, runners = null }) {
    this.slug = slug || 'hub';
    this.config = { enabled: config?.enabled === true, allowWrites: config?.allowWrites === true };
    this.auditStream = audit;
    this.runners = runners;
  }

  assertCaller(principal) {
    if (principal?.kind !== 'human' || principal.role !== 'hub-admin') {
      throw new HttpError(403, 'hub-admin principal with hub binding required');
    }
    if (principal.binding !== 'hub')
      throw new HttpError(403, 'spoke principals cannot use hub runners on this edge');
    if (!HUB_RUNNERS_CLIENTS.includes(principal.client))
      throw new HttpError(403, 'hub runners require an Axle MCP client');
    if (!principal.email || !principal.subject)
      throw new HttpError(403, 'hub-admin principal with hub binding required');
  }

  async record(principal, data) {
    if (!this.auditStream) return;
    const event =
      data.outcome === 'ok'
        ? 'hub.runners.call'
        : data.outcome === 'error'
          ? 'hub.runners.error'
          : 'hub.runners.denied';
    try {
      await this.auditStream.append({
        slug: this.slug,
        event,
        actor: actorOf(principal),
        subject: data.runner || data.tool || '',
        data: {
          ...data,
          email: typeof principal?.email === 'string' ? principal.email : '',
          oidcSubject: typeof principal?.subject === 'string' ? principal.subject : '',
        },
      });
    } catch (err) {
      log.error('hub runners audit failed', { tool: data.tool, error: err.message });
    }
  }

  requireRunners() {
    const svc = this.runners;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!svc || !svc.enabled)
      throw new HttpError(
        503,
        'runners are not configured (RUNNER_JOB_TEMPLATE_PATH / Kubernetes client)',
      );
    return svc;
  }

  async getHuman(id) {
    const r = await this.requireRunners().get(id);
    if (!r || !String(r.requester || '').startsWith(HUMAN_REQUESTER_PREFIX))
      throw new HttpError(404, UNKNOWN);
    // Hub drafts stay on tenant hub. A preview push is recorded on the spoke, same as
    // POST /api/tenants/:slug/runners, and is still this human's runner.
    if (r.slug !== this.slug && !isDirectPreview(r)) throw new HttpError(404, UNKNOWN);
    return r;
  }

  /** body: { name, arguments }. Throws HttpError. Audit carries ids and paths, never op contents. */
  async call(principal, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(400, 'body must be a JSON object');
    const extra = Object.keys(body).filter((key) => key !== 'name' && key !== 'arguments');
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    const name = body.name;
    const tool = hubRunnersTool(name);
    const base = { tool: typeof name === 'string' ? name : '', tier: tool?.tier || 'unknown' };

    const deny = async (status, message, more = {}) => {
      await this.record(principal, { ...base, ...more, outcome: 'denied', reason: message });
      throw new HttpError(status, message);
    };

    try {
      this.assertCaller(principal);
    } catch (err) {
      await this.record(principal, { ...base, outcome: 'denied', reason: err.message });
      throw err;
    }
    if (!tool) return deny(404, 'unknown runners tool');
    if (!this.config.enabled) return deny(403, 'hub runners are disabled');
    if (tool.tier === 'write' && !this.config.allowWrites)
      return deny(403, 'hub runner writes are disabled');

    let args;
    try {
      args = assertRunnersArguments(name, body.arguments == null ? {} : body.arguments);
    } catch (err) {
      return deny(400, err.message);
    }

    const scope =
      name === 'runners_create'
        ? {
            card: args.card,
            ...(args.pullRequest === false ? { pullRequest: false, branch: args.branch } : {}),
          }
        : name === 'runners_get'
          ? { runner: args.id }
          : {};
    try {
      let result;
      if (name === 'runners_create') {
        const created = await this.requireRunners().dispatchCard(
          runnerBodyFromArgs(args),
          principal,
          {
            slug: this.slug,
            route: 'hub',
            ...(args.pullRequest === false ? { pullRequest: false, branch: args.branch } : {}),
            instruction: this.runners?.cfg?.instructionDispatchEnabled === true,
            surface: 'pulse-assistant',
          },
        );
        result = created?.kind === 'subagent' ? created : hubRunnerView(created);
        scope.runner = created?.id || '';
      } else if (name === 'runners_get') {
        result = hubRunnerView(await this.getHuman(args.id));
      } else {
        const limit = Math.min(args.limit || 20, HUB_RUNNERS_MAX_LIST);
        const rows = await this.requireRunners().list({
          status: args.status,
          limit: HUB_RUNNERS_MAX_LIST,
          requesterPrefix: HUMAN_REQUESTER_PREFIX,
        });
        const visible = rows.filter(
          (r) =>
            String(r.requester || '').startsWith(HUMAN_REQUESTER_PREFIX) &&
            (r.slug === this.slug || isDirectPreview(r)),
        );
        result = { runners: visible.slice(0, limit).map(hubRunnerView) };
      }
      await this.record(principal, { ...base, outcome: 'ok', ...scope });
      return result;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      const message = String(err.message || 'hub runners call failed').slice(0, 400);
      if (err instanceof HttpError && status >= 400 && status < 500) {
        await this.record(principal, { ...base, ...scope, outcome: 'denied', reason: message });
        throw err;
      }
      await this.record(principal, { ...base, ...scope, outcome: 'error', reason: message });
      if (err instanceof HttpError) throw err;
      throw new HttpError(status, message);
    }
  }
}
