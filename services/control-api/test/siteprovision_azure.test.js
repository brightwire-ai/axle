// Content-repo publish workflow on an azure hub (plan unit A3): the generated site steps sign in with azure/login
// (GitHub OIDC, content-publisher identity, repository variables) and write with az storage blob sync / upload into
// the tenant docs container named by DOCS_BUCKET=az://<account>/<container>; the gcp output is unchanged (fixtures).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ConfigError, loadConfig } from '../src/config.js';
import {
  AZURE_OPTIONAL_PUBLISH_VARIABLES,
  AZURE_PUBLISH_RUNNER_EXPR,
  AZURE_PUBLISH_VARIABLES,
  contentRepoStandardFiles,
  patchContentWorkflow,
  SiteProvisioner,
  upgradePublishedWorkflow,
} from '../src/siteprovision.js';

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => readFileSync(join(here, 'fixtures', 'site-optin', name), 'utf8');
const TEMPLATE = 'az://exampleacct/{slug}-docs';

function azureWorkflow() {
  const files = contentRepoStandardFiles({
    slug: 'acme',
    publishText: fx('publish.azure.before.yml'),
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
  });
  return files['.github/workflows/publish.yml'];
}

test('azure: the generated workflow equals the fixture; DOCS_BUCKET is filled from the site bucket template', () => {
  const text = azureWorkflow();
  assert.equal(text, fx('publish.azure.after.yml'));
  assert.match(text, /^ {2}DOCS_BUCKET: az:\/\/exampleacct\/acme-docs$/m);
  assert.ok(!/example-project-acme-docs/.test(text), 'the bare gcp bucket name is gone');
});

test('azure: site steps use az storage blob sync/upload, the publish job signs in with azure/login after checkout', () => {
  const text = azureWorkflow();
  const doc = YAML.parse(text);
  const steps = doc.jobs.publish.steps;
  const login = steps.findIndex((st) => String(st.uses || '').startsWith('azure/login@'));
  const checkout = steps.findIndex((st) => String(st.uses || '').startsWith('actions/checkout@'));
  assert.ok(login > checkout && checkout >= 0, 'azure/login follows the checkout');
  assert.match(steps[login].uses, /^azure\/login@[0-9a-f]{40}$/, 'pinned by commit sha');
  assert.match(
    text,
    /azure\/login@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
    'version in the trailing comment',
  );
  assert.deepEqual(steps[login].with, {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
    'client-id': '${{ vars.AZURE_CONTENT_PUBLISHER_CLIENT_ID }}',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
    'tenant-id': '${{ vars.AZURE_TENANT_ID }}',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
    'subscription-id': '${{ vars.AZURE_SUBSCRIPTION_ID }}',
  });
  for (const name of Object.keys(AZURE_PUBLISH_VARIABLES))
    assert.ok(text.includes(`vars.${name}`), name);
  const dev = steps.find((st) => st.name === 'publish site (dev source)');
  const rel = steps.find((st) => st.name === 'publish site release (site-v* tag)');
  for (const st of [dev, rel]) {
    assert.ok(!/gcloud/.test(st.run), `${st.name}: no gcloud`);
    assert.match(st.run, /az storage blob sync --auth-mode login/);
  }
  assert.match(dev.run, /--destination website\/src\/main --delete-destination true/);
  assert.match(rel.run, /--destination "website\/src\/release\/\$tag" --delete-destination false/);
  for (const name of ['website/src/main/.source.json', 'website/src/main/.published'])
    assert.ok(dev.run.includes(`--name "${name}"`), name);
  for (const name of [
    'website/src/release/$tag/.source.json',
    'website/release.json',
    'website/release.published',
  ])
    assert.ok(rel.run.includes(`--name "${name}"`), name);
  assert.ok(
    dev.run.indexOf('.published') > dev.run.indexOf('.source.json'),
    'the marker is written last',
  );
  assert.equal(doc.jobs.secrets['runs-on'], 'ubuntu-latest', 'secrets stays on ubuntu-latest');
  assert.equal(doc.jobs.validate['runs-on'], 'ubuntu-latest', 'validate stays on ubuntu-latest');
  assert.equal(doc.jobs.publish['runs-on'], AZURE_PUBLISH_RUNNER_EXPR);
  assert.equal(doc.jobs['publish-preview']['runs-on'], AZURE_PUBLISH_RUNNER_EXPR);
  assert.equal(
    doc.jobs.publish.if,
    "github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/site-v'))",
  );
  assert.equal(
    doc.jobs['publish-preview'].if,
    "github.event_name == 'push' && github.ref == 'refs/heads/site-preview/acme'",
  );
  assert.equal(doc.jobs['publish-preview'].needs, undefined);
  const previewDev = doc.jobs['publish-preview'].steps.find(
    (st) => st.name === 'publish site (dev source)',
  );
  assert.match(previewDev.run, /az storage blob sync --auth-mode login/);
  assert.match(dev.run, /no site\/ changes on main; skipping dev source sync/);
  assert.doesNotMatch(previewDev.run, /skipping dev source sync/);
  assert.ok(
    doc.jobs['publish-preview'].steps.some((st) =>
      String(st.uses || '').startsWith('azure/login@'),
    ),
  );
  // idempotent: a second pass (and the upgrade path) changes nothing
  assert.equal(
    patchContentWorkflow(text, 'acme', { cloudProvider: 'azure', siteBucketTemplate: TEMPLATE }),
    text,
  );
  const up = upgradePublishedWorkflow(text, 'acme', {
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
  });
  assert.equal(up.changed, false, up.reason);
});

test('azure: an az:// DOCS_BUCKET is kept as it is; a bare name without a template is refused (422)', () => {
  const before = fx('publish.azure.before.yml').replace(
    'DOCS_BUCKET: example-project-acme-docs',
    'DOCS_BUCKET: az://otheracct/acme-docs',
  );
  const kept = patchContentWorkflow(before, 'acme', {
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
  });
  assert.match(kept, /^ {2}DOCS_BUCKET: az:\/\/otheracct\/acme-docs$/m);
  assert.throws(
    () => patchContentWorkflow(fx('publish.azure.before.yml'), 'acme', { cloudProvider: 'azure' }),
    (err) => err.status === 422 && /DOCS_BUCKET must be an az:\/\/ object URL/.test(err.message),
  );
  // a gs:// template does not fill an azure workflow either
  assert.throws(
    () =>
      patchContentWorkflow(fx('publish.azure.before.yml'), 'acme', {
        cloudProvider: 'azure',
        siteBucketTemplate: 'gs://example-project-{slug}-docs',
      }),
    (err) => err.status === 422,
  );
});

test('azure: the generated run blocks parse and address the container from DOCS_BUCKET (az stubbed)', () => {
  const text = azureWorkflow();
  const steps = YAML.parse(text).jobs.publish.steps;
  const dir = mkdtempSync(join(tmpdir(), 'az-publish-'));
  try {
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'az'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$AZ_LOG"\n');
    chmodSync(join(dir, 'bin', 'az'), 0o755);
    mkdirSync(join(dir, 'repo', 'site'), { recursive: true });
    writeFileSync(join(dir, 'repo', 'site', 'index.mdx'), '# hi\n');
    for (const [name, ref] of [
      ['publish site (dev source)', 'main'],
      ['publish site release (site-v* tag)', 'site-v1.2.0'],
    ]) {
      const run = steps.find((st) => st.name === name).run;
      assert.equal(spawnSync('bash', ['-n', '-c', run]).status, 0, `${name} parses`);
      const log = join(dir, `${ref}.log`);
      const r = spawnSync('bash', ['-c', run], {
        cwd: join(dir, 'repo'),
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          AZ_LOG: log,
          RUNNER_TEMP: dir,
          DOCS_BUCKET: 'az://exampleacct/acme-docs',
          GITHUB_SHA: 'abc123',
          GITHUB_REF_NAME: ref,
        },
      });
      assert.equal(r.status, 0, r.stderr);
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      assert.ok(
        calls.every(
          (c) =>
            c.includes('--account-name exampleacct') &&
            /--container(-name)? acme-docs/.test(c) &&
            c.includes('--auth-mode login'),
        ),
        calls.join('\n'),
      );
      assert.match(calls[0], /^storage blob sync /);
      assert.match(calls.at(-1), /--name website\/(src\/main\/\.published|release\.published) /);
    }
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')).tag,
      'site-v1.2.0',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('azure: the opt-in CI step writes the three repository variables it knows and reports the rest', async () => {
  const calls = [];
  const github = {
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    getFile: async (repo, path) =>
      path.endsWith('publish.yml') ? { text: fx('publish.azure.before.yml') } : null,
    openPullRequest: async ({ files }) => {
      calls.push(['pr', Object.keys(files)]);
      return { number: 7, url: 'https://example.invalid/pr/7', branch: 'b', sha: 'deadbeef' };
    },
    setRepositoryVariable: async (repo, name, value) => {
      calls.push(['var', repo, name, value]);
    },
  };
  const sp = new SiteProvisioner({
    github,
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
    contentPublisher: { tenantId: 't-1', clientId: 'c-1', subscriptionId: '' },
    identityVerifier: null,
  });
  const application = { contentRepo: 'example-org/acme-content' };
  await sp.ci({ id: 'req-00000001', slug: 'acme', payload: {} }, application);
  assert.equal(application.ci.pr.number, 7);
  assert.deepEqual(application.ci.variables, {
    set: ['AZURE_CONTENT_PUBLISHER_CLIENT_ID', 'AZURE_TENANT_ID'],
    missing: ['AZURE_SUBSCRIPTION_ID'],
  });
  assert.deepEqual(
    calls.filter((c) => c[0] === 'var').map((c) => c.slice(2)),
    [
      ['AZURE_CONTENT_PUBLISHER_CLIENT_ID', 'c-1'],
      ['AZURE_TENANT_ID', 't-1'],
    ],
  );
  assert.ok(
    calls.findIndex((c) => c[0] === 'var') < calls.findIndex((c) => c[0] === 'pr'),
    'variables land before the PR',
  );
  // a GitHub refusal is recorded, not fatal
  github.setRepositoryVariable = async () => {
    const e = new Error('github PATCH -> 403: Resource not accessible by integration');
    e.status = 403;
    throw e;
  };
  const again = { contentRepo: 'example-org/acme-content' };
  await sp.ci({ id: 'req-00000002', slug: 'acme', payload: {} }, again);
  assert.equal(again.ci.pr.number, 7);
  assert.match(again.ci.variables.error, /^AZURE_CONTENT_PUBLISHER_CLIENT_ID: .*403/);
});

test('gcp stays the default and never gains azure/login', () => {
  const text = contentRepoStandardFiles({ slug: 'acme', publishText: fx('publish.before.yml') })[
    '.github/workflows/publish.yml'
  ];
  assert.ok(
    !text.includes('azure/login') && !text.includes('az storage') && !text.includes('az://'),
  );
  assert.equal(text, fx('publish.after.yml'));
  // a site bucket template on gcp changes nothing either
  assert.equal(
    contentRepoStandardFiles({
      slug: 'acme',
      publishText: fx('publish.before.yml'),
      siteBucketTemplate: 'gs://example-project-{slug}-docs',
    })['.github/workflows/publish.yml'],
    fx('publish.after.yml'),
  );
});

test('github: setRepositoryVariable patches an existing variable and creates a missing one', async () => {
  const { GitHubClient } = await import('../src/github.js');
  const seen = [];
  const gh = new GitHubClient({ appId: '1', installationId: '2', privateKeyPem: 'x' });
  gh.installationToken = async () => 'tok';
  gh.fetch = async (url, init) => {
    seen.push([init.method, url.replace(/^https:\/\/api\.github\.com/, ''), init.body]);
    if (init.method === 'PATCH' && url.endsWith('/NEW_VAR'))
      return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(null, { status: init.method === 'POST' ? 201 : 204 });
  };
  await gh.setRepositoryVariable('example-org/acme-content', 'AZURE_TENANT_ID', 't-1');
  await gh.setRepositoryVariable('example-org/acme-content', 'NEW_VAR', 'v');
  assert.deepEqual(seen, [
    [
      'PATCH',
      '/repos/example-org/acme-content/actions/variables/AZURE_TENANT_ID',
      '{"name":"AZURE_TENANT_ID","value":"t-1"}',
    ],
    [
      'PATCH',
      '/repos/example-org/acme-content/actions/variables/NEW_VAR',
      '{"name":"NEW_VAR","value":"v"}',
    ],
    ['POST', '/repos/example-org/acme-content/actions/variables', '{"name":"NEW_VAR","value":"v"}'],
  ]);
  await assert.rejects(
    gh.setRepositoryVariable('example-org/acme-content', 'bad-name', 'v'),
    /invalid/,
  );
});

test('azure: upgradePublishedWorkflow routes publish and publish-preview through vars.AZURE_PUBLISH_RUNNER', () => {
  const legacy = fx('publish.azure.after.yml').replaceAll(
    AZURE_PUBLISH_RUNNER_EXPR,
    'ubuntu-latest',
  );
  const up = upgradePublishedWorkflow(legacy, 'acme', {
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
  });
  assert.equal(up.changed, true);
  assert.match(up.reason, /AZURE_PUBLISH_RUNNER/);
  const doc = YAML.parse(up.text);
  assert.equal(doc.jobs.secrets['runs-on'], 'ubuntu-latest');
  assert.equal(doc.jobs.validate['runs-on'], 'ubuntu-latest');
  assert.equal(doc.jobs.publish['runs-on'], AZURE_PUBLISH_RUNNER_EXPR);
  assert.equal(doc.jobs['publish-preview']['runs-on'], AZURE_PUBLISH_RUNNER_EXPR);
  // idempotent on a second pass
  const again = upgradePublishedWorkflow(up.text, 'acme', {
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
  });
  assert.equal(again.changed, false, again.reason);
  // custom runs-on values on publish jobs are preserved
  const custom = up.text.replace(
    `    runs-on: ${AZURE_PUBLISH_RUNNER_EXPR}`,
    '    runs-on: my-custom-runner',
  );
  const kept = upgradePublishedWorkflow(custom, 'acme', {
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
  });
  assert.equal(kept.changed, false);
  assert.equal(YAML.parse(kept.text).jobs.publish['runs-on'], 'my-custom-runner');
});

test('azure: SiteProvisioner.ci sets optional AZURE_PUBLISH_RUNNER only when configured', async () => {
  const calls = [];
  const github = {
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    getFile: async (repo, path) =>
      path.endsWith('publish.yml') ? { text: fx('publish.azure.before.yml') } : null,
    openPullRequest: async () => ({
      number: 8,
      url: 'https://example.invalid/pr/8',
      branch: 'b',
      sha: 'deadbeef',
    }),
    setRepositoryVariable: async (_repo, name, value) => {
      calls.push([name, value]);
    },
  };
  assert.deepEqual(Object.keys(AZURE_OPTIONAL_PUBLISH_VARIABLES), ['AZURE_PUBLISH_RUNNER']);
  const sp = new SiteProvisioner({
    github,
    cloudProvider: 'azure',
    siteBucketTemplate: TEMPLATE,
    contentPublisher: {
      tenantId: 't-1',
      clientId: 'c-1',
      subscriptionId: 's-1',
      publishRunner: 'axle-publish-runner',
    },
    identityVerifier: null,
  });
  const appWithRunner = { contentRepo: 'example-org/acme-content' };
  await sp.ci({ id: 'req-00000003', slug: 'acme', payload: {} }, appWithRunner);
  assert.deepEqual(appWithRunner.ci.variables, {
    set: [
      'AZURE_CONTENT_PUBLISHER_CLIENT_ID',
      'AZURE_TENANT_ID',
      'AZURE_SUBSCRIPTION_ID',
      'AZURE_PUBLISH_RUNNER',
    ],
    missing: [],
  });
  assert.deepEqual(calls.at(-1), ['AZURE_PUBLISH_RUNNER', 'axle-publish-runner']);
});

test('azure: loadConfig validates AZURE_PUBLISH_RUNNER label', () => {
  const base = {
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    DB_SSL_CA: '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n',
    AXLE_CLOUD_PROVIDER: 'azure',
    AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000000',
    AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
    AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/azure/token',
    AXLE_KEYVAULT_PREFIX: 'ax1',
  };
  assert.equal(loadConfig(base).cloud.azure.publishRunner, '');
  assert.equal(
    loadConfig({ ...base, AZURE_PUBLISH_RUNNER: 'axle-publish-runner' }).cloud.azure.publishRunner,
    'axle-publish-runner',
  );
  assert.throws(() => loadConfig({ ...base, AZURE_PUBLISH_RUNNER: 'bad runner' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, AZURE_PUBLISH_RUNNER: '$(whoami)' }), ConfigError);
});
