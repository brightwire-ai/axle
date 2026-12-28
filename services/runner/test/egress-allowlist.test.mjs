import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectAllowed, egressDecision, hostListed } from '../src/egress-allowlist.mjs';

const ALLOW = ['.github.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];

test('policy denies a connection to an unlisted host', async () => {
  let opened = 0;
  const denied = await connectAllowed('evil.example', {
    enabled: true,
    allow: ALLOW,
    connect: async () => {
      opened += 1;
      return 'socket';
    },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.denied, true);
  assert.equal(denied.host, 'evil.example');
  assert.equal(opened, 0, 'an unlisted host must not open a connection');
  assert.equal(egressDecision('evil.example', { enabled: true, allow: ALLOW }).reason, 'unlisted');
  assert.equal(hostListed('notgithub.com', ALLOW), false);
});

test('a listed source host and package mirror are allowed to connect', async () => {
  const hosts = [];
  for (const host of [
    'github.com',
    'api.github.com',
    'codeload.github.com',
    'registry.npmjs.org',
  ]) {
    const result = await connectAllowed(host, {
      enabled: true,
      allow: ALLOW,
      connect: async (name) => {
        hosts.push(name);
        return 'up';
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.denied, false);
    assert.equal(result.result, 'up');
  }
  assert.deepEqual(hosts, [
    'github.com',
    'api.github.com',
    'codeload.github.com',
    'registry.npmjs.org',
  ]);
});

test('egress allowlist off connects to an unlisted host', async () => {
  let opened = 0;
  const result = await connectAllowed('evil.example', {
    enabled: false,
    allow: ALLOW,
    connect: async () => {
      opened += 1;
      return 'direct';
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.denied, false);
  assert.equal(result.result, 'direct');
  assert.equal(opened, 1);
  assert.equal(egressDecision('evil.example', { enabled: false, allow: ALLOW }).reason, 'flag-off');
});
