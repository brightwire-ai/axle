import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  personasFromHubValues,
  spokePersonaLoader,
  spokeRosterLoader,
} from '../src/conversations.js';
import {
  applyRegistrations,
  applyRegistrationToSpokeValues,
  HUB_REGISTRATION_SERVERS,
  rosterFromRegistration,
} from '../src/hub-registration.js';
import { readMcpCatalogFromDoc, Secrets } from '../src/secrets.js';
import { FakeAudit, FakeGcp } from './fakes.js';

const allow = JSON.parse(
  readFileSync(new URL('../../../schemas/hub-registration.v1.json', import.meta.url), 'utf8'),
);

test('the runtime allowlist matches schemas/hub-registration.v1.json', () => {
  assert.deepEqual([...HUB_REGISTRATION_SERVERS].sort(), [...allow.servers].sort());
});

test('a registration joins planka and is rejected for gmail', () => {
  const base = {
    hubRegistration: { enabled: true },
    mcp: { servers: { planka: { enabled: true, tenants: [] } } },
    governedGateway: { tenants: {} },
    controlApi: { tenants: [] },
  };
  const doc = {
    slug: 'example',
    displayName: 'Example',
    gateway: { policySet: 'default', servers: ['planka'], personas: ['main'] },
  };
  const merged = applyRegistrations(base, [doc]);
  assert.deepEqual(personasFromHubValues(merged, 'example'), ['main']);
  assert.deepEqual(readMcpCatalogFromDoc(merged).get('planka'), ['example']);
  assert.throws(
    () =>
      applyRegistrations(base, [
        { slug: 'example', gateway: { policySet: 'default', servers: ['gmail'] } },
      ]),
    /gmail/,
  );
});

test('spoke personas come from the registration file only when the flag is on', async () => {
  const hub = [
    'hubRegistration:',
    '  enabled: true',
    'governedGateway:',
    '  tenants: {}',
    'mcp:',
    '  servers:',
    '    planka:',
    '      enabled: true',
    '      tenants: []',
    'controlApi:',
    '  tenants: []',
    '',
  ].join('\n');
  const reg = [
    'slug: example',
    'gateway:',
    '  policySet: default',
    '  servers:',
    '    - planka',
    '  personas:',
    '    - main',
    '',
  ].join('\n');
  const github = {
    async getFile(_repo, path) {
      if (path === 'hub/values.yaml') return { text: hub };
      if (path === 'spokes/example/hub-registration.yaml') return { text: reg };
      return null;
    },
  };
  const loader = spokePersonaLoader({ github, repo: 'example-org/fleet', base: 'main' });
  assert.deepEqual(await loader('example'), ['main']);
  assert.deepEqual(await loader('other'), []);
});

test('the MCP catalog lists a registered spoke when the flag is on', async () => {
  const hub = [
    'hubRegistration:',
    '  enabled: true',
    'mcp:',
    '  servers:',
    '    planka:',
    '      enabled: true',
    '      tenants: []',
    'controlApi:',
    '  tenants: []',
    'governedGateway:',
    '  tenants: {}',
    '',
  ].join('\n');
  const reg = [
    'slug: example',
    'gateway:',
    '  policySet: default',
    '  servers:',
    '    - planka',
    '',
  ].join('\n');
  const github = {
    async getFile(_repo, path) {
      if (path === 'hub/values.yaml') return { text: hub };
      if (path === 'spokes/example/hub-registration.yaml') return { text: reg };
      return null;
    },
    async listDirectory() {
      return [{ name: 'example', type: 'dir' }];
    },
  };
  const secrets = new Secrets({
    gcp: new FakeGcp(),
    audit: new FakeAudit(),
    github,
    fleet: { repo: 'example-org/fleet', base: 'main' },
    hubSlug: 'hub',
    now: () => 0,
  });
  const map = await secrets.catalog();
  assert.deepEqual(map.get('planka'), ['example']);
});

test('a registration contentRepos entry carries a valid wikiReviewer and rejects an invalid one', () => {
  const base = {
    hubRegistration: { enabled: true },
    controlApi: { tenants: [] },
  };
  const merged = applyRegistrations(base, [
    {
      slug: 'acme',
      contentRepos: [
        {
          repo: 'example-org/acme-content',
          paths: ['wiki/**'],
          ops: ['write'],
          wikiReviewer: 'product-lead',
        },
      ],
    },
  ]);
  assert.equal(merged.runners.tenantContentRepos.acme[0].wikiReviewer, 'product-lead');
  assert.throws(
    () =>
      applyRegistrations(base, [
        {
          slug: 'acme',
          contentRepos: [
            {
              repo: 'example-org/acme-content',
              paths: ['wiki/**'],
              ops: ['write'],
              wikiReviewer: 'Bad Persona!',
            },
          ],
        },
      ]),
    /wikiReviewer/,
  );
  assert.throws(
    () =>
      applyRegistrations(base, [
        {
          slug: 'acme',
          contentRepos: [
            {
              repo: 'example-org/acme-site',
              paths: ['site/**'],
              ops: ['write'],
              wikiReviewer: 'product-lead',
            },
          ],
        },
      ]),
    /requires paths to allow wiki\/\*\*/,
  );
});

test('#2165: applyRegistrations extracts safe spoke pulseUrl from realm.clients and marks disabled Pulse spokes', () => {
  const base = {
    hubRegistration: { enabled: true },
    controlApi: { tenants: [] },
    governedGateway: { tenants: {} },
    mcp: { servers: {} },
  };
  const withPulse = {
    slug: 'alpha-spoke',
    displayName: 'Alpha Spoke',
    profile: 'standard',
    realm: {
      clients: [
        {
          clientId: 'pulse',
          redirectUris: ['https://alpha-pulse.example.test/api/auth/callback/keycloak'],
          webOrigins: ['https://alpha-pulse.example.test'],
        },
      ],
    },
  };
  const withoutPulse = {
    slug: 'beta-spoke',
    displayName: 'Beta Spoke',
    profile: 'lite',
    realm: {
      clients: [{ clientId: 'control-api' }],
    },
  };
  const merged = applyRegistrations(base, [withPulse, withoutPulse]);
  const bySlug = Object.fromEntries(merged.controlApi.tenants.map((t) => [t.slug, t]));
  assert.equal(bySlug['alpha-spoke'].pulseUrl, 'https://alpha-pulse.example.test');
  assert.equal(bySlug['alpha-spoke'].pulseEnabled, true);
  assert.equal(bySlug['beta-spoke'].pulseUrl, undefined);
  assert.equal(bySlug['beta-spoke'].pulseEnabled, false);
});

test('a registration with a core agent roster is accepted, wired, and validated', () => {
  const base = {
    mcp: { servers: { planka: { enabled: true, tenants: [] } } },
  };
  const agents = [
    {
      id: 'main',
      role: 'Assistant',
      tools: ['read', 'write'],
      model: 'litellm/default',
      skills: ['docs'],
    },
    {
      id: 'reviewer',
      role: 'Reviewer',
      tools: { allow: ['read'], deny: ['exec'] },
      model: { primary: 'litellm/gemini-2.5-pro', fallbacks: ['litellm/default'] },
    },
  ];
  const withExplicitPersonas = applyRegistrations(base, [
    {
      slug: 'example',
      gateway: { policySet: 'default', servers: ['planka'], personas: ['main'] },
      agents,
    },
  ]);
  assert.deepEqual(withExplicitPersonas.governedGateway.tenants.example.personas, ['main']);
  assert.deepEqual(withExplicitPersonas.controlApi.tenants[0].agents, agents);
  assert.deepEqual(rosterFromRegistration({ slug: 'example', agents }), agents);
  assert.deepEqual(rosterFromRegistration({ slug: 'example' }), []);

  const withDerivedPersonas = applyRegistrations(base, [
    {
      slug: 'example',
      gateway: { policySet: 'default', servers: ['planka'] },
      agents,
    },
  ]);
  assert.deepEqual(withDerivedPersonas.governedGateway.tenants.example.personas, [
    'main',
    'reviewer',
  ]);

  const withoutAgents = applyRegistrations(base, [
    { slug: 'example', gateway: { policySet: 'default', servers: ['planka'] } },
  ]);
  assert.equal(withoutAgents.controlApi.tenants[0].agents, undefined);

  const invalidCases = [
    [[], /non-empty list/],
    ['bad', /non-empty list/],
    [['not-a-map'], /mappings/],
    [[{ id: 'main', role: 'Assistant', extra: true }], /unknown key extra/],
    [[{ id: 'Bad!', role: 'Assistant' }], /persona id/],
    [
      [
        { id: 'main', role: 'Assistant' },
        { id: 'main', role: 'Duplicate' },
      ],
      /duplicate/,
    ],
    [[{ id: 'main' }], /role/],
    [[{ id: 'main', role: '   ' }], /role/],
    [[{ id: 'main', role: 'a'.repeat(121) }], /role/],
    [[{ id: 'main', role: 'Assistant', tools: 'read' }], /tools/],
    [[{ id: 'main', role: 'Assistant', tools: { extra: ['read'] } }], /tools/],
    [[{ id: 'main', role: 'Assistant', tools: { allow: [''] } }], /tools/],
    [[{ id: 'main', role: 'Assistant', model: '   ' }], /model/],
    [[{ id: 'main', role: 'Assistant', model: { primary: '' } }], /model/],
    [[{ id: 'main', role: 'Assistant', model: { primary: 'litellm/default', extra: 1 } }], /model/],
    [
      [{ id: 'main', role: 'Assistant', model: { primary: 'litellm/default', fallbacks: [''] } }],
      /model/,
    ],
    [[{ id: 'main', role: 'Assistant', skills: [''] }], /skills/],
  ];
  for (const [badAgents, re] of invalidCases) {
    assert.throws(
      () =>
        applyRegistrations(base, [
          {
            slug: 'example',
            gateway: { policySet: 'default', servers: ['planka'] },
            agents: badAgents,
          },
        ]),
      re,
    );
  }
});

test('applyRegistrationToSpokeValues and spokeRosterLoader wire declared core roster into pack.roster', async () => {
  const agents = [
    {
      id: 'main',
      role: 'Assistant',
      tools: ['read', 'write'],
      model: 'litellm/default',
      skills: ['docs'],
    },
    {
      id: 'reviewer',
      role: 'Reviewer',
      tools: { allow: ['read'], deny: ['exec'] },
      model: { primary: 'litellm/gemini-2.5-pro', fallbacks: ['litellm/default'] },
    },
  ];
  const original = { profile: 'standard', pack: { name: 'spoke-base' } };
  const updated = applyRegistrationToSpokeValues(original, { slug: 'example', agents });
  assert.deepEqual(updated.pack.roster, agents);
  assert.equal(updated.pack.name, 'spoke-base');
  assert.equal(original.pack.roster, undefined);
  assert.deepEqual(applyRegistrationToSpokeValues(original, { slug: 'example' }), original);

  const hubEnabled = 'hubRegistration:\n  enabled: true\n';
  const hubDisabled = 'hubRegistration:\n  enabled: false\n';
  const regYaml = [
    'slug: example',
    'agents:',
    '  - id: main',
    '    role: Assistant',
    '    tools: [read, write]',
    '    model: litellm/default',
    '  - id: reviewer',
    '    role: Reviewer',
    '',
  ].join('\n');
  const spokeYaml = [
    'pack:',
    '  name: spoke-base',
    '  roster:',
    '    - id: main',
    '      role: Fallback Assistant',
    '',
  ].join('\n');
  const loaderOn = spokeRosterLoader({
    repo: 'example-org/fleet',
    github: {
      async getFile(_repo, path) {
        if (path === 'hub/values.yaml') return { text: hubEnabled };
        if (path === 'spokes/example/hub-registration.yaml') return { text: regYaml };
        if (path === 'spokes/example/values.yaml') return { text: spokeYaml };
        return null;
      },
    },
  });
  assert.deepEqual(await loaderOn('example'), [
    { id: 'main', role: 'Assistant', tools: ['read', 'write'], model: 'litellm/default' },
    { id: 'reviewer', role: 'Reviewer' },
  ]);
  assert.deepEqual(await loaderOn('missing'), []);

  const loaderFallback = spokeRosterLoader({
    repo: 'example-org/fleet',
    github: {
      async getFile(_repo, path) {
        if (path === 'hub/values.yaml') return { text: hubDisabled };
        if (path === 'spokes/example/values.yaml') return { text: spokeYaml };
        return null;
      },
    },
  });
  assert.deepEqual(await loaderFallback('example'), [{ id: 'main', role: 'Fallback Assistant' }]);
});
