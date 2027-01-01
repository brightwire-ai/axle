import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { GitHubClient } from '../src/github.js';
import { parseWorkflowAllowlist } from '../src/hub-workflows-contract.js';
import { OidcVerifier } from '../src/oidc.js';
import { Repos } from '../src/repos.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

function makeFakeGithub() {
  const dispatches = [];
  const listed = [];
  return {
    dispatches,
    listed,
    async dispatchWorkflow(repo, workflow, ref, inputs) {
      dispatches.push({ repo, workflow, ref, inputs });
      return { runId: 4242, url: `https://github.com/${repo}/actions/runs/4242` };
    },
    async listWorkflowRuns(repo, workflow, opts) {
      listed.push({ repo, workflow, opts });
      return [
        {
          id: 4242,
          runNumber: 12,
          status: 'completed',
          conclusion: 'success',
          event: 'workflow_dispatch',
          headBranch: opts.branch || 'main',
          headSha: 'a'.repeat(40),
          createdAt: '2026-12-09T18:00:00Z',
          updatedAt: '2026-12-09T18:05:00Z',
          url: `https://github.com/${repo}/actions/runs/4242`,
        },
      ];
    },
  };
}

test('parseWorkflowAllowlist validates entries, rejects overlaps and duplicates, and defaults ref to main', () => {
  const parsed = parseWorkflowAllowlist(
    [
      {
        repo: 'example-fleet',
        workflow: 'install.yml',
        fixedInputs: { verify_only: 'true' },
        allowedInputs: ['conformance_checks'],
      },
      {
        repo: 'other-org/fleet-b',
        workflow: 'adopt-release.yaml',
        ref: 'main',
      },
    ],
    'example-org',
  );
  assert.deepEqual(parsed, [
    {
      repo: 'example-org/example-fleet',
      workflow: 'install.yml',
      ref: 'main',
      fixedInputs: { verify_only: 'true' },
      allowedInputs: ['conformance_checks'],
    },
    {
      repo: 'other-org/fleet-b',
      workflow: 'adopt-release.yaml',
      ref: 'main',
      fixedInputs: {},
      allowedInputs: [],
    },
  ]);

  assert.throws(() => parseWorkflowAllowlist('not-an-array', 'example-org'), /array/);
  assert.throws(
    () => parseWorkflowAllowlist([{ repo: 'example-fleet', workflow: 'install.yml' }], ''),
    /bad repo/,
  );
  assert.throws(
    () =>
      parseWorkflowAllowlist([{ repo: 'example-fleet', workflow: '../evil.yml' }], 'example-org'),
    /bad workflow/,
  );
  assert.throws(
    () =>
      parseWorkflowAllowlist(
        [{ repo: 'example-fleet', workflow: 'install.yml', ref: 'main..evil' }],
        'example-org',
      ),
    /bad ref/,
  );
  assert.throws(
    () =>
      parseWorkflowAllowlist(
        [
          {
            repo: 'example-fleet',
            workflow: 'install.yml',
            fixedInputs: { verify_only: 'true' },
            allowedInputs: ['verify_only'],
          },
        ],
        'example-org',
      ),
    /both fixedInputs and allowedInputs/,
  );
  assert.throws(
    () =>
      parseWorkflowAllowlist(
        [
          { repo: 'example-fleet', workflow: 'install.yml' },
          { repo: 'example-org/example-fleet', workflow: 'install.yml' },
        ],
        'example-org',
      ),
    /duplicate entry/,
  );
});

test('GitHubClient.listWorkflowRuns queries branch-scoped runs and strips unsafe fields', async () => {
  const seen = [];
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl: async (url) => {
      seen.push(String(url));
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 99,
              run_number: 7,
              status: 'completed',
              conclusion: 'success',
              event: 'workflow_dispatch',
              head_branch: 'main',
              head_sha: 'b'.repeat(40),
              created_at: '2026-12-09T18:00:00Z',
              updated_at: '2026-12-09T18:04:00Z',
              html_url: 'https://github.com/example-org/example-fleet/actions/runs/99',
              logs_url: 'https://api.github.com/secret-logs',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  const runs = await client.listWorkflowRuns('example-org/example-fleet', 'install.yml', {
    branch: 'main',
    perPage: 3,
  });
  assert.match(
    seen[0],
    /\/repos\/example-org\/example-fleet\/actions\/workflows\/install\.yml\/runs\?per_page=3&branch=main$/,
  );
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, 99);
  assert.equal(runs[0].conclusion, 'success');
  assert.equal(Object.hasOwn(runs[0], 'logs_url'), false);
});

test('Repos.dispatchWorkflow and workflowRuns enforce allowlist, server-pinned fixedInputs, and input hygiene', async () => {
  const github = makeFakeGithub();
  const events = [];
  const audit = { append: async (ev) => events.push(ev) };
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['example-fleet'],
      workflowAllowlist: [
        {
          repo: 'example-fleet',
          workflow: 'install.yml',
          ref: 'main',
          fixedInputs: { verify_only: 'true' },
          allowedInputs: ['conformance_checks'],
        },
      ],
    },
  });
  const auditLine = { audit: 'Hub admin (operator@example.test)', for: 'operator@example.test' };

  // Unlisted workflow or unlisted repo is refused (403).
  await assert.rejects(
    () =>
      repos.dispatchWorkflow({
        repo: 'example-fleet',
        workflow: 'adopt-release.yml',
        actor: 'human:operator@example.test',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /REPOS_WORKFLOW_ALLOWLIST/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.dispatchWorkflow({
        repo: 'other-repo',
        workflow: 'install.yml',
        actor: 'human:operator@example.test',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /REPOS_ALLOWLIST/.test(e.message),
  );

  // Implicit Hub Pulse adopt-release permit must not widen general dispatch.
  const implicitRepos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['example-fleet'],
      fleet: { repo: 'example-org/example-fleet', base: 'main' },
      workflowAllowlist: [],
      releaseAdoptImplicit: true,
    },
  });
  await assert.rejects(
    () =>
      implicitRepos.dispatchWorkflow({
        repo: 'example-fleet',
        workflow: 'adopt-release.yml',
        inputs: { version: 'v1.4.0' },
        actor: 'human:operator@example.test',
        audit: auditLine,
      }),
    (e) => e.status === 403 && /REPOS_WORKFLOW_ALLOWLIST/.test(e.message),
  );

  // Attempting to override fixedInputs or pass unknown/malicious inputs is refused (400).
  await assert.rejects(
    () =>
      repos.dispatchWorkflow({
        repo: 'example-fleet',
        workflow: 'install.yml',
        inputs: { verify_only: 'false' },
        actor: 'human:operator@example.test',
        audit: auditLine,
      }),
    (e) => e.status === 400 && /server-pinned/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.dispatchWorkflow({
        repo: 'example-fleet',
        workflow: 'install.yml',
        inputs: { extra: 'value' },
        actor: 'human:operator@example.test',
        audit: auditLine,
      }),
    (e) => e.status === 400 && /allowedInputs/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.dispatchWorkflow({
        repo: 'example-fleet',
        workflow: 'install.yml',
        inputs: { conformance_checks: 'argo-health; rm -rf /' },
        actor: 'human:operator@example.test',
        audit: auditLine,
      }),
    (e) => e.status === 400 && /invalid workflow input value/.test(e.message),
  );

  // Valid dispatch merges server-enforced fixedInputs and audits repo.write.
  const dispatched = await repos.dispatchWorkflow({
    repo: 'example-fleet',
    workflow: 'install.yml',
    inputs: { conformance_checks: 'argo-health secrets-isolation' },
    actor: 'human:operator@example.test',
    audit: auditLine,
  });
  assert.equal(dispatched.repo, 'example-org/example-fleet');
  assert.equal(dispatched.workflow, 'install.yml');
  assert.equal(dispatched.ref, 'main');
  assert.deepEqual(dispatched.inputs, {
    conformance_checks: 'argo-health secrets-isolation',
    verify_only: 'true',
  });
  assert.deepEqual(github.dispatches[0], {
    repo: 'example-org/example-fleet',
    workflow: 'install.yml',
    ref: 'main',
    inputs: {
      conformance_checks: 'argo-health secrets-isolation',
      verify_only: 'true',
    },
  });
  assert.equal(events.at(-1).event, 'repo.write');
  assert.equal(events.at(-1).data.op, 'workflow-dispatch');
  assert.deepEqual(events.at(-1).data.inputKeys, ['conformance_checks', 'verify_only']);

  // Listing runs enforces allowlist and branch pinning.
  const listed = await repos.workflowRuns({
    repo: 'example-fleet',
    workflow: 'install.yml',
    limit: 3,
    actor: 'human:operator@example.test',
  });
  assert.equal(listed.runs.length, 1);
  assert.equal(github.listed[0].opts.branch, 'main');
  assert.equal(github.listed[0].opts.perPage, 3);
  assert.equal(events.at(-1).event, 'repo.read');
  assert.equal(events.at(-1).data.op, 'workflow-runs');
});

test('HTTP workflow routes admit hub-admin human and hub token only; hub agents, spokes, and tenants 403', async () => {
  const github = makeFakeGithub();
  const audit = { append: async () => {} };
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['example-fleet'],
      workflowAllowlist: [
        {
          repo: 'example-fleet',
          workflow: 'install.yml',
          fixedInputs: { verify_only: 'true' },
          allowedInputs: ['conformance_checks'],
        },
      ],
    },
  });
  const hubKey = makeKey('RS256', 'hub-1');
  const acmeKey = makeKey('RS256', 'acme-1');
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const hubToken = 'H'.repeat(48);
  const hubAgentToken = 'A'.repeat(48);
  const tenantToken = 'T'.repeat(48);
  const hubAgentHash = sha256Hex(hubAgentToken);
  const tenantHash = sha256Hex(tenantToken);
  const authenticator = createAuthenticator({
    hubToken,
    lookupTenantToken: async (hash) => {
      if (hash === hubAgentHash) {
        return {
          kind: 'hub-agent',
          slug: 'hub',
          persona: 'main',
          role: 'deployment',
          scopes: ['repos:write', 'repos:read'],
        };
      }
      if (hash === tenantHash) {
        return { kind: 'tenant', slug: 'acme', scopes: [] };
      }
      return null;
    },
    oidc: verifier,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {
          mustExist: async (slug) => ({ slug }),
          list: async () => [],
          get: async (slug) => ({ slug }),
        },
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        repos,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminJwt = mint(hubKey, claims({ email: 'operator@example.test' }));
  const spokeJwt = mint(
    acmeKey,
    claims({ iss: ACME_ISSUER, email: 'it@acme.example.test', groups: ['/spoke-admins'] }),
  );
  try {
    const okDispatch = await fetch(
      `${baseUrl}/api/repos/example-fleet/workflows/install.yml/dispatch`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${adminJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: { conformance_checks: 'argo-health' } }),
      },
    );
    assert.equal(okDispatch.status, 202);
    const body = await okDispatch.json();
    assert.equal(body.inputs.verify_only, 'true');
    assert.equal(body.inputs.conformance_checks, 'argo-health');

    const okRuns = await fetch(
      `${baseUrl}/api/repos/example-fleet/workflows/install.yml/runs?limit=2`,
      {
        headers: { authorization: `Bearer ${adminJwt}` },
      },
    );
    assert.equal(okRuns.status, 200);
    assert.equal((await okRuns.json()).runs.length, 1);

    // Hub agent, spoke admin, and tenant tokens are all refused on both dispatch and runs.
    for (const [label, tok] of [
      ['hub-agent', hubAgentToken],
      ['spoke-admin', spokeJwt],
      ['tenant', tenantToken],
    ]) {
      const d = await fetch(`${baseUrl}/api/repos/example-fleet/workflows/install.yml/dispatch`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(d.status, 403, `${label} refused on dispatch`);
      const l = await fetch(`${baseUrl}/api/repos/example-fleet/workflows/install.yml/runs`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(l.status, 403, `${label} refused on runs`);
    }
  } finally {
    server.close();
  }
});
