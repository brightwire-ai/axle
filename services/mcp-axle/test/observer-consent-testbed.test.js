import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertReposArguments, hubReposCatalog } from '../../control-api/src/hub-repos-contract.js';
import {
  hubWorkflowsCatalog,
  hubWorkflowsMayCall,
} from '../../control-api/src/hub-workflows-contract.js';
import {
  OBSERVER_REPO_WRITE_TOOLS,
  OBSERVER_TESTBED_VERIFY_TOOLS,
  OBSERVER_WORKFLOW_TOOLS,
  selectAllowed,
} from '../src/allowed-tools.js';
import { protectedResourceMetadata } from '../src/server.js';

test('protectedResourceMetadata advertises axle_observer_consent_url and axle_deployment_tier only when configured', () => {
  const plain = protectedResourceMetadata({
    resource: 'https://hub.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    scopesSupported: 'openid axle-mcp',
  });
  assert.equal(plain.axle_observer_consent_url, undefined);
  assert.equal(plain.axle_deployment_tier, undefined);

  const withConsent = protectedResourceMetadata({
    resource: 'https://hub.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    scopesSupported: 'openid axle-mcp',
    observerConsentUrl: 'https://pulse.example.com/admin/observer-consent',
    deploymentTier: 'testbed',
  });
  assert.equal(
    withConsent.axle_observer_consent_url,
    'https://pulse.example.com/admin/observer-consent',
  );
  assert.equal(withConsent.axle_deployment_tier, 'testbed');
});

test('selectAllowed gates OBSERVER_TESTBED_VERIFY_TOOLS strictly on testbed tier + flag + testbed:verify scope and never unlocks secrets/IAM/merge', () => {
  const catalog = [
    'tenants_list',
    'tenants_diagnostic_run',
    'tenants_diagnostic_get',
    'tenants_pulse_render',
    'tenants_site_render',
    'secrets_set',
    'requests_approve',
  ];
  const observerWithTestbedScope = {
    kind: 'observer',
    binding: 'hub',
    scopes: ['tenants:read', 'testbed:verify'],
  };

  // Production hub (default): NEVER exposes testbed verification tools even if token had scope.
  const prodAllowed = selectAllowed(catalog, observerWithTestbedScope, {
    HUB_DEPLOYMENT_TIER: 'production',
    MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
  });
  assert.deepEqual(prodAllowed, ['tenants_list']);

  // Testbed hub without MCP_AXLE_OBSERVER_TESTBED_VERIFY=true: still refused.
  const flagOff = selectAllowed(catalog, observerWithTestbedScope, {
    HUB_DEPLOYMENT_TIER: 'testbed',
    MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'false',
  });
  assert.deepEqual(flagOff, ['tenants_list']);

  // Testbed hub with both flags true: unlocks ONLY OBSERVER_TESTBED_VERIFY_TOOLS, never secrets/approvals.
  const testbedAllowed = selectAllowed(catalog, observerWithTestbedScope, {
    HUB_DEPLOYMENT_TIER: 'testbed',
    MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
  });
  assert.deepEqual(testbedAllowed, [
    'tenants_list',
    'tenants_diagnostic_run',
    'tenants_diagnostic_get',
    'tenants_pulse_render',
    'tenants_site_render',
  ]);
  for (const t of OBSERVER_TESTBED_VERIFY_TOOLS) {
    assert.ok(testbedAllowed.includes(t));
  }
  assert.equal(testbedAllowed.includes('secrets_set'), false);
  assert.equal(testbedAllowed.includes('requests_approve'), false);
});

test('selectAllowed and contracts double-gate repos:workflow-dispatch and repos:write on testbed tier + explicit flags + token scope', () => {
  const catalog = [
    'repos_list',
    'repos_workflow_dispatch',
    'repos_workflow_runs',
    'repos_comment',
    'repos_pull_merge',
    'secrets_set',
  ];
  const scopedObserver = {
    kind: 'observer',
    binding: 'hub',
    tokenId: 'tok-1234',
    label: 'testbed-deployer',
    scopes: ['repos:read', 'repos:workflow-dispatch', 'repos:write'],
  };

  // Production hub NEVER exposes workflow dispatch or repo writes even with flags set.
  const prodEnv = {
    HUB_DEPLOYMENT_TIER: 'production',
    MCP_AXLE_WORKFLOWS_ENABLED: 'true',
    MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
    MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
  };
  assert.deepEqual(selectAllowed(catalog, scopedObserver, prodEnv), ['repos_list']);
  assert.equal(hubWorkflowsMayCall(scopedObserver, prodEnv), false);
  assert.deepEqual(hubWorkflowsCatalog(prodEnv, scopedObserver), []);

  // Testbed hub with flags off stays read-only.
  const testbedFlagsOff = {
    HUB_DEPLOYMENT_TIER: 'testbed',
    MCP_AXLE_WORKFLOWS_ENABLED: 'true',
    MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'false',
    MCP_AXLE_OBSERVER_REPO_WRITES: 'false',
  };
  assert.deepEqual(selectAllowed(catalog, scopedObserver, testbedFlagsOff), ['repos_list']);
  assert.equal(hubWorkflowsMayCall(scopedObserver, testbedFlagsOff), false);

  // Testbed hub with explicit flags on unlocks ONLY the scopes the token holds.
  const testbedOn = {
    HUB_DEPLOYMENT_TIER: 'testbed',
    MCP_AXLE_WORKFLOWS_ENABLED: 'true',
    MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
    MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
  };
  const allowed = selectAllowed(catalog, scopedObserver, testbedOn);
  assert.deepEqual(allowed, [
    'repos_list',
    'repos_workflow_dispatch',
    'repos_workflow_runs',
    'repos_comment',
    'repos_pull_merge',
  ]);
  for (const t of OBSERVER_WORKFLOW_TOOLS) assert.ok(allowed.includes(t));
  assert.ok(OBSERVER_REPO_WRITE_TOOLS.has('repos_pull_merge'));
  assert.equal(allowed.includes('secrets_set'), false);
  assert.equal(hubWorkflowsMayCall(scopedObserver, testbedOn), true);
  assert.equal(hubWorkflowsCatalog(testbedOn, scopedObserver).length, 2);

  // Observer token without write scopes sees only repos_list even when testbed flags are true.
  const readOnlyObserver = { ...scopedObserver, scopes: ['repos:read'] };
  assert.deepEqual(selectAllowed(catalog, readOnlyObserver, testbedOn), ['repos_list']);
  assert.equal(hubWorkflowsMayCall(readOnlyObserver, testbedOn), false);

  // Observer repo write schema omits caller-supplied audit (Control API derives from verified token).
  const repoTools = hubReposCatalog(scopedObserver);
  const mergeTool = repoTools.find((t) => t.name === 'repos_pull_merge');
  assert.ok(mergeTool);
  assert.equal('audit' in mergeTool.inputSchema.properties, false);
  assert.deepEqual(
    assertReposArguments(
      'repos_pull_merge',
      { repo: 'example-fleet', number: '42' },
      scopedObserver,
    ),
    { repo: 'example-fleet', number: '42' },
  );
});
