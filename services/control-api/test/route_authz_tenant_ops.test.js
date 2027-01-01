// Route-level authorization: specialists, observer consent, releases, spoke
// hub-repo comments, tenant audit, build artefacts, identity-provider writes,
// and web map/crawl/extract/schedules. Allowed, denied, and cross-tenant cases.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { BuiltArtefactRegister, MemoryBuiltArtefactStore } from '../src/artefact-register.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintTenantToken,
  parseBearer,
} from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { FirecrawlProxy } from '../src/firecrawl.js';
import { ObserverConsent } from '../src/observer-consent.js';
import { Releases } from '../src/releases.js';
import { Repos } from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { MemorySpecialistRepo, Specialists } from '../src/specialists.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGcp, MemPool } from './fakes.js';

const HUB = 'H'.repeat(48);
const ACME = 'acme';
const BETA = 'beta';
const PUBLIC = 'https://example.com/docs';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const SHA = 'a'.repeat(40);
const FLEET = 'example-org/example-fleet';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-hub-admin',
  email: 'admin@example.test',
  scopes: ['requests:approve', 'repos:read', 'releases:read'],
};
const SPOKE_ADMIN_ACME = {
  kind: 'human',
  role: 'spoke-admin',
  binding: `tenant:${ACME}`,
  subject: 'sub-spoke-acme',
  email: 'lead@acme.example',
  scopes: [],
};
const SPOKE_ADMIN_BETA = {
  kind: 'human',
  role: 'spoke-admin',
  binding: `tenant:${BETA}`,
  subject: 'sub-spoke-beta',
  email: 'lead@beta.example',
  scopes: [],
};

const HUMANS = {
  'human-hub-admin': HUB_ADMIN,
  'human-spoke-acme': SPOKE_ADMIN_ACME,
  'human-spoke-beta': SPOKE_ADMIN_BETA,
};

const SPECIALIST_ENT = {
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace', 'sharepoint'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'sharepoint',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
};

function marketing(over = {}) {
  return {
    id: 'marketing',
    name: 'Marketing',
    description: 'Send website and campaign drafts. Do not send legal work.',
    delegate: 'Send campaign drafts and site copy. Do not send contracts.',
    requestedBy: 'requester',
    instructions:
      'You write and review this spoke website and campaigns. Read the files before you draft.',
    skills: ['site-copy'],
    dataAccess: ['sharepoint'],
    modelTier: 'subscription',
    canSpawn: [],
    ...over,
  };
}

function tenantsFixture() {
  return {
    mustExist: async (slug) => {
      if (![ACME, BETA, 'hub'].includes(slug)) {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return { slug };
    },
    get: async (slug) => ([ACME, BETA, 'hub'].includes(slug) ? { slug } : null),
    hubDomain: async () => 'example.com',
    getFleetValues: async () => ({}),
  };
}

function agentRow(persona, role) {
  return {
    id: `agent-${persona}`,
    slug: 'hub',
    kind: 'hub-agent',
    persona,
    role,
    scopes: scopesForRole(role),
  };
}

async function withServer({ router, lookupTenantToken, humans = HUMANS }, fn) {
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: lookupTenantToken || (async () => null),
  });
  const wrapped = {
    authenticate: async (req) => {
      const token = parseBearer(req.headers.authorization);
      if (token && humans[token]) return humans[token];
      return authenticator.authenticate(req);
    },
  };
  const server = createServer(
    createHandler({ router, authenticator: wrapped, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, token, body = undefined, headers = {}) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  try {
    await fn({ call });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

class ConsentTestPool {
  constructor() {
    this.codes = new Map();
    this.tokens = new Map();
  }
  async query(sql, params = []) {
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q.startsWith('INSERT INTO observer_consent_codes')) {
      const [code_hash, label, scopes, expires_in_days, consumer_origin, approved_by, expires_at] =
        params;
      const row = {
        code_hash,
        label,
        scopes: JSON.parse(scopes),
        expires_in_days,
        consumer_origin,
        approved_by,
        expires_at,
        consumed_at: null,
      };
      this.codes.set(code_hash, row);
      return { rows: [row] };
    }
    if (q.startsWith('UPDATE observer_consent_codes SET consumed_at')) {
      const [code_hash, nowIso] = params;
      const row = this.codes.get(code_hash);
      if (!row || row.consumed_at !== null || Date.parse(row.expires_at) <= Date.parse(nowIso)) {
        return { rows: [] };
      }
      row.consumed_at = nowIso;
      return { rows: [row] };
    }
    if (q.startsWith('INSERT INTO tokens')) {
      const [id, slug, token_hash, label, created_by, role, scopes, expires_at] = params;
      const row = {
        id,
        slug,
        token_hash,
        label,
        created_by,
        kind: 'observer',
        role,
        scopes,
        expires_at,
      };
      this.tokens.set(id, row);
      return { rows: [row] };
    }
    throw new Error(`Unexpected SQL in ConsentTestPool: ${q}`);
  }
}

function firecrawlFetch() {
  return async (url, init) => {
    const href = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    const json = (status, payload) => ({
      status,
      ok: status >= 200 && status < 300,
      text: async () => JSON.stringify(payload),
    });
    if (href.endsWith('/map')) {
      return json(200, { success: true, links: [{ url: PUBLIC, title: 'Docs' }] });
    }
    if (href.endsWith('/crawl') && init?.method === 'POST') {
      return json(200, { success: true, id: 'crawl-1' });
    }
    if (href.includes('/crawl/')) {
      return json(200, {
        success: true,
        status: 'completed',
        completed: 1,
        total: 1,
        data: [{ markdown: 'crawled', metadata: { sourceURL: body.url || PUBLIC, title: 'Docs' } }],
      });
    }
    if (href.endsWith('/extract')) {
      return json(200, { success: true, data: { title: 'Docs' } });
    }
    return json(200, {
      success: true,
      data: { markdown: 'page', metadata: { title: 'Docs', statusCode: 200, sourceURL: PUBLIC } },
    });
  };
}

test('specialist write and decision routes enforce persona, role, and tenant slug', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const repo = new MemorySpecialistRepo();
  const specialists = new Specialists({
    repo,
    audit: new FakeAudit(),
    directives: { create: async () => ({ id: 'd1' }) },
    entitlement: async () => SPECIALIST_ENT,
  });
  const tenants = tenantsFixture();
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentRow('reviewer', 'reviewer');
    return null;
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    specialists,
  });

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const created = await call(
      'POST',
      `/api/tenants/${ACME}/specialists`,
      acme.token,
      marketing(),
      { 'x-axle-persona': 'main' },
    );
    assert.equal(created.status, 201);

    const updated = await call(
      'POST',
      `/api/tenants/${ACME}/specialists/marketing`,
      acme.token,
      { description: 'Send updated campaign drafts. Do not send legal work.' },
      { 'x-axle-persona': 'main' },
    );
    assert.equal(updated.status, 200);

    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/specialists`,
          acme.token,
          marketing({ id: 'ops' }),
          {
            'x-axle-persona': 'engineering',
          },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/specialists`, beta.token, marketing({ id: 'x' }), {
          'x-axle-persona': 'main',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/specialists`,
          reviewer.token,
          marketing({ id: 'y' }),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/specialists/marketing/retire`,
          acme.token,
          {},
          { 'x-axle-persona': 'engineering' },
        )
      ).status,
      403,
    );

    const pending = await call(
      'POST',
      `/api/tenants/${ACME}/specialists`,
      acme.token,
      marketing({ id: 'campaigns', extraTools: ['planka/planka_list_projects'] }),
      { 'x-axle-persona': 'main' },
    );
    assert.equal(pending.status, 201);

    const decided = await call(
      'POST',
      `/api/tenants/${ACME}/specialists/campaigns/decision`,
      'human-spoke-acme',
      { decision: 'approve' },
    );
    assert.equal(decided.status, 200);

    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/specialists/campaigns/decision`,
          'human-spoke-beta',
          {
            decision: 'reject',
          },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/specialists/campaigns/decision`,
          acme.token,
          { decision: 'reject' },
          { 'x-axle-persona': 'main' },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/specialists/campaigns/decision`, HUB, {
          decision: 'reject',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/specialists/campaigns/decision`,
          'human-hub-admin',
          {
            decision: 'reject',
          },
        )
      ).status,
      403,
    );

    const retired = await call(
      'POST',
      `/api/tenants/${ACME}/specialists/marketing/retire`,
      acme.token,
      {},
      { 'x-axle-persona': 'main' },
    );
    assert.equal(retired.status, 200);
  });
});

test('observer consent approve and exchange enforce hub admin and hub service token', async () => {
  const acme = mintTenantToken(ACME);
  const reviewer = mintHubAgentToken('reviewer');
  const pool = new ConsentTestPool();
  const audit = new FakeAudit();
  const tokens = new Tokens({
    pool,
    audit,
    tenants: { get: async (slug) => (slug === 'hub' ? { slug: 'hub' } : null) },
    hubSlug: 'hub',
  });
  const observerConsent = new ObserverConsent({
    pool,
    tokens,
    audit,
    config: { enabled: true, handoffEnabled: false, deploymentTier: 'production' },
  });
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === reviewer.hash) return agentRow('reviewer', 'reviewer');
    return null;
  };
  const router = buildRouter({
    tenants: tenantsFixture(),
    directives: {},
    telemetry: {},
    requests: {},
    tokens,
    audit,
    breakglass: {},
    observerTokensEnabled: true,
    observerConsent,
  });
  const approveBody = {
    label: 'maint-ro',
    scopes: ['tenants:read'],
    consumerCallback: 'https://pulse.example.com/api/admin/integrations/remote-mcp/callback',
    state: 'state_12345678',
  };

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const approved = await call('POST', '/api/observer-tokens/consent-approve', HUB, approveBody);
    assert.equal(approved.status, 201);
    const approvedBody = await approved.json();

    const humanApproved = await call(
      'POST',
      '/api/observer-tokens/consent-approve',
      'human-hub-admin',
      { ...approveBody, state: 'state_87654321' },
    );
    assert.equal(humanApproved.status, 201);

    assert.equal(
      (await call('POST', '/api/observer-tokens/consent-approve', acme.token, approveBody)).status,
      403,
    );
    assert.equal(
      (await call('POST', '/api/observer-tokens/consent-approve', reviewer.token, approveBody))
        .status,
      403,
    );
    assert.equal(
      (await call('POST', '/api/observer-tokens/consent-approve', 'human-spoke-acme', approveBody))
        .status,
      403,
    );

    const exchanged = await call('POST', '/api/observer-tokens/consent-exchange', HUB, {
      code: approvedBody.code,
    });
    assert.equal(exchanged.status, 200);

    assert.equal(
      (await call('POST', '/api/observer-tokens/consent-exchange', acme.token, { code: 'x' }))
        .status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/observer-tokens/consent-exchange', 'human-hub-admin', {
          code: 'x',
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('POST', '/api/observer-tokens/consent-exchange', reviewer.token, { code: 'x' }))
        .status,
      403,
    );
  });
});

test('release record, build, adopt, and merge enforce caller type and role', async () => {
  const acme = mintTenantToken(ACME);
  const reviewer = mintHubAgentToken('reviewer');
  const deployment = mintHubAgentToken('deployment');
  const reliability = mintHubAgentToken('reliability');
  const pool = new MemPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  gcp.triggers = {
    image: {
      id: 'trig-axle-images-0001',
      name: 'trig-axle-images-0001',
      github: { push: { branch: '^main$' } },
    },
  };
  const releases = new Releases({
    pool,
    audit,
    gcp,
    config: {
      sources: { image: 'example-org/axle' },
      triggers: { image: ['trig-axle-images-0001'] },
    },
    hubSlug: 'hub',
  });
  const recorded = await releases.recordManual(
    {
      kind: 'image',
      name: 'control-api',
      digest: DIGEST,
      ticket: 'AX-9',
    },
    { kind: 'hub', slug: null },
  );
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === reviewer.hash) return agentRow('reviewer', 'reviewer');
    if (hash === deployment.hash) return agentRow('deployment', 'deployment');
    if (hash === reliability.hash) return agentRow('reliability', 'reliability');
    return null;
  };
  const requests = {
    hubSlug: 'hub',
    releaseTargets: { 'control-api': { slug: 'hub' } },
    loadCanary: async () => ACME,
    create: async (slug, input) => ({ id: 'req-1', slug, status: 'pending', ...input }),
  };
  const merged = [];
  const github = {
    appLogin: 'axle-bot[bot]',
    installationRepositories: async () => [{ fullName: FLEET, name: 'example-fleet' }],
    pullRequest: async () => ({
      number: 42,
      title: 'Adopt release',
      state: 'open',
      merged: false,
      draft: false,
      headRef: 'release/v1.4.0',
      baseRef: 'main',
      headSha: SHA,
      author: 'github-actions[bot]',
      mergeable: true,
      mergeableState: 'clean',
      url: `https://github.com/${FLEET}/pull/42`,
    }),
    pullRequestFiles: async () => [{ filename: 'versions.yaml', status: 'modified' }],
    listPullRequestReviews: async () => [],
    commitChecks: async () => ({ pending: 0, failed: 0, total: 1, names: ['ci'] }),
    mergeQueueStatus: async () => ({ enabled: false }),
    mergePullRequest: async (repo, number, opts) => {
      merged.push({ repo, number, opts });
      return { merged: true, sha: SHA, message: 'merged' };
    },
    markPullRequestReady: async () => ({ number: 42, draft: false }),
    dispatchWorkflow: async () => ({ runId: '1', url: null }),
    listWorkflowRuns: async () => [],
  };
  const repos = new Repos({
    github,
    audit,
    loadPolicy: async () => ({
      defaultClass: 'class_b',
      rules: [],
      hubAdmin: { mergeWithoutApproval: true },
      hubAgent: { mergeWhenGreen: [] },
    }),
    config: {
      org: 'example-org',
      allowlist: ['example-fleet'],
      fleet: { repo: FLEET },
      workflowAllowlist: [
        {
          repo: FLEET,
          workflow: 'adopt-release.yml',
          ref: 'main',
          allowedInputs: ['version', 'digest', 'downgrade'],
        },
      ],
    },
  });
  const confirmations = new ConfirmationStore();
  const router = buildRouter({
    tenants: tenantsFixture(),
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit,
    breakglass: {},
    releases,
    repos,
    confirmations,
  });

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const recordOk = await call('POST', '/api/releases', HUB, {
      kind: 'image',
      name: 'control-api',
      digest: `sha256:${'b'.repeat(64)}`,
      ticket: 'AX-10',
    });
    assert.equal(recordOk.status, 201);
    assert.equal(
      (
        await call('POST', '/api/releases', acme.token, {
          kind: 'image',
          name: 'control-api',
          digest: DIGEST,
          ticket: 'AX-10',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/releases', deployment.token, {
          kind: 'image',
          name: 'control-api',
          digest: DIGEST,
          ticket: 'AX-10',
        })
      ).status,
      403,
    );

    const buildBody = { kind: 'image', trigger: 'trig-axle-images-0001', ticket: 'AX-11' };
    const buildOk = await call('POST', '/api/releases/build', deployment.token, buildBody);
    assert.ok([200, 202].includes(buildOk.status), `build allowed got ${buildOk.status}`);
    assert.equal((await call('POST', '/api/releases/build', HUB, buildBody)).status, 202);
    assert.equal((await call('POST', '/api/releases/build', acme.token, buildBody)).status, 403);
    assert.equal(
      (await call('POST', '/api/releases/build', reviewer.token, buildBody)).status,
      403,
    );

    const adoptOk = await call('POST', `/api/releases/${recorded.id}/adopt`, reliability.token, {
      target: 'control-api',
    });
    assert.equal(adoptOk.status, 201);
    assert.equal(
      (
        await call('POST', `/api/releases/${recorded.id}/adopt`, acme.token, {
          target: 'control-api',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/releases/${recorded.id}/adopt`, reviewer.token, {
          target: 'control-api',
        })
      ).status,
      403,
    );

    const mergeDeniedHub = await call('POST', '/api/hub/releases/merge', HUB, {
      repo: FLEET,
      number: 42,
      sha: SHA,
    });
    assert.equal(mergeDeniedHub.status, 403);
    assert.equal(
      (
        await call('POST', '/api/hub/releases/merge', acme.token, {
          repo: FLEET,
          number: 42,
          sha: SHA,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/hub/releases/merge', 'human-spoke-acme', {
          repo: FLEET,
          number: 42,
          sha: SHA,
        })
      ).status,
      403,
    );

    const preview = await call('POST', '/api/confirmations', 'human-hub-admin', {
      action: 'release.merge',
      repo: FLEET,
      number: 42,
      sha: SHA,
    });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json();
    const accepted = await call(
      'POST',
      `/api/confirmations/${previewBody.id}/accept`,
      'human-hub-admin',
      {},
    );
    assert.equal(accepted.status, 200);
    const mergeOk = await call('POST', '/api/hub/releases/merge', 'human-hub-admin', {
      repo: FLEET,
      number: 42,
      sha: SHA,
      confirmationId: previewBody.id,
    });
    assert.equal(mergeOk.status, 200);

    const adoptPreview = await call('POST', '/api/confirmations', 'human-hub-admin', {
      action: 'release.adopt',
      version: 'v1.4.0',
      digest: DIGEST,
    });
    assert.equal(adoptPreview.status, 200);
    const adoptPreviewBody = await adoptPreview.json();
    assert.equal(
      (
        await call(
          'POST',
          `/api/confirmations/${adoptPreviewBody.id}/accept`,
          'human-hub-admin',
          {},
        )
      ).status,
      200,
    );
    const hubAdopt = await call('POST', '/api/hub/releases/adopt', 'human-hub-admin', {
      version: 'v1.4.0',
      digest: DIGEST,
      confirmationId: adoptPreviewBody.id,
    });
    assert.equal(hubAdopt.status, 202);
    assert.equal(
      (
        await call('POST', '/api/hub/releases/adopt', acme.token, {
          version: 'v1.4.0',
          digest: DIGEST,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/hub/releases/adopt', HUB, {
          version: 'v1.4.0',
          digest: DIGEST,
        })
      ).status,
      403,
    );
  });
});

test('spoke hub-repo comment edit and delete stay on the calling tenant', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const updates = [];
  const deletes = [];
  const spokeIssue = {
    cfg: {},
    updateComment: async (input) => {
      updates.push(input);
      return { id: input.id, body: input.body };
    },
    deleteComment: async (input) => {
      deletes.push(input);
      return { deleted: true, id: input.id };
    },
  };
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentRow('reviewer', 'reviewer');
    return null;
  };
  const router = buildRouter({
    tenants: tenantsFixture(),
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    spokeIssue,
  });

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const edited = await call(
      'PATCH',
      `/api/tenants/${ACME}/hub-repo/comments/9001`,
      acme.token,
      { body: 'updated note' },
      { 'x-axle-persona': 'main' },
    );
    assert.equal(edited.status, 200);
    const removed = await call('DELETE', `/api/tenants/${ACME}/hub-repo/comments/9001`, acme.token);
    assert.equal(removed.status, 200);

    assert.equal(
      (
        await call('PATCH', `/api/tenants/${ACME}/hub-repo/comments/9001`, beta.token, {
          body: 'nope',
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('DELETE', `/api/tenants/${ACME}/hub-repo/comments/9001`, beta.token)).status,
      403,
    );
    assert.equal(
      (
        await call('PATCH', `/api/tenants/${BETA}/hub-repo/comments/9001`, acme.token, {
          body: 'nope',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('PATCH', `/api/tenants/${ACME}/hub-repo/comments/9001`, reviewer.token, {
          body: 'nope',
        })
      ).status,
      403,
    );
    assert.equal(updates.length, 1);
    assert.equal(deletes.length, 1);
  });
});

test('tenant audit writes, build artefacts, and identity-provider writes enforce slug and role', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const reliability = mintHubAgentToken('reliability');
  const deployment = mintHubAgentToken('deployment');
  const audit = new FakeAudit();
  const artefactRegister = new BuiltArtefactRegister({
    store: new MemoryBuiltArtefactStore(),
    audit,
  });
  const created = [];
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentRow('reviewer', 'reviewer');
    if (hash === reliability.hash) return agentRow('reliability', 'reliability');
    if (hash === deployment.hash) return agentRow('deployment', 'deployment');
    return null;
  };
  const router = buildRouter({
    tenants: tenantsFixture(),
    directives: {},
    telemetry: {},
    requests: {
      create: async (slug, input) => {
        created.push({ slug, input });
        return { id: `r-${created.length}`, slug, status: 'pending', ...input };
      },
    },
    tokens: {},
    audit,
    breakglass: {},
    artefactRegister,
  });
  const artefactBody = {
    artefactKey: 'dashboard:sales-overview',
    owner: 'owner@example.com',
    target: 'dashboard',
    repo: 'example-org/acme-content',
    path: 'dashboards/sales-overview.json',
    commitSha: SHA,
  };

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const auditOk = await call('POST', `/api/tenants/${ACME}/audit`, acme.token, {
      event: 'sidecar.note',
      data: { ok: true },
    });
    assert.equal(auditOk.status, 201);
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/audit`, reliability.token, {
          event: 'hub.note',
          data: {},
        })
      ).status,
      201,
    );
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/audit`, beta.token, { event: 'sidecar.note' }))
        .status,
      403,
    );
    assert.equal(
      (await call('POST', `/api/tenants/${BETA}/audit`, acme.token, { event: 'sidecar.note' }))
        .status,
      403,
    );
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/audit`, reviewer.token, { event: 'hub.note' }))
        .status,
      403,
    );

    const registered = await call(
      'POST',
      `/api/tenants/${ACME}/builds/artefacts`,
      acme.token,
      artefactBody,
    );
    assert.equal(registered.status, 201);
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/builds/artefacts`, beta.token, artefactBody))
        .status,
      403,
    );
    assert.equal(
      (await call('POST', `/api/tenants/${BETA}/builds/artefacts`, acme.token, artefactBody))
        .status,
      403,
    );
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/builds/artefacts`, reviewer.token, artefactBody))
        .status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/builds/artefacts`, reliability.token, {
          ...artefactBody,
          artefactKey: 'dashboard:ops-overview',
        })
      ).status,
      201,
    );

    const idpOk = await call('POST', `/api/tenants/${ACME}/identity-providers`, acme.token, {
      provider: 'google',
      hostedDomain: 'example.com',
    });
    assert.equal(idpOk.status, 201);
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/identity-providers`, deployment.token, {
          provider: 'google',
          hostedDomain: 'example.com',
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/identity-providers`, beta.token, {
          provider: 'google',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${BETA}/identity-providers`, acme.token, {
          provider: 'google',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${ACME}/identity-providers`, reviewer.token, {
          provider: 'google',
        })
      ).status,
      403,
    );
  });
});

test('web map, crawl, extract, and schedules stay on the calling tenant', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const firecrawl = new FirecrawlProxy({
    config: {
      enabled: true,
      url: 'http://firecrawl.platform.svc:3002',
      apiPrefix: '/v2',
      apiKey: '',
      cacheTtlSeconds: 3600,
      ratePerMinute: 20,
      pagesPerDay: 200,
      maxCrawlPages: 25,
      respectRobots: false,
      userAgent: 'AxleBot',
      scheduleEnabled: true,
    },
    fetchImpl: firecrawlFetch(),
    audit: new FakeAudit(),
    resolveHost: async () => ['93.184.216.34'],
  });
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentRow('reviewer', 'reviewer');
    return null;
  };
  const router = buildRouter({
    tenants: tenantsFixture(),
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    firecrawl,
  });

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const persona = { 'x-axle-persona': 'main' };
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/web/map`, acme.token, { url: PUBLIC }, persona))
        .status,
      200,
    );
    const crawl = await call(
      'POST',
      `/api/tenants/${ACME}/web/crawl`,
      acme.token,
      { url: PUBLIC, limit: 1 },
      persona,
    );
    assert.equal(crawl.status, 200);
    assert.equal(
      (await call('GET', `/api/tenants/${ACME}/web/crawl/crawl-1`, acme.token, undefined, persona))
        .status,
      200,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/web/extract`,
          acme.token,
          { urls: [PUBLIC], prompt: 'title' },
          persona,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/web/schedules`,
          acme.token,
          { url: PUBLIC, cron: '@daily', limit: 1 },
          persona,
        )
      ).status,
      200,
    );
    assert.equal((await call('GET', `/api/tenants/${ACME}/web/schedules`, acme.token)).status, 200);

    for (const [method, path, body] of [
      ['POST', `/api/tenants/${ACME}/web/map`, { url: PUBLIC }],
      ['POST', `/api/tenants/${ACME}/web/crawl`, { url: PUBLIC, limit: 1 }],
      ['GET', `/api/tenants/${ACME}/web/crawl/crawl-1`, undefined],
      ['POST', `/api/tenants/${ACME}/web/extract`, { urls: [PUBLIC], prompt: 'title' }],
      ['POST', `/api/tenants/${ACME}/web/schedules`, { url: PUBLIC, cron: '@daily', limit: 1 }],
      ['GET', `/api/tenants/${ACME}/web/schedules`, undefined],
    ]) {
      assert.equal((await call(method, path, beta.token, body, persona)).status, 403, path);
      assert.equal((await call(method, path, reviewer.token, body, persona)).status, 403, path);
    }
    assert.equal(
      (await call('POST', `/api/tenants/${BETA}/web/map`, acme.token, { url: PUBLIC }, persona))
        .status,
      403,
    );
    assert.equal((await call('GET', `/api/tenants/${BETA}/web/schedules`, acme.token)).status, 403);
  });
});
