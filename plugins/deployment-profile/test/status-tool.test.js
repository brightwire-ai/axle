'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const mod = require(path.join(__dirname, '..', 'dist', 'index.js'));
const manifestPath = path.join(__dirname, '..', 'openclaw.plugin.json');

function registerWith(pluginConfig) {
  const tools = {};
  const runtime = {};
  mod.register({
    pluginConfig,
    runtime,
    registerTool(tool) {
      tools[tool.name] = tool;
    },
  });
  return { tools, runtime };
}

function withEnv(key, value, fn) {
  const had = Object.hasOwn(process.env, key);
  const prev = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  const restore = () => {
    if (had) {
      process.env[key] = prev;
    } else {
      delete process.env[key];
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test('deployment_profile_status returns OpenClaw tool result with content array and details', async () => {
  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', undefined, async () => {
    const { tools } = registerWith({
      profile: 'managed-cloud',
      signedAdoptionRelease: 'v1.4.0',
    });
    const tool = tools.deployment_profile_status;
    assert.ok(tool, 'deployment_profile_status tool registered');

    const result = await tool.execute('call-1', {});
    assert.ok(result && typeof result === 'object', 'result must be an object');
    assert.ok(Array.isArray(result.content), 'result.content must be an array');
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.equal(typeof result.content[0].text, 'string');

    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.profile, 'managed-cloud');
    assert.equal(parsed.enterpriseFeaturesEnabled, false);
    assert.deepEqual(parsed.crossSpokeDefault, {
      allowed: false,
      reason: 'cross-spoke access denied: managed-cloud profile (default-deny)',
    });
    assert.equal(parsed.signedAdoptionRelease, 'v1.4.0');
    assert.deepEqual(result.details, parsed);
  });
});

test('deployment_profile_status falls back to AXLE_SIGNED_ADOPTION_RELEASE env var', async () => {
  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', '0.0.0-dev.20261219120000', async () => {
    const { tools } = registerWith({ profile: 'enterprise-single-tenant' });
    const result = await tools.deployment_profile_status.execute('call-2', {});
    assert.ok(Array.isArray(result.content));
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.profile, 'enterprise-single-tenant');
    assert.equal(parsed.enterpriseFeaturesEnabled, true);
    assert.equal(parsed.signedAdoptionRelease, '0.0.0-dev.20261219120000');
    assert.deepEqual(result.details, parsed);
  });
});

test('AXLE_SIGNED_ADOPTION_RELEASE takes precedence over pluginConfig.signedAdoptionRelease', async () => {
  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', ' v1.4.1 ', async () => {
    const { tools } = registerWith({
      profile: 'managed-cloud',
      signedAdoptionRelease: 'v1.3.0',
    });
    const result = await tools.deployment_profile_status.execute('call-3', {});
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.signedAdoptionRelease, 'v1.4.1');
  });
});

test('signedAdoptionRelease is explicitly null when unset in config and env', async () => {
  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', undefined, async () => {
    const { tools } = registerWith({ profile: 'managed-cloud' });
    const result = await tools.deployment_profile_status.execute('call-4', {});
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(Object.hasOwn(parsed, 'signedAdoptionRelease'), true);
    assert.equal(parsed.signedAdoptionRelease, null);
    assert.equal(result.details.signedAdoptionRelease, null);
  });
});

test('malformed, empty, control-char, and oversized signedAdoptionRelease fail closed to null', async () => {
  const badValues = [
    '',
    '   ',
    123,
    {},
    'v1.0.0\ninjected',
    'v1.0.0 with spaces',
    '-leading-dash',
    '../traversal',
    'v'.repeat(129),
  ];

  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', undefined, async () => {
    for (const bad of badValues) {
      const { tools } = registerWith({ profile: 'managed-cloud', signedAdoptionRelease: bad });
      const result = await tools.deployment_profile_status.execute('call-bad', {});
      const parsed = JSON.parse(result.content[0].text);
      assert.equal(
        parsed.signedAdoptionRelease,
        null,
        `expected null for malformed config value: ${JSON.stringify(bad)}`,
      );
    }
  });

  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', 'bad value\n', async () => {
    const { tools } = registerWith({ profile: 'managed-cloud' });
    const result = await tools.deployment_profile_status.execute('call-bad-env', {});
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.signedAdoptionRelease, null);
  });
});

test('digest-qualified release tags are accepted', async () => {
  const tag = `v1.4.0@sha256:${'a'.repeat(64)}`;
  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', undefined, async () => {
    const { tools } = registerWith({ profile: 'managed-cloud', signedAdoptionRelease: tag });
    const result = await tools.deployment_profile_status.execute('call-digest', {});
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.signedAdoptionRelease, tag);
  });
});

test('re-registering without signedAdoptionRelease clears stale configured release', async () => {
  await withEnv('AXLE_SIGNED_ADOPTION_RELEASE', undefined, async () => {
    registerWith({ profile: 'managed-cloud', signedAdoptionRelease: 'v1.0.0' });
    const { tools, runtime } = registerWith({ profile: 'managed-cloud' });
    const result = await tools.deployment_profile_status.execute('call-reload', {});
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.signedAdoptionRelease, null);
    assert.equal(runtime.deploymentProfile.getSignedAdoptionRelease(), null);
  });
});

test('openclaw.plugin.json declares signedAdoptionRelease under strict configSchema', () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.configSchema.additionalProperties, false);
  const prop = manifest.configSchema.properties.signedAdoptionRelease;
  assert.ok(prop, 'signedAdoptionRelease property must be declared in openclaw.plugin.json');
  assert.equal(prop.type, 'string');
  assert.equal(typeof prop.pattern, 'string');
  const re = new RegExp(prop.pattern);
  assert.equal(re.test('v1.4.0'), true);
  assert.equal(re.test('0.0.0-dev.20261219120000'), true);
  assert.equal(re.test(''), false);
  assert.equal(re.test('bad value'), false);
});
