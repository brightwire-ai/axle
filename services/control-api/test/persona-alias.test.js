import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aliasesForTenant,
  mentionRefs,
  parsePersonaAliases,
  personaAliasMaps,
  resolvePersona,
} from '../src/persona-alias.js';
import { agentFor, knownAgentsOf } from '../src/sweep.js';

const hub = () => aliasesForTenant('hub');

test('hub chief-of-staff names resolve to main; a spoke and a renamed hub slug do not inherit that map', () => {
  const aliases = hub();
  for (const name of [
    'carlos',
    'CARLOS',
    'carlos-admin',
    'carlos_admin',
    'Carlos Hub Admin',
    'carlos-hub-admin',
    'hub-ops',
    'Hub Ops',
    'hub_ops',
  ]) {
    assert.equal(resolvePersona(name, aliases), 'main', name);
  }
  assert.equal(resolvePersona('owner_persona', aliases), 'owner-persona');
  assert.equal(resolvePersona('Not A Persona', {}), '');
  assert.equal(
    resolvePersona('carlos', aliasesForTenant('canary')),
    'carlos',
    'a bare token that is already a persona id is unchanged',
  );
  assert.equal(resolvePersona('Carlos Hub Admin', aliasesForTenant('canary')), '');
  assert.equal(
    resolvePersona('hub-ops', aliasesForTenant('canary')),
    'hub-ops',
    'the hub handle is not a spoke alias',
  );
  assert.equal(
    resolvePersona('carlos', aliasesForTenant('axle-hub', { hubSlug: 'axle-hub' })),
    'main',
  );
  assert.equal(
    resolvePersona('Hub Ops', aliasesForTenant('axle-hub', { hubSlug: 'axle-hub' })),
    'main',
  );
  assert.equal(
    resolvePersona('Carlos Hub Admin', aliasesForTenant('hub', { hubSlug: 'axle-hub' })),
    '',
  );
  assert.equal(
    resolvePersona('antonio-admin', aliases),
    'antonio-admin',
    'the spoke door is not a hub alias',
  );
});

test('old spoke front-door names resolve to main on a spoke and stay off the hub map', () => {
  for (const slug of ['canary', 'brightwire', 'tenant-d']) {
    const aliases = aliasesForTenant(slug);
    assert.equal(resolvePersona('antonio-admin', aliases), 'main', slug);
    assert.equal(resolvePersona('Antonio-Admin', aliases), 'main', slug);
    assert.equal(resolvePersona('Antonio Admin', aliases), 'main', slug);
    assert.equal(resolvePersona('carlos-admin', aliases), 'carlos-admin', slug);
    assert.equal(aliases.carlos, undefined, slug);
  }
  const over = aliasesForTenant('canary', {
    configured: parsePersonaAliases('{"canary":{"antonio-admin":"antonio-admin"}}'),
  });
  assert.equal(resolvePersona('antonio-admin', over), 'antonio-admin');
  assert.equal(resolvePersona('Antonio Admin', over), 'main', 'an override replaces one key');
});

test('a configured key overrides the builtin and leaves the other chief names', () => {
  const over = aliasesForTenant('hub', {
    configured: parsePersonaAliases('{"hub":{"carlos":"carlos"}}'),
  });
  assert.equal(resolvePersona('carlos', over), 'carlos');
  assert.equal(resolvePersona('Carlos Hub Admin', over), 'main');
  assert.equal(resolvePersona('@carlos', over), '', 'the @ is not part of the account name');
  assert.throws(() => parsePersonaAliases('{nope'), /SWEEP_PERSONA_ALIASES/);
  assert.throws(() => parsePersonaAliases('{"Bad Slug":{}}'), /bad slug/);
  assert.deepEqual(parsePersonaAliases(''), {});
});

test('mentions cover plain @tokens and Planka markup, and the same persona is one ref', () => {
  const refs = mentionRefs(
    'cc @carlos and @[Carlos Hub Admin](u1) plus @sophia_marketing and @hub-ops',
    hub(),
  );
  assert.deepEqual(
    refs.map((r) => r.id),
    ['main', 'sophia-marketing'],
  );
  const spoke = mentionRefs('old @antonio-admin and @carlos', aliasesForTenant('brightwire'));
  assert.deepEqual(
    spoke.map((r) => r.id),
    ['main', 'carlos'],
  );
  const dropped = mentionRefs('see @[Not A Person](u9)', {});
  assert.deepEqual(dropped, [{ raw: 'Not A Person', id: '' }]);
  assert.equal(
    mentionRefs('@nobody', {})[0].id,
    'nobody',
    'a token that is already a persona id keeps that id',
  );
});

test('personaAliasMaps applies the chief-of-staff builtin to the hub slug only, with configured keys winning', () => {
  const maps = personaAliasMaps(['hub', 'canary'], { hubSlug: 'hub' });
  assert.equal(resolvePersona('Carlos Hub Admin', maps.hub), 'main');
  assert.equal(resolvePersona('carlos', maps.hub), 'main');
  assert.equal(resolvePersona('Carlos Hub Admin', maps.canary), '');
  assert.equal(maps.canary.carlos, undefined);
  const over = personaAliasMaps(['hub'], {
    configured: parsePersonaAliases('{"hub":{"carlos":"carlos"}}'),
    hubSlug: 'hub',
  });
  assert.equal(over.hub.carlos, 'carlos');
  assert.equal(over.hub['carlos hub admin'], 'main');
  const renamed = personaAliasMaps([], { hubSlug: 'axle-hub' });
  assert.equal(renamed['axle-hub'].carlos, 'main');
  assert.equal(renamed.hub, undefined);
});

test('agentFor maps the hub chief display name to main and falls through an unmapped name to the epic owner', () => {
  const summary = {
    cards: [{ id: 'C', assignees: ['Carlos Hub Admin'] }],
    epic: { state: { owner: 'owner_persona', reviewer: 'sophia_marketing' } },
  };
  assert.equal(agentFor({ cardId: 'C' }, summary, hub()), 'main');
  assert.ok(knownAgentsOf(summary, hub()).includes('main'));
  assert.equal(agentFor({ cardId: 'C' }, summary, {}), 'owner-persona');
  const neither = {
    cards: [{ id: 'C', assignees: ['Carlos Hub Admin'] }],
    epic: { state: { owner: 'Carlos Hub Admin' } },
  };
  assert.equal(agentFor({ cardId: 'C' }, neither, {}), null);
  assert.equal(agentFor({ cardId: 'C' }, neither, aliasesForTenant('canary')), null);
  assert.equal(
    agentFor(
      { cardId: 'C' },
      {
        cards: [{ id: 'C', assignees: ['coding-agent'] }],
        epic: { state: { owner: 'owner_persona' } },
      },
      {},
    ),
    'owner-persona',
  );
});
