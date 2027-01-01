/** Zero-network unit tests for GithubBackendRouter and end-to-end customer-org routing, overlap fail-closed, policy gates, and audit logs. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type CallerContext, ControlApiClient, ControlApiHttpError } from '../control-api.js';
import { CustomerGithubClient } from '../customer-github.js';
import {
  CustomerCredsError,
  GithubBackendRouter,
  RoutingAmbiguityError,
  TenantPolicyError,
} from '../router.js';
import { createApp } from '../server.js';
import {
  DirTenantPolicySource,
  NoTenantPolicySource,
  type TenantPolicySource,
} from '../tenant-policy.js';
import { EnvCredSource, TenantCredsResolver } from '../tenants.js';

const CTRL_TOKEN = 'control-api-test-token-0123456789abcdef';
const ALPHA_PAT = 'ghp_alphaCustomerPat1234567890abcdef';
const BETA_PAT = 'ghp_betaCustomerPat1234567890abcdef';

const ALPHA_CTX: CallerContext = { slug: 'alpha', persona: 'engineering', requestId: 'req-1' };
const BETA_CTX: CallerContext = { slug: 'beta', persona: 'engineering', requestId: 'req-2' };

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeHarness(opts: {
  customerOrgsEnabled?: boolean;
  writesEnabled?: boolean;
  destructiveEnabled?: boolean;
  controlApiConfigured?: boolean;
  controlApiRepos?: string[];
  controlApiListFails?: boolean;
  envCreds?: NodeJS.ProcessEnv;
  tenantPolicy?: TenantPolicySource;
  now?: () => number;
}) {
  const controlCalls: { url: string; method: string; tenant: string }[] = [];
  const customerCalls: { url: string; method: string; auth: string }[] = [];

  const controlFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    controlCalls.push({
      url,
      method: init?.method ?? 'GET',
      tenant: headers['x-axle-tenant'] ?? '',
    });
    if (url.includes('/hub-repo/repos') || url.endsWith('/api/repos')) {
      if (opts.controlApiListFails) {
        return jsonRes({ error: 'upstream unavailable' }, 503);
      }
      const repos = (opts.controlApiRepos ?? ['axle-org/alpha-site']).map((r) => ({
        repo: r,
        permissions: ['read'],
        source: 'spoke-policy',
      }));
      return jsonRes({ slug: headers['x-axle-tenant'], count: repos.length, repos });
    }
    return jsonRes({ ok: true, from: 'control-api' });
  };

  const customerFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    customerCalls.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.authorization ?? '',
    });
    if (url.includes('/orgs/')) {
      const org = url.split('/orgs/')[1]?.split('/')[0] ?? 'customer-org';
      return jsonRes([
        {
          full_name: `${org}/app`,
          name: 'app',
          default_branch: 'main',
          private: true,
          html_url: `https://github.com/${org}/app`,
        },
      ]);
    }
    if (url.includes('/pulls/') && url.endsWith('/merge')) {
      return jsonRes({ merged: true, sha: 'a'.repeat(40), message: 'Merged' });
    }
    if ((init?.method ?? 'GET') === 'GET' && /\/pulls\/\d+$/.test(url)) {
      return jsonRes({
        number: 1,
        title: 'Customer PR',
        state: 'open',
        draft: false,
        mergeable_state: 'clean',
        head: { sha: 'a'.repeat(40), ref: 'feat' },
        base: { ref: 'main' },
      });
    }
    if (url.match(/\/repos\/[^/]+\/[^/]+$/) && (init?.method ?? 'GET') === 'GET') {
      const parts = url.split('/repos/')[1] ?? 'customer-org/app';
      return jsonRes({
        full_name: parts,
        name: parts.split('/')[1] ?? 'app',
        default_branch: 'main',
        private: true,
      });
    }
    return jsonRes({ number: 1, title: 'Customer Issue', state: 'open', id: 77 });
  };

  const controlApi = new ControlApiClient({
    baseUrl: 'http://control-api.test:8080',
    token: opts.controlApiConfigured === false ? null : CTRL_TOKEN,
    fetchImpl: controlFetch,
  });
  const customerGithub = new CustomerGithubClient({
    fetchImpl: customerFetch,
    now: opts.now,
  });
  const tenantCreds = new TenantCredsResolver(new EnvCredSource(opts.envCreds ?? {}));
  const router = new GithubBackendRouter({
    controlApi,
    customerGithub,
    tenantCreds,
    tenantPolicy: opts.tenantPolicy ?? new NoTenantPolicySource(),
    policy: {
      writesEnabled: opts.writesEnabled ?? false,
      destructiveEnabled: opts.destructiveEnabled ?? false,
      customerOrgsEnabled: opts.customerOrgsEnabled ?? false,
    },
    now: opts.now,
  });

  return { router, controlCalls, customerCalls };
}

test('kill switch MCP_GITHUB_CUSTOMER_ORGS_ENABLED=false routes 100% to ControlApiClient and ignores customer creds', async () => {
  // Even with deliberately broken customer creds, kill switch OFF keeps Phase 2 behavior unchanged
  const { router, controlCalls, customerCalls } = makeHarness({
    customerOrgsEnabled: false,
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__APP_ID: '123', // would be invalid if enabled
    },
  });

  const res = await router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 1 });
  assert.equal(res.backend, 'control-api');
  assert.equal(controlCalls.length, 1);
  assert.equal(customerCalls.length, 0);

  const st = router.status({ slug: 'alpha', persona: 'engineering' }, '0.1.0', true);
  assert.equal((st.customerOrg as Record<string, unknown>).enabled, false);
  assert.equal((st.customerOrg as Record<string, unknown>).state, 'disabled');
  assert.ok(!JSON.stringify(st).includes(ALPHA_PAT));
});

test('routes customer repos to CustomerGithubClient (isolated per tenant) and Axle repos to ControlApiClient', async () => {
  let clockMs = Date.parse('2026-12-17T12:00:00Z');
  const { router, controlCalls, customerCalls } = makeHarness({
    customerOrgsEnabled: true,
    controlApiRepos: ['axle-org/alpha-site'],
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__ORGS: 'customer-org',
      GITHUB__BETA__GITHUB_TOKEN: BETA_PAT,
      GITHUB__BETA__REPOS: 'beta-org/service',
    },
    now: () => clockMs,
  });

  // Alpha customer repo -> CustomerGithubClient using ALPHA_PAT (plus 1 Control API overlap check)
  const cust1 = await router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 1 });
  assert.equal(cust1.backend, 'customer-github');
  assert.equal(customerCalls.at(-1)?.auth, `Bearer ${ALPHA_PAT}`);
  assert.equal(controlCalls.filter((c) => c.url.includes('/hub-repo/repos')).length, 1);

  // Second customer call within 30s reuses cached Axle repo list (no second Control API listRepos)
  clockMs += 10_000;
  const cust2 = await router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 2 });
  assert.equal(cust2.backend, 'customer-github');
  assert.equal(controlCalls.filter((c) => c.url.includes('/hub-repo/repos')).length, 1);

  // After 30s cache expires -> refreshes once
  clockMs += 25_000;
  await router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 3 });
  assert.equal(controlCalls.filter((c) => c.url.includes('/hub-repo/repos')).length, 2);

  // Alpha Axle repo -> ControlApiClient (never touches CustomerGithubClient)
  const beforeCust = customerCalls.length;
  const axleRes = await router.getIssue(ALPHA_CTX, { repo: 'axle-org/alpha-site', number: 5 });
  assert.equal(axleRes.backend, 'control-api');
  assert.equal(customerCalls.length, beforeCust);

  // Beta uses ONLY BETA_PAT for beta-org/service and cannot route alpha's customer-org/app to customer-github
  const betaRes = await router.getIssue(BETA_CTX, { repo: 'beta-org/service', number: 1 });
  assert.equal(betaRes.backend, 'customer-github');
  assert.equal(customerCalls.at(-1)?.auth, `Bearer ${BETA_PAT}`);

  const betaCross = await router.getIssue(BETA_CTX, { repo: 'customer-org/app', number: 1 });
  assert.equal(betaCross.backend, 'control-api', 'beta must never use alpha customer creds');

  // Tenant without customer creds -> ControlApiClient directly
  const gammaCtx: CallerContext = { slug: 'gamma', persona: null, requestId: 'req-3' };
  const gammaRes = await router.getIssue(gammaCtx, { repo: 'axle-org/gamma-site', number: 1 });
  assert.equal(gammaRes.backend, 'control-api');
});

test('fail-closed on exact repo overlap (409), org overlap (409), Control API unreachable (502), and invalid creds (500)', async () => {
  // 1. Exact repo overlap -> 409 RoutingAmbiguityError without calling either backend's getIssue
  const exact = makeHarness({
    customerOrgsEnabled: true,
    controlApiRepos: ['shared-org/shared-repo'],
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__REPOS: 'shared-org/shared-repo',
    },
  });
  await assert.rejects(
    () => exact.router.getIssue(ALPHA_CTX, { repo: 'shared-org/shared-repo', number: 1 }),
    (e: unknown) => e instanceof RoutingAmbiguityError && e.status === 409,
  );
  assert.equal(exact.customerCalls.length, 0);
  assert.equal(exact.controlCalls.filter((c) => c.url.includes('/issues/')).length, 0);

  // 2. Org overlap: ORGS includes shared-org, Axle has shared-org/axle-managed -> 409 even for shared-org/other!
  const orgOverlap = makeHarness({
    customerOrgsEnabled: true,
    controlApiRepos: ['shared-org/axle-managed'],
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__ORGS: 'shared-org',
    },
  });
  await assert.rejects(
    () => orgOverlap.router.getIssue(ALPHA_CTX, { repo: 'shared-org/other-repo', number: 1 }),
    (e: unknown) => e instanceof RoutingAmbiguityError && e.status === 409,
  );
  assert.equal(orgOverlap.customerCalls.length, 0);

  // 3. Control API configured but unreachable during overlap check -> 502 fail closed
  const unreachable = makeHarness({
    customerOrgsEnabled: true,
    controlApiListFails: true,
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__ORGS: 'customer-org',
    },
  });
  await assert.rejects(
    () => unreachable.router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 1 }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 502,
  );
  assert.equal(unreachable.customerCalls.length, 0);

  // 4. Invalid creds -> fail closed (500), never silently falls back to Control API
  const badCreds = makeHarness({
    customerOrgsEnabled: true,
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      // missing ORGS / REPOS!
    },
  });
  await assert.rejects(
    () => badCreds.router.getIssue(ALPHA_CTX, { repo: 'axle-org/alpha-site', number: 1 }),
    (e: unknown) => e instanceof CustomerCredsError && e.status === 500,
  );
  assert.equal(badCreds.controlCalls.length, 0);
  assert.equal(badCreds.customerCalls.length, 0);
});

test('ControlApiClient unconfigured -> customer-only works, non-matching repo fails closed 403', async () => {
  const { router, customerCalls } = makeHarness({
    customerOrgsEnabled: true,
    controlApiConfigured: false,
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__REPOS: 'customer-org/app',
    },
  });

  const ok = await router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 1 });
  assert.equal(ok.backend, 'customer-github');
  assert.equal(customerCalls.length, 1);

  await assert.rejects(
    () => router.getIssue(ALPHA_CTX, { repo: 'unlisted-org/secret', number: 1 }),
    (e: unknown) => e instanceof ControlApiHttpError && e.status === 403,
  );
  assert.equal(customerCalls.length, 1);
});

test('github_list_repos merges backends, fails closed 409 on overlap, and preserves Control API shape without customer creds', async () => {
  // Merged list
  const merged = makeHarness({
    customerOrgsEnabled: true,
    controlApiRepos: ['axle-org/alpha-site'],
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__ORGS: 'customer-org',
    },
  });
  const list = (await merged.router.listRepos(ALPHA_CTX)) as {
    count: number;
    repos: { repo: string; backend: string }[];
    backends: { controlApi: number; customerGithub: number };
  };
  assert.equal(list.count, 2);
  assert.deepEqual(list.backends, { controlApi: 1, customerGithub: 1 });
  assert.deepEqual(
    list.repos.map((r) => [r.repo, r.backend]),
    [
      ['axle-org/alpha-site', 'control-api'],
      ['customer-org/app', 'customer-github'],
    ],
  );

  // Overlap fails closed 409
  const overlap = makeHarness({
    customerOrgsEnabled: true,
    controlApiRepos: ['customer-org/axle-owned'],
    envCreds: {
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__ORGS: 'customer-org',
    },
  });
  await assert.rejects(
    () => overlap.router.listRepos(ALPHA_CTX),
    (e: unknown) => e instanceof RoutingAmbiguityError && e.status === 409,
  );

  // No customer creds -> exact existing Control API payload (no backends wrapper added)
  const noCust = makeHarness({
    customerOrgsEnabled: true,
    controlApiRepos: ['axle-org/alpha-site'],
    envCreds: {},
  });
  const raw = (await noCust.router.listRepos(ALPHA_CTX)) as Record<string, unknown>;
  assert.equal(raw.backends, undefined);
  assert.equal(raw.count, 1);
});

test('tenantPolicy gates: pull_merge default-refused on customer org, allowed only with global destructive + allowPullMerge=true, narrowing and invalid fail-closed', async () => {
  const policyDir = mkdtempSync(join(tmpdir(), 'mcp-github-router-policy-'));
  try {
    const policySource = new DirTenantPolicySource(policyDir);

    // 1. No tenantPolicy file -> github_pull_merge hard-refused even with global destructive enabled
    const noPol = makeHarness({
      customerOrgsEnabled: true,
      writesEnabled: true,
      destructiveEnabled: true,
      controlApiRepos: ['axle-org/alpha-site'],
      envCreds: {
        GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
        GITHUB__ALPHA__ORGS: 'customer-org',
      },
      tenantPolicy: policySource,
    });
    await assert.rejects(
      () => noPol.router.pullMerge(ALPHA_CTX, { repo: 'customer-org/app', number: 1 }),
      (e: unknown) => e instanceof TenantPolicyError && e.status === 403,
    );
    assert.equal(noPol.customerCalls.length, 0);

    // 2. tenantPolicy with allowPullMerge=true -> allowed ONLY when global destructive is ALSO true
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ allowPullMerge: true, repos: ['customer-org/app'] }),
      'utf8',
    );
    const merged = await noPol.router.pullMerge(ALPHA_CTX, {
      repo: 'customer-org/app',
      number: 1,
      sha: 'a'.repeat(40),
    });
    assert.equal(merged.backend, 'customer-github');
    assert.equal(noPol.customerCalls.length, 2);
    assert.equal(noPol.customerCalls[0]?.method, 'GET');
    assert.equal(noPol.customerCalls[1]?.method, 'PUT');

    // Narrowed scope: customer-org/other is NOT in policy.repos so it does NOT route to customer-github
    const narrowed = await noPol.router.getIssue(ALPHA_CTX, {
      repo: 'customer-org/other',
      number: 1,
    });
    assert.equal(narrowed.backend, 'control-api');

    // Global destructive OFF -> allowPullMerge=true MUST NOT widen
    const destOff = makeHarness({
      customerOrgsEnabled: true,
      writesEnabled: true,
      destructiveEnabled: false,
      envCreds: {
        GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
        GITHUB__ALPHA__ORGS: 'customer-org',
      },
      tenantPolicy: policySource,
    });
    await assert.rejects(
      () => destOff.router.pullMerge(ALPHA_CTX, { repo: 'customer-org/app', number: 1 }),
      (e: unknown) => e instanceof TenantPolicyError && e.status === 403,
    );

    // 3. tenantPolicy writesEnabled=false narrows global writesEnabled=true
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ writesEnabled: false }), 'utf8');
    await assert.rejects(
      () =>
        noPol.router.createComment(ALPHA_CTX, { repo: 'customer-org/app', number: 1, body: 'hi' }),
      (e: unknown) => e instanceof TenantPolicyError && e.status === 403,
    );

    // 4. tenantPolicy customerOrgEnabled=false disables customer routing -> falls back to Control API
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ customerOrgEnabled: false }),
      'utf8',
    );
    const disabled = await noPol.router.getIssue(ALPHA_CTX, {
      repo: 'customer-org/app',
      number: 1,
    });
    assert.equal(disabled.backend, 'control-api');

    // 5. Invalid tenantPolicy (unknown key) -> fails closed 403 without calling either backend
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ bogusKey: true }), 'utf8');
    await assert.rejects(
      () => noPol.router.getIssue(ALPHA_CTX, { repo: 'customer-org/app', number: 1 }),
      (e: unknown) => e instanceof TenantPolicyError && e.status === 403,
    );
  } finally {
    rmSync(policyDir, { recursive: true, force: true });
  }
});

test('createApp HTTP /mcp emits backend: customer-github on mcp.mutation audit logs and exposes zero-secret github_status', async () => {
  const audits: Record<string, unknown>[] = [];
  const fakeControlFetch: typeof fetch = async (input) => {
    if (String(input).includes('/hub-repo/repos')) {
      return jsonRes({ slug: 'alpha', count: 1, repos: [{ repo: 'axle-org/alpha-site' }] });
    }
    return jsonRes({ ok: true });
  };
  const fakeCustomerFetch: typeof fetch = async () =>
    jsonRes({ id: 707, html_url: 'https://github.com/customer-org/app/issues/1#issuecomment-707' });

  const { app } = createApp(
    {
      CONTROL_API_TOKEN: CTRL_TOKEN,
      MCP_GITHUB_WRITES_ENABLED: 'true',
      MCP_GITHUB_CUSTOMER_ORGS_ENABLED: 'true',
      GITHUB__ALPHA__GITHUB_TOKEN: ALPHA_PAT,
      GITHUB__ALPHA__ORGS: 'customer-org',
    },
    {
      fetchImpl: fakeControlFetch,
      customerFetchImpl: fakeCustomerFetch,
      logAudit: (entry) => audits.push(entry),
    },
  );
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  try {
    const callTool = async (id: number, name: string, args: Record<string, unknown>) =>
      (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'x-axle-tenant': 'alpha',
            'x-axle-persona': 'engineering',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        })
      ).text();

    // github_status shows controlApi + customerOrg metadata, zero secrets
    const statusText = await callTool(1, 'github_status', {});
    assert.match(statusText, /\\"authMode\\":\s*\\"pat\\"/);
    assert.match(statusText, /\\"customer-org\\"/);
    assert.ok(!statusText.includes(ALPHA_PAT), 'github_status must never expose PAT');
    assert.ok(
      !statusText.includes(CTRL_TOKEN),
      'github_status must never expose Control API token',
    );

    // Mutation on customer repo emits backend: 'customer-github'
    const custComment = await callTool(2, 'github_create_comment', {
      repo: 'customer-org/app',
      number: 1,
      body: 'shipped',
    });
    assert.doesNotMatch(custComment, /"isError":\s*true/);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.backend, 'customer-github');
    assert.equal(audits[0]?.tool, 'github_create_comment');

    // Mutation on Axle repo emits backend: 'control-api'
    const axleComment = await callTool(3, 'github_create_comment', {
      repo: 'axle-org/alpha-site',
      number: 2,
      body: 'noted',
    });
    assert.doesNotMatch(axleComment, /"isError":\s*true/);
    assert.equal(audits.length, 2);
    assert.equal(audits[1]?.backend, 'control-api');
  } finally {
    srv.close();
  }
});
