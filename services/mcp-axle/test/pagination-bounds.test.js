// Out-of-range pagination is rejected at the MCP edge against the advertised schema.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool } from '../src/edge.js';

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

function neverFetch(env = {}) {
  return {
    controlApiBase: 'http://control.internal',
    env,
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
}

async function rejectsRange(name, args, principal, env, pattern) {
  await assert.rejects(
    () => callTool(name, args, { principal, controlToken: 'tok' }, neverFetch(env)),
    (err) => err.code === 'invalid_params' && pattern.test(err.message),
  );
}

test('spoke list tools reject page and perPage outside the advertised bounds', async () => {
  await rejectsRange('hub_issues', { page: 0 }, SPOKE, {}, /page must be an integer from 1 to 100/);
  await rejectsRange(
    'hub_issues',
    { page: 101 },
    SPOKE,
    {},
    /page must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'hub_issues',
    { perPage: 0 },
    SPOKE,
    {},
    /perPage must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'hub_issues',
    { perPage: 101 },
    SPOKE,
    {},
    /perPage must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'hub_repo_comments',
    { number: 7, page: 0 },
    SPOKE,
    {},
    /page must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'hub_repo_comments',
    { number: 7, perPage: 101 },
    SPOKE,
    {},
    /perPage must be an integer from 1 to 100/,
  );
});

test('GitHub extension tools reject page, perPage, and limit outside the advertised bounds', async () => {
  const env = { MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true' };
  await rejectsRange(
    'repos_projects',
    { repo: 'example-repo', limit: 0 },
    HUB_ADMIN,
    env,
    /limit must be an integer from 1 to 50/,
  );
  await rejectsRange(
    'repos_projects',
    { repo: 'example-repo', limit: 51 },
    HUB_ADMIN,
    env,
    /limit must be an integer from 1 to 50/,
  );
  await rejectsRange(
    'repos_sub_issues',
    { repo: 'example-repo', number: 10, action: 'list', page: 0 },
    HUB_ADMIN,
    env,
    /page must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'repos_sub_issues',
    { repo: 'example-repo', number: 10, action: 'list', perPage: 51 },
    HUB_ADMIN,
    env,
    /perPage must be an integer from 1 to 50/,
  );
  await rejectsRange(
    'repos_deployments',
    { repo: 'example-repo', page: 101 },
    HUB_ADMIN,
    env,
    /page must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'repos_deployments',
    { repo: 'example-repo', perPage: 21 },
    HUB_ADMIN,
    env,
    /perPage must be an integer from 1 to 20/,
  );
  await rejectsRange(
    'repos_discussions',
    { repo: 'example-repo', limit: 31 },
    HUB_ADMIN,
    env,
    /limit must be an integer from 1 to 30/,
  );
});

test('plan_list and maintainer_handoff_list reject limit outside the advertised bounds', async () => {
  await rejectsRange(
    'plan_list',
    { limit: 0 },
    HUB_ADMIN,
    { MCP_AXLE_PLANS_ENABLED: 'true' },
    /limit must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'plan_list',
    { limit: 101 },
    HUB_ADMIN,
    { MCP_AXLE_PLANS_ENABLED: 'true' },
    /limit must be an integer from 1 to 100/,
  );
  await rejectsRange(
    'maintainer_handoff_list',
    { limit: 0 },
    OBSERVER,
    { MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true' },
    /limit must be an integer from 1 to 200/,
  );
  await rejectsRange(
    'maintainer_handoff_list',
    { limit: 201 },
    OBSERVER,
    { MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true' },
    /limit must be an integer from 1 to 200/,
  );
});
