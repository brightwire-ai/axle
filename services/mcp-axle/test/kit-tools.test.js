import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedToolNames, callTool, toolCatalog } from '../src/edge.js';

const HUB_ADMIN = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'admin@example.com' };
const RESTRICTED_ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  subject: 'axle-admin-assistant',
};
const HUB_AGENT = { kind: 'hub-agent', role: 'hub-agent', binding: 'hub', subject: 'hub-agent' };
const SPOKE_AGENT = { kind: 'tenant', role: 'spoke-agent', binding: 'spoke', tenant: 'demo' };

test('AX7 kit tools (skills_list, skill_get, action_get) are withheld by default and advertised when MCP_AXLE_KIT_ENABLED=true', () => {
  const offEnv = {};
  const onEnv = { MCP_AXLE_KIT_ENABLED: 'true' };

  for (const name of ['skills_list', 'skill_get', 'action_get']) {
    assert.equal(
      toolCatalog(offEnv, HUB_ADMIN).some((t) => t.name === name),
      false,
      `${name} must stay off by default`,
    );
    assert.equal(
      toolCatalog(offEnv, RESTRICTED_ASSISTANT).some((t) => t.name === name),
      false,
      `${name} must stay off by default for assistant`,
    );

    assert.equal(
      toolCatalog(onEnv, HUB_ADMIN).some((t) => t.name === name),
      true,
      `${name} should be offered to hub-admin when enabled`,
    );
    assert.equal(
      allowedToolNames(onEnv, RESTRICTED_ASSISTANT).includes(name),
      true,
      `${name} should be allowed for restricted assistant when enabled`,
    );
    assert.equal(
      toolCatalog(onEnv, HUB_AGENT).some((t) => t.name === name),
      false,
      `${name} must not be offered to hub-agent`,
    );
    assert.equal(
      toolCatalog(onEnv, SPOKE_AGENT).some((t) => t.name === name),
      false,
      `${name} must not be offered to spoke-agent`,
    );
  }
});

test('AX7 kit tools proxy Control API /api/hub/kit/* endpoints and validate parameters', async () => {
  const seen = [];
  const deps = {
    controlApiBase: 'http://control-api.test',
    env: { MCP_AXLE_KIT_ENABLED: 'true' },
    fetchImpl: async (url, opts) => {
      seen.push({ url, method: opts.method || 'GET' });
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const auth = { principal: RESTRICTED_ASSISTANT, controlToken: 'tok-restricted' };

  const listRes = await callTool('skills_list', {}, auth, deps);
  assert.equal(listRes.ok, true);
  assert.equal(seen[0].url, 'http://control-api.test/api/hub/kit/skills');

  const skillRes = await callTool('skill_get', { name: 'pr-cleanup' }, auth, deps);
  assert.equal(skillRes.ok, true);
  assert.equal(seen[1].url, 'http://control-api.test/api/hub/kit/skills/pr-cleanup');

  const actionRes = await callTool('action_get', { id: 'fleet-adopt-release' }, auth, deps);
  assert.equal(actionRes.ok, true);
  assert.equal(seen[2].url, 'http://control-api.test/api/hub/kit/actions/fleet-adopt-release');

  // Refused when flag is off (assistant refused at catalog gate; hub-admin refused as not enabled)
  await assert.rejects(
    () => callTool('skills_list', {}, auth, { ...deps, env: {} }),
    /cannot call|not enabled/i,
  );
  await assert.rejects(
    () =>
      callTool(
        'skills_list',
        {},
        { principal: HUB_ADMIN, controlToken: 'tok-admin' },
        { ...deps, env: {} },
      ),
    /not enabled/i,
  );
  // Invalid/traversal names refused
  await assert.rejects(
    () => callTool('skill_get', { name: '../etc/passwd' }, auth, deps),
    /invalid/i,
  );
  await assert.rejects(() => callTool('action_get', {}, auth, deps), /id is required/i);
  // Hub agent refused
  await assert.rejects(
    () => callTool('skills_list', {}, { principal: HUB_AGENT, controlToken: 'tok' }, deps),
    /forbidden|hub-admin/i,
  );
});
