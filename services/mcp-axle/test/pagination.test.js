// Pagination arguments are forwarded to the Control API query string.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, spokePlatformUrl } from '../src/edge.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin',
  email: 'admin@example.test',
};
const SPOKE = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:example',
  slug: 'example',
  subject: 'spoke-1',
};
const OBSERVER = {
  kind: 'observer',
  role: 'hub-observer',
  binding: 'hub',
  subject: 'observer:obs-1',
  scopes: ['fleet:read', 'observer:handoff'],
};

function recorder(env = {}) {
  const seen = [];
  return {
    seen,
    deps: {
      controlApiBase: 'http://control.internal',
      env,
      fetchImpl: async (url, init = {}) => {
        seen.push({
          url: String(url),
          method: init.method || 'GET',
          body: init.body ? JSON.parse(init.body) : null,
        });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, items: [] }),
        };
      },
    },
  };
}

test('GitHub extension tools forward cursor, page, and perPage query parameters', async () => {
  const { seen, deps } = recorder({ MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true' });
  const auth = { principal: HUB_ADMIN, controlToken: 'tok' };

  await callTool(
    'repos_projects',
    { repo: 'example-repo', projectNumber: 3, limit: 10, cursor: 'cursor-1' },
    auth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control.internal/api/repos/example-repo/projects' +
      '?project_number=3&limit=10&cursor=cursor-1',
  );

  await callTool(
    'repos_sub_issues',
    { repo: 'example-repo', number: 10, action: 'list', page: 2, perPage: 5 },
    auth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control.internal/api/repos/example-repo/issues/10/sub-issues?page=2&per_page=5',
  );

  await callTool(
    'repos_deployments',
    {
      repo: 'example-repo',
      environment: 'staging',
      ref: 'main',
      deploymentId: 44,
      page: 3,
      perPage: 8,
    },
    auth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control.internal/api/repos/example-repo/deployments' +
      '?environment=staging&ref=main&deployment_id=44&page=3&per_page=8',
  );

  await callTool(
    'repos_discussions',
    {
      repo: 'example-repo',
      discussionNumber: 12,
      categoryId: 'DIC_1',
      limit: 15,
      cursor: 'cursor-2',
    },
    auth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control.internal/api/repos/example-repo/discussions' +
      '?discussion_number=12&category_id=DIC_1&limit=15&cursor=cursor-2',
  );
});

test('spoke, plan, handoff, and workflow lists forward limit and page', async () => {
  const spoke = recorder();
  await callTool(
    'hub_issues',
    { page: 2, perPage: 10, repo: 'axle' },
    { principal: SPOKE, controlToken: 'spoke-token' },
    spoke.deps,
  );
  assert.equal(
    spoke.seen[0].url,
    'http://control.internal/api/tenants/example/hub-repo/issues?repo=axle&page=2&per_page=10',
  );
  await callTool(
    'hub_repo_comments',
    { number: 7, page: 3, perPage: 20 },
    { principal: SPOKE, controlToken: 'spoke-token' },
    spoke.deps,
  );
  assert.equal(
    spoke.seen[1].url,
    'http://control.internal/api/tenants/example/hub-repo/issues/7/comments?page=3&per_page=20',
  );
  assert.equal(
    spokePlatformUrl('http://control.internal', 'example', 'hub_issues', { page: 1, perPage: 30 }),
    'http://control.internal/api/tenants/example/hub-repo/issues?page=1&per_page=30',
  );

  const plans = recorder({ MCP_AXLE_PLANS_ENABLED: 'true' });
  await callTool(
    'plan_list',
    { state: 'open', limit: 4, threadRef: 'thread-1' },
    { principal: HUB_ADMIN, controlToken: 'tok' },
    plans.deps,
  );
  const planUrl = new URL(plans.seen[0].url);
  assert.equal(planUrl.pathname, '/api/hub/plans');
  assert.equal(planUrl.searchParams.get('state'), 'open');
  assert.equal(planUrl.searchParams.get('limit'), '4');
  assert.equal(planUrl.searchParams.get('threadRef'), 'thread-1');

  const handoff = recorder({ MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true' });
  await callTool(
    'maintainer_handoff_list',
    { status: 'open', limit: 6 },
    { principal: OBSERVER, controlToken: 'obs-token' },
    handoff.deps,
  );
  assert.equal(
    handoff.seen[0].url,
    'http://control.internal/api/maintainer-handoffs?status=open&limit=6',
  );

  const workflows = recorder({ MCP_AXLE_WORKFLOWS_ENABLED: 'true' });
  await callTool(
    'repos_workflow_runs',
    { repo: 'example-fleet', workflow: 'install.yml' },
    { principal: HUB_ADMIN, controlToken: 'tok' },
    workflows.deps,
  );
  assert.equal(
    workflows.seen[0].url,
    'http://control.internal/api/repos/example-fleet/workflows/install.yml/runs',
  );
});

test('read-tool query numbers and booleans forward; a non-scalar query is refused', async () => {
  const { seen, deps } = recorder();
  await callTool(
    'repos_pulls',
    { params: { repo: 'example-repo' }, query: { page: 2, per_page: 25, draft: false } },
    { principal: HUB_ADMIN, controlToken: 'tok' },
    deps,
  );
  const url = new URL(seen[0].url);
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('per_page'), '25');
  assert.equal(url.searchParams.get('draft'), 'false');

  await assert.rejects(
    () =>
      callTool(
        'repos_pulls',
        { params: { repo: 'example-repo' }, query: { labels: ['bug'] } },
        { principal: HUB_ADMIN, controlToken: 'tok' },
        deps,
      ),
    (err) => err.code === 'invalid_params' && /query labels must be a string/.test(err.message),
  );
});
