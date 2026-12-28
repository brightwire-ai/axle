// Fleet-side plan of `module-optin site` (WR17, siteprovision.js): the one fleet PR's diff for a new spoke (golden
// files), the content workflow patch (golden: the canary's workflow), the seed from docs/templates/site, and refusals.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  addSiteCustomDomains,
  customDomainDnsGaps,
  patchContentWorkflow,
  planSiteFleetChange,
  readHubFacts,
  readModuleFacts,
  SITE_TEMPLATE,
  seedOps,
  siteUrls,
  validateSiteOptinPayload,
} from '../src/siteprovision.js';

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => readFileSync(join(here, 'fixtures', 'site-optin', name), 'utf8');
const REQ = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const PUBLISHER = {
  identity: 'pat@acme.example',
  sub: '5a8e2c1d-0000-4000-8000-000000000001',
  via: 'tenant-realm ID token (Pulse sign-in)',
};
const plan = (over = {}) =>
  planSiteFleetChange({
    slug: 'acme',
    requestId: REQ,
    hubText: fx('hub-values.yaml'),
    modulesText: fx('modules.yaml'),
    publisher: PUBLISHER,
    org: 'example-org',
    ...over,
  });

test('module-optin site: the fleet PR for a new spoke matches the golden files (modules.yaml entry + three hub values entries)', () => {
  const p = plan();
  assert.deepEqual(Object.keys(p.files).sort(), ['hub/values.yaml', 'spokes/acme/modules.yaml']);
  assert.equal(p.files['spokes/acme/modules.yaml'], fx('modules.expected.yaml'));
  const hubOut = p.files['hub/values.yaml'];
  assert.match(hubOut, /paths: \["\*\*", "\.github\/workflows\/\*\*"\]/);
  assert.match(hubOut, /ops: \[write, replace, append-line\]/);
  assert.match(hubOut, /principals: \[human, hub-agent, hub\]/);
  assert.match(hubOut, /draft: true/);
  assert.match(hubOut, /requireSources: true/);
  assert.doesNotMatch(hubOut, /readyPaths/);
  assert.match(hubOut, /tenantPaths:\n {4}- "wiki\/\*\*"\n {4}- "site\/\*\*"/);
  const tenantBlock = hubOut.slice(
    hubOut.indexOf('tenantContentRepos:'),
    hubOut.indexOf('tenantPaths:'),
  );
  assert.equal(tenantBlock.includes('.github'), false);
  assert.equal(hubOut, fx('hub-values.expected.yaml'));
  assert.deepEqual(p.changes, [
    'modules.yaml site entry',
    'realm client site',
    'runners.tenantContentRepos.acme',
    'controlApi.sitePublish.acme',
    'runners.allowedRepos example-org/acme-content',
    'runners.repoPolicies.example-org/acme-content',
  ]);
  assert.equal(p.contentRepo, 'example-org/acme-content');
  assert.equal(p.docsBucket, 'example-project-acme-docs');
  assert.equal(p.displayName, 'Acme Energy');
  assert.deepEqual(p.urls, {
    dev: 'https://site-dev.acme.axle.example.test/',
    prod: 'https://www.acme.axle.example.test/',
    pulse: 'https://acme-pulse.axle.example.test/website',
  });
  // The edit only adds lines: every original line survives in order (comments included).
  for (const [before, after] of [
    [fx('hub-values.yaml'), p.files['hub/values.yaml']],
    [fx('modules.yaml'), p.files['spokes/acme/modules.yaml']],
  ]) {
    const out = after.split('\n');
    let j = 0;
    for (const line of before.replace(/\n$/, '').split('\n')) {
      while (j < out.length && out[j] !== line) j++;
      assert.ok(j < out.length, `line kept: ${line}`);
      j++;
    }
  }
  // The pulse block matches plan 2.3 (the WR05 SITE_PUBLISH schema).
  assert.match(
    p.files['hub/values.yaml'],
    /\n {4}acme:\n {6}publishers:\n {8}- identity: pat@acme\.example\n {10}keycloakSub: 5a8e2c1d-[^\n]+\n {6}dailyLimit: 10\n {6}pulse:\n {8}issuer: https:\/\/auth\.axle\.example\.test\/realms\/client-acme\n {8}clientId: pulse\n {8}maxAuthAgeMinutes: 10\n/,
  );
  // The next tenant's comment stays attached to it, after the new client.
  assert.match(
    p.files['hub/values.yaml'],
    /- https:\/\/site-dev\.acme\.axle\.example\.test\n {6}# Next tenant/,
  );
});

test('module-optin site: existing hub entries are kept, not duplicated; list-form content repo without site/** is refused', () => {
  const withClient = fx('hub-values.yaml')
    .replace(
      '          - clientId: planka\n            redirectUris:\n              - https://acme-boards',
      '          - clientId: site\n            redirectUris:\n              - https://site-dev.acme.axle.example.test/oauth2/callback\n          - clientId: planka\n            redirectUris:\n              - https://acme-boards',
    )
    .replace(
      '    other: example-org/other-content',
      '    other: example-org/other-content\n    acme: example-org/acme-site-repo',
    )
    .replace(
      '      dailyLimit: 10\n  reviewer:',
      '      dailyLimit: 10\n    acme:\n      publishers:\n        - identity: boss@acme.example\n  reviewer:',
    );
  const p = plan({ hubText: withClient });
  assert.deepEqual(p.changes, [
    'modules.yaml site entry',
    'runners.allowedRepos example-org/acme-site-repo',
    'runners.repoPolicies.example-org/acme-site-repo',
  ]);
  assert.deepEqual(Object.keys(p.files).sort(), ['hub/values.yaml', 'spokes/acme/modules.yaml']);
  assert.equal(p.contentRepo, 'example-org/acme-site-repo');
  assert.equal(
    (p.files['hub/values.yaml'].match(/acme: example-org\/acme-site-repo/g) || []).length,
    1,
    'tenant content repo is not duplicated',
  );
  assert.match(p.files['hub/values.yaml'], /principals: \[human, hub-agent, hub\]/);
  assert.doesNotMatch(p.files['hub/values.yaml'], /readyPaths/);
  const again = plan({ hubText: p.files['hub/values.yaml'] });
  assert.deepEqual(
    again.changes,
    ['modules.yaml site entry'],
    'a second provision does not duplicate the hub policy',
  );
  assert.equal(again.files['hub/values.yaml'], undefined);
  const listed = planSiteFleetChange({
    slug: 'listed',
    requestId: REQ,
    hubText: fx('hub-values.yaml').replace('- slug: third', '- slug: listed'),
    modulesText: fx('modules.yaml'),
    publisher: PUBLISHER,
    org: 'example-org',
  });
  assert.equal(listed.contentRepo, 'example-org/listed-content');
  assert.throws(
    () =>
      planSiteFleetChange({
        slug: 'listed',
        requestId: REQ,
        hubText: fx('hub-values.yaml')
          .replace('paths: ["wiki/**", "site/**"]', 'paths: ["wiki/**"]')
          .replace('- slug: third', '- slug: listed'),
        modulesText: fx('modules.yaml'),
        publisher: PUBLISHER,
        org: 'example-org',
      }),
    (e) => e.status === 409 && /site\/\*\*/.test(e.message),
  );
});

test('module-optin site: 409 when the spoke already has the module; refusals name what is missing', () => {
  const present = `${fx('modules.yaml')}  - name: site\n    enabled: false\n`;
  assert.throws(
    () => plan({ modulesText: present }),
    (e) => e.status === 409 && /already has the site module/.test(e.message),
  );
  assert.throws(
    () =>
      plan({
        hubText: fx('hub-values.yaml').replace('      - slug: acme\n', '      - slug: acme-old\n'),
      }),
    (e) => e.status === 409 && /no realm entry/.test(e.message),
  );
  assert.throws(
    () => plan({ modulesText: 'modules:\n  planka:\n    enabled: true\n' }),
    (e) => e.status === 422 && /list form/.test(e.message),
  );
  assert.throws(
    () => plan({ modulesText: 'modules:\n  - name: planka\n    enabled: true\n' }),
    (e) => e.status === 422 && /edge address/.test(e.message),
  );
  assert.throws(
    () => plan({ publisher: null }),
    (e) => e.status === 422 && /verified tenant human/.test(e.message),
  );
});

test('module-optin site: the readers work on the real fleet shapes (block scalars, multi-line flow lists)', () => {
  const mods = `modules:\n  - name: mattermost\n    enabled: true\n    values:\n      ca: |\n        -----BEGIN CERTIFICATE-----\n        MIIDcTCCAlmgAwIBAgIBADANBgkqhkiG9w0BAQsFADBwMS0wKwYDVQQuEyQy\n        -----END CERTIFICATE-----\n      network:\n        keycloak:\n          cidrs:\n            - 198.51.100.4/32   # edge\n      tools:\n        image: reg/module-tools@sha256:abc\n  - name: docs\n    enabled: false\n`;
  assert.deepEqual(readModuleFacts(mods), {
    names: ['mattermost', 'docs'],
    edgeCidrs: ['198.51.100.4/32'],
    toolsImage: 'reg/module-tools@sha256:abc',
    docsModule: false,
  });
  const hub = `${fx('hub-values.yaml')}\nmcp:\n  allow: [main, maria-legal,\n    tomas-it]\n`;
  const f = readHubFacts(hub, 'acme');
  assert.equal(f.domain, 'axle.example.test');
  assert.equal(f.keycloakHost, 'auth.axle.example.test');
  assert.equal(f.projectId, 'example-project');
  assert.deepEqual(f.realm, { displayName: 'Acme Energy', hasSite: false });
  assert.equal(f.contentRepo, null);
  assert.equal(readHubFacts(hub, 'other').sitePublishConfigured, true);
  assert.deepEqual(readHubFacts(hub, 'listed').contentRepo, {
    repo: 'example-org/listed-content',
    paths: ['wiki/**', 'site/**'],
  });
  assert.equal(readModuleFacts(fx('modules.yaml')).docsModule, true);
  assert.deepEqual(siteUrls('acme', 'd.test'), {
    dev: 'https://site-dev.acme.d.test/',
    prod: 'https://www.acme.d.test/',
    pulse: 'https://acme-pulse.d.test/website',
  });
});

test('content workflow: the patch turns a workflow without the site into the canary shape; idempotent; unexpected shape 422', () => {
  const out = patchContentWorkflow(fx('publish.before.yml'), 'acme');
  assert.equal(out, fx('publish.after.yml'));
  assert.equal(
    patchContentWorkflow(out, 'acme'),
    out,
    'a workflow that already publishes the site is left alone',
  );
  assert.throws(
    () =>
      patchContentWorkflow(
        fx('publish.before.yml').replace('    branches: [main]', '    branches: [main, release]'),
        'acme',
      ),
    (e) => e.status === 422 && /by hand/.test(e.message),
  );
  assert.throws(
    () =>
      patchContentWorkflow(
        `${fx('publish.before.yml')}  later:\n    runs-on: ubuntu-latest\n`,
        'acme',
      ),
    (e) => e.status === 422 && /last job/.test(e.message),
  );
});

test('seed: runner ops come from docs/templates/site (text files only), with the tenant title', () => {
  const tpl = join(here, '..', '..', '..', 'docs', 'templates', 'site');
  if (existsSync(tpl)) {
    for (const [name, text] of Object.entries(SITE_TEMPLATE))
      assert.equal(
        readFileSync(join(tpl, name), 'utf8'),
        text,
        `SITE_TEMPLATE.${name} equals docs/templates/site/${name}`,
      );
  }
  const ops = seedOps({ title: 'Acme "Energy"' });
  assert.deepEqual(
    ops.map((o) => o.path),
    ['site/site.yaml', 'site/redirects.yaml'],
  );
  assert.ok(
    ops.every((o) => o.op === 'write' && o.path.startsWith('site/') && !/home|index/.test(o.path)),
    'no homepage: the builder serves the coming-soon landing',
  );
  assert.equal(ops[0].content, 'title: "Acme \\"Energy\\""\ndescription: "Coming soon."\n');
  assert.equal(ops[1].content, '[]\n');
  assert.equal(
    seedOps({ title: 'A', description: 'Solar installers' })[0].content,
    'title: "A"\ndescription: "Solar installers"\n',
  );
});

test('module-optin site payload: unknown keys, requestedBy from the client and domains (phase 2) are refused', () => {
  assert.deepEqual(validateSiteOptinPayload({ module: 'site', title: 'Acme' }), {
    module: 'site',
    title: 'Acme',
  });
  assert.throws(
    () => validateSiteOptinPayload({ module: 'site', requestedBy: { identity: 'x@y.z' } }),
    (e) => e.status === 400 && /unknown keys: requestedBy/.test(e.message),
  );
  assert.throws(
    () => validateSiteOptinPayload({ module: 'site', publisher: 'x@y.z' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateSiteOptinPayload({ module: 'site', enabled: false }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateSiteOptinPayload({ module: 'site', title: 'a\nb' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateSiteOptinPayload({ module: 'site', idToken: 'not-a-jwt' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateSiteOptinPayload({ module: 'site', domains: ['Bad_Host'] }),
    (e) => e.status === 400 && /hostnames/.test(e.message),
  );
  assert.throws(
    () =>
      validateSiteOptinPayload({ module: 'site', domains: ['acme.example', 'www.acme.example'] }),
    (e) => e.status === 422 && /^domains: phase 2/.test(e.message),
  );
});

test('module-optin site domains on azure (plan unit A4): accepted at filing, duplicates refused, gcp unchanged', () => {
  const p = { module: 'site', domains: ['acme.example', 'www.acme.example'] };
  assert.deepEqual(validateSiteOptinPayload(p, { cloudProvider: 'azure' }), p);
  assert.throws(
    () => validateSiteOptinPayload(p),
    (e) => e.status === 422 && /^domains: phase 2/.test(e.message),
  );
  assert.throws(
    () =>
      validateSiteOptinPayload(
        { module: 'site', domains: ['www.acme.example', 'www.acme.example'] },
        { cloudProvider: 'azure' },
      ),
    (e) => e.status === 400 && /twice/.test(e.message),
  );
  assert.throws(
    () =>
      validateSiteOptinPayload(
        { module: 'site', domains: ['*.acme.example'] },
        { cloudProvider: 'azure' },
      ),
    (e) => e.status === 400,
  );
});

test('addSiteCustomDomains: block list in edge.siteCustomDomains, created when absent, idempotent, refuses shapes it cannot edit', () => {
  const absent = addSiteCustomDomains('edge:\n  enabled: true\n\nother:\n  x: 1\n', [
    'www.acme.example',
  ]);
  assert.equal(
    absent.text,
    'edge:\n  enabled: true\n  siteCustomDomains:\n    - www.acme.example\n\nother:\n  x: 1\n',
  );
  const empty = addSiteCustomDomains(
    'edge:\n  siteCustomDomains: []  # site provisioning\n  domain: axle.example.com\n',
    ['www.acme.example'],
  );
  assert.equal(
    empty.text,
    'edge:\n  siteCustomDomains:\n    - www.acme.example\n  domain: axle.example.com\n',
  );
  const listed = addSiteCustomDomains(
    'edge:\n  siteCustomDomains:\n    - www.other.example\n    - www.acme.example\n  domain: axle.example.com\n',
    ['www.acme.example', 'acme.example'],
  );
  assert.deepEqual(listed.added, ['acme.example']);
  assert.equal(
    listed.text,
    'edge:\n  siteCustomDomains:\n    - www.other.example\n    - www.acme.example\n    - acme.example\n  domain: axle.example.com\n',
  );
  assert.deepEqual(addSiteCustomDomains(listed.text, ['acme.example']).added, []);
  assert.throws(
    () => addSiteCustomDomains('platformNetwork:\n  enabled: true\n', ['a.example']),
    (e) => e.status === 422 && /no edge block/.test(e.message),
  );
  assert.throws(
    () => addSiteCustomDomains('edge:\n  siteCustomDomains: [www.x.example]\n', ['a.example']),
    (e) => e.status === 422 && /by hand/.test(e.message),
  );
});

test('customDomainDnsGaps: CNAME to the AGC frontend, or addresses of the edge (flattened apex, NGF IP); the missing record otherwise', async () => {
  const EDGE = 'fe-ax1.fz42.alb.azure.com';
  const resolver = {
    resolveCname: async (h) =>
      ({ 'www.acme.example': [`${EDGE}.`] })[h] || Promise.reject(new Error('ENODATA')),
    resolve4: async (h) =>
      ({
        [EDGE]: ['20.10.0.1'],
        'acme.example': ['20.10.0.1'],
        'old.acme.example': ['198.51.100.7'],
      })[h] || Promise.reject(new Error('ENOTFOUND')),
  };
  assert.deepEqual(
    await customDomainDnsGaps(['www.acme.example', 'acme.example'], { hostname: EDGE }, resolver),
    [],
  );
  assert.deepEqual(
    await customDomainDnsGaps(
      ['old.acme.example', 'new.acme.example'],
      { hostname: EDGE },
      resolver,
    ),
    [
      { domain: 'old.acme.example', record: `old.acme.example CNAME ${EDGE}.` },
      { domain: 'new.acme.example', record: `new.acme.example CNAME ${EDGE}.` },
    ],
  );
  assert.deepEqual(
    await customDomainDnsGaps(['old.acme.example'], { addresses: ['198.51.100.7'] }, resolver),
    [],
  );
  assert.deepEqual(
    await customDomainDnsGaps(['acme.example'], { addresses: ['198.51.100.7'] }, resolver),
    [{ domain: 'acme.example', record: 'acme.example A 198.51.100.7' }],
  );
  await assert.rejects(
    customDomainDnsGaps(['acme.example'], {}, resolver),
    (e) => e.status === 503 && /AXLE_EDGE_HOSTNAME/.test(e.message),
  );
});

test('planSiteFleetChange with domains: the platform listener list and site.prod.domains in the same PR; the platform file is required', () => {
  const platformText = 'edge:\n  enabled: true\n  siteCustomDomains: []\n';
  const p = plan({ domains: ['www.acme.example'], platformText });
  assert.deepEqual(Object.keys(p.files).sort(), [
    'bootstrap/values/axle-platform.yaml',
    'hub/values.yaml',
    'spokes/acme/modules.yaml',
  ]);
  assert.equal(
    p.files['bootstrap/values/axle-platform.yaml'],
    'edge:\n  enabled: true\n  siteCustomDomains:\n    - www.acme.example\n',
  );
  assert.match(
    p.files['spokes/acme/modules.yaml'],
    / {8}prod:\n {10}domains:\n {12}- www\.acme\.example\n/,
  );
  assert.ok(p.changes.includes('site.prod.domains www.acme.example'));
  assert.throws(
    () => plan({ domains: ['www.acme.example'] }),
    (e) => e.status === 422 && /axle-platform\.yaml not found/.test(e.message),
  );
  assert.equal(
    plan().files['spokes/acme/modules.yaml'],
    fx('modules.expected.yaml'),
    'no domains: the golden entry is unchanged',
  );
});
