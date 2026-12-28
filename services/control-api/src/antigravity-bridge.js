// Maintenance-spoke Antigravity coding harness bridge (#2323).
// Decoupled & opt-in (default off unless ANTIGRAVITY_BRIDGE_ENABLED === 'true'):
// dispatches a bounded Software Factory card contract (`runner: antigravity`,
// `card-state.v1`) from the maintenance spoke board (`maintenanceSpokeSlug`)
// to an external Antigravity worker without running `agy` inside OpenClaw
// Gateway and with zero owner impersonation.
import { createHmac } from 'node:crypto';
import { actorOf } from './auth.js';
import {
  AUDITOR_KIND,
  branchPrefixForTool,
  CODING_AGENT_KIND,
  REPO_FULL_NAME_RE,
  validateAgentBranch,
} from './coding-agent-contract.js';
import { HttpError } from './http.js';

export const ANTIGRAVITY_TOOL = 'antigravity';
export const ANTIGRAVITY_DISPATCH_SCHEMA = 'axle.antigravity.dispatch.v1';
export const DEFAULT_MAINTENANCE_SPOKE_SLUG = 'axle-maint';
export const WORKFLOW_SLASH_COMMANDS = Object.freeze({
  fix: null,
  plan: '/plan',
  goal: '/goal',
});

const SLUG_RE = /^[a-z][a-z0-9-]{0,40}$/;
const CARD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const REQUIRED_SF_SECTIONS = Object.freeze(['BRIEF', 'SCOPE', 'BUDGET', 'VERIFY']);
const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  'token',
  'pat',
  'password',
  'apikey',
  'api_key',
  'secret',
  'oauth',
  'ownercredentials',
  'credentials',
]);

function extractSection(markdown, heading) {
  const text = String(markdown || '');
  const re = new RegExp(
    `(?:^|\\n)##[ \\t]+${heading}\\b[^\\n]*\\n([\\s\\S]*?)(?=\\n##[ \\t]+|$)`,
    'i',
  );
  const m = re.exec(text);
  return m ? m[1].trim() : '';
}

function parseRunnerFromCard(description) {
  const budget = extractSection(description, 'BUDGET');
  const m = /^runner:[ \t]*`?([a-z0-9_-]+)`?/im.exec(budget);
  return m ? m[1].trim().toLowerCase() : '';
}

function parseScopeRepo(description) {
  const scope = extractSection(description, 'SCOPE');
  const m = /^repo:[ \t]*`?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)`?/im.exec(scope);
  return m ? m[1].trim() : '';
}

function assertNoCredentialFields(obj) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      throw new HttpError(400, `antigravity dispatch must not embed credential field ${key}`);
    }
  }
}

function isDispatcherAllowed(principal) {
  if (!principal || typeof principal !== 'object') return false;
  if (
    principal.kind === CODING_AGENT_KIND ||
    principal.kind === AUDITOR_KIND ||
    principal.kind === 'tenant' ||
    principal.kind === 'runner' ||
    principal.kind === 'observer'
  ) {
    return false;
  }
  if (principal.kind === 'human') {
    return principal.role === 'hub-admin' && principal.binding === 'hub';
  }
  if (principal.kind === 'hub-agent') {
    return principal.persona === 'main';
  }
  return false;
}

export function validateAntigravityDispatchInput(
  body,
  { allowedRepos = new Set(), maintenanceSpokeSlug = DEFAULT_MAINTENANCE_SPOKE_SLUG } = {},
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'dispatch payload must be a JSON object');
  }
  assertNoCredentialFields(body);

  const slug = String(body.slug || '')
    .trim()
    .toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new HttpError(400, 'valid maintenance spoke slug is required');
  }
  if (slug !== maintenanceSpokeSlug) {
    throw new HttpError(
      403,
      `antigravity bridge is isolated to maintenance spoke ${maintenanceSpokeSlug}, not ${slug}`,
    );
  }

  const cardId = String(body.cardId || '').trim();
  if (!CARD_ID_RE.test(cardId)) {
    throw new HttpError(400, 'valid cardId is required');
  }

  const cardDescription = String(body.cardDescription || '').trim();
  if (!cardDescription) {
    throw new HttpError(400, 'cardDescription with Software Factory contract sections is required');
  }
  for (const section of REQUIRED_SF_SECTIONS) {
    if (!extractSection(cardDescription, section)) {
      throw new HttpError(400, `Software Factory card missing required ## ${section} section`);
    }
  }
  if (!cardDescription.includes('card-state.v1')) {
    throw new HttpError(400, 'Software Factory card must declare card-state.v1 state');
  }
  const cardRunner = parseRunnerFromCard(cardDescription);
  if (cardRunner !== ANTIGRAVITY_TOOL) {
    throw new HttpError(
      400,
      `Software Factory card runner must be ${ANTIGRAVITY_TOOL} (got ${cardRunner || 'missing'})`,
    );
  }

  const repo = String(body.repo || parseScopeRepo(cardDescription) || '').trim();
  if (!REPO_FULL_NAME_RE.test(repo)) {
    throw new HttpError(400, 'repo must use owner/name format');
  }
  if (!(allowedRepos instanceof Set) || allowedRepos.size === 0) {
    throw new HttpError(503, 'antigravity bridge requires a non-empty repository allowlist');
  }
  if (!allowedRepos.has(repo.toLowerCase())) {
    throw new HttpError(403, `repo ${repo} is not in antigravity bridge allowlist`);
  }

  let branch;
  try {
    branch = validateAgentBranch(ANTIGRAVITY_TOOL, body.branch);
  } catch (err) {
    const msg = err.message || 'invalid branch';
    throw new HttpError(msg.startsWith('branch must start with') ? 403 : 400, msg);
  }

  const mode = String(body.mode || 'fix')
    .trim()
    .toLowerCase();
  if (!Object.hasOwn(WORKFLOW_SLASH_COMMANDS, mode)) {
    throw new HttpError(400, `mode must be one of fix, plan, goal (got ${mode})`);
  }

  const canonicalIssue =
    typeof body.canonicalIssue === 'string' && body.canonicalIssue.trim()
      ? body.canonicalIssue.trim()
      : null;

  return {
    slug,
    cardId,
    repo,
    branch,
    mode,
    slashCommand: WORKFLOW_SLASH_COMMANDS[mode],
    canonicalIssue,
    cardDescription,
  };
}

export class AntigravityBridge {
  constructor({
    enabled = false,
    maintenanceSpokeSlug = DEFAULT_MAINTENANCE_SPOKE_SLUG,
    allowedRepos = [],
    webhookUrl = '',
    webhookSecret = '',
    enqueue = null,
    agentProfiles = null,
    issueOwnership = null,
    audit = null,
    fetchImpl = null,
    now = () => new Date(),
  } = {}) {
    this.enabled = enabled === true;
    this.maintenanceSpokeSlug =
      String(maintenanceSpokeSlug || DEFAULT_MAINTENANCE_SPOKE_SLUG)
        .trim()
        .toLowerCase() || DEFAULT_MAINTENANCE_SPOKE_SLUG;
    this.allowedRepos = new Set(
      (Array.isArray(allowedRepos) ? allowedRepos : [])
        .map((r) =>
          String(r || '')
            .trim()
            .toLowerCase(),
        )
        .filter((r) => REPO_FULL_NAME_RE.test(r)),
    );
    this.webhookUrl = String(webhookUrl || '').trim();
    this.webhookSecret = String(webhookSecret || '').trim();
    this.enqueue = typeof enqueue === 'function' ? enqueue : null;
    this.agentProfiles = agentProfiles;
    this.issueOwnership = issueOwnership;
    this.audit = audit;
    this.fetchImpl = fetchImpl || globalThis.fetch?.bind(globalThis) || null;
    this.now = now;
  }

  async dispatch(principal, body = {}) {
    if (!this.enabled) {
      throw new HttpError(503, 'antigravity maintenance-spoke bridge is not enabled');
    }
    if (!isDispatcherAllowed(principal)) {
      throw new HttpError(
        403,
        'only hub-admin or maintenance-spoke main coordinator may dispatch external antigravity runs',
      );
    }

    const input = validateAntigravityDispatchInput(body, {
      allowedRepos: this.allowedRepos,
      maintenanceSpokeSlug: this.maintenanceSpokeSlug,
    });

    if (input.canonicalIssue) {
      if (typeof this.issueOwnership?.verifyIssueOwnership !== 'function') {
        throw new HttpError(
          503,
          'issue ownership verification is not wired for canonicalIssue dispatch',
        );
      }
      await this.issueOwnership.verifyIssueOwnership({
        slug: input.slug,
        canonicalIssue: input.canonicalIssue,
        expectedOwner: ANTIGRAVITY_TOOL,
        authority: 'verified',
        principal,
        currentCardId: input.cardId,
      });
    }

    let profileSha256 = null;
    if (this.agentProfiles?.getProfile) {
      try {
        const profile = this.agentProfiles.getProfile(
          {
            kind: CODING_AGENT_KIND,
            binding: 'hub',
            agentTool: ANTIGRAVITY_TOOL,
            scopes: ['agent-profile:read'],
          },
          ANTIGRAVITY_TOOL,
        );
        profileSha256 = profile?.files?.profileYaml?.sha256 || null;
      } catch (err) {
        if (err instanceof HttpError && err.status === 503) {
          profileSha256 = null;
        } else {
          throw err;
        }
      }
    }

    const envelope = {
      schemaVersion: ANTIGRAVITY_DISPATCH_SCHEMA,
      kind: 'coding.dispatch',
      runner: ANTIGRAVITY_TOOL,
      slug: input.slug,
      boardIsolation: 'maintenance-spoke-only',
      cardId: input.cardId,
      canonicalIssue: input.canonicalIssue,
      repo: input.repo,
      branch: input.branch,
      branchPrefix: branchPrefixForTool(ANTIGRAVITY_TOOL),
      mode: input.mode,
      slashCommand: input.slashCommand,
      draftPrOnly: true,
      requireSignedOffCommits: true,
      ownerImpersonation: false,
      identity: { kind: CODING_AGENT_KIND, tool: ANTIGRAVITY_TOOL },
      profileSha256,
      brief: extractSection(input.cardDescription, 'BRIEF'),
      scope: extractSection(input.cardDescription, 'SCOPE'),
      budget: extractSection(input.cardDescription, 'BUDGET'),
      verify: extractSection(input.cardDescription, 'VERIFY'),
      dispatchedAt: this.now().toISOString(),
    };

    let transport;
    if (this.webhookUrl) {
      if (!this.webhookSecret) {
        throw new HttpError(
          503,
          'antigravity bridge webhook requires a signing secret before delivery',
        );
      }
      if (typeof this.fetchImpl !== 'function') {
        throw new HttpError(503, 'fetch implementation unavailable for antigravity webhook');
      }
      const rawBody = JSON.stringify(envelope);
      const signature = `sha256=${createHmac('sha256', this.webhookSecret).update(rawBody, 'utf8').digest('hex')}`;
      const res = await this.fetchImpl(this.webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-axle-signature-256': signature,
          'x-axle-dispatch-schema': ANTIGRAVITY_DISPATCH_SCHEMA,
        },
        body: rawBody,
      });
      if (!res?.ok) {
        throw new HttpError(
          502,
          `antigravity webhook failed with status ${res?.status || 'unknown'}`,
        );
      }
      transport = 'webhook';
    } else if (this.enqueue) {
      await this.enqueue(envelope, { principal, input });
      transport = 'queue';
    } else {
      throw new HttpError(
        503,
        'antigravity bridge requires a configured webhookUrl or enqueue transport',
      );
    }

    if (this.audit?.append) {
      await this.audit.append({
        slug: input.slug,
        event: 'antigravity.dispatch',
        actor: actorOf(principal),
        subject: `${input.repo}@${input.branch}`,
        data: {
          cardId: input.cardId,
          canonicalIssue: input.canonicalIssue,
          repo: input.repo,
          branch: input.branch,
          mode: input.mode,
          slashCommand: input.slashCommand,
          transport,
          profileSha256,
        },
      });
    }

    return {
      ...envelope,
      transport,
    };
  }
}
