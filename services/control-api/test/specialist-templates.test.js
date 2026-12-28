import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  scanTemplates,
  cronsDigestOf as sidecarCronsDigest,
  normalizeInstructions as sidecarNormalize,
  normalizeTemplateCrons as sidecarNormalizeCrons,
} from '../../sidecar/src/templates.js';
import {
  bindTemplate,
  computeTemplateDrift,
  cronsDigestOf,
  normalizeInstructions,
  normalizeTemplateCrons,
  parseTemplateRequest,
  sanitizeTemplateCatalog,
} from '../src/specialist-templates.js';
import { MemorySpecialistRepo, normalizeSpecialist, Specialists } from '../src/specialists.js';
import { validateTelemetryInput } from '../src/telemetry.js';
import { FakeAudit } from './fakes.js';

// A generic role: core and these tests name no tenant and no shipped role.
const ROLE = 'example';
const AGENTS =
  '# Example seat\n\nDo the delegated example work and leave the result on the card.\n';
const SOUL = '## Voice\n\nPlain words, short sentences.\n';
const INSTRUCTIONS = `${AGENTS.trimEnd()}\n\n${SOUL}`;
const ENT = {
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace', 'gdrive'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'gdrive',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
};
const MAIN = { kind: 'tenant', slug: 'acme', persona: 'main' };
const SIDECAR = { kind: 'tenant', slug: 'acme', persona: '' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'ada@acme.test',
  client: 'pulse',
};

function templateJson(version = '1.0.0', over = {}) {
  return JSON.stringify({
    role: ROLE,
    version,
    defaults: { id: ROLE, name: 'Example' },
    body: {
      description: 'Send example work and its files. Do not send a publish or other work.',
      delegate: 'Send one whole batch per round. Do not send one tweak at a time.',
      modelTier: 'plan',
      skills: ['recall', 'board-conventions'],
      canSpawn: ['engineering'],
    },
    documentSkills: { gdrive: ['google-drive'] },
    ...over,
  });
}

/** The real sidecar scanner over a temp pack, so both halves share one format. */
async function catalogOf(version = '1.0.0', soul = SOUL, json = templateJson(version)) {
  const skills = mkdtempSync(join(tmpdir(), 'axle-cat-'));
  const dir = join(skills, 'runtime-specialists', 'templates', ROLE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'template.json'), json);
  writeFileSync(join(dir, 'AGENTS.md'), AGENTS);
  writeFileSync(join(dir, 'SOUL.md'), soul);
  return sanitizeTemplateCatalog(await scanTemplates(skills));
}

function rosterJson(rule = 'roster') {
  const doc = JSON.parse(templateJson());
  doc.canSpawnRule = rule;
  return JSON.stringify(doc);
}

async function catalogOfRoster() {
  return catalogOf('1.0.0', SOUL, rosterJson());
}

function body(over = {}) {
  return {
    id: 'helper',
    name: 'Helper',
    description: 'Send example work and its files. Do not send a publish or other work.',
    delegate: 'Send one whole batch per round. Do not send one tweak at a time.',
    requestedBy: 'the owner, in their words',
    instructions: INSTRUCTIONS,
    skills: ['recall', 'board-conventions', 'google-drive'],
    dataAccess: ['workspace', 'gdrive'],
    modelTier: 'plan',
    canSpawn: ['engineering'],
    ...over,
  };
}

function harness(catalogRef, ent = ENT) {
  const repo = new MemorySpecialistRepo();
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async create(slug, b) {
      this.created.push({ slug, b });
      return { id: 'd' };
    },
  };
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement: async () => ent,
    templates: async () => catalogRef.current,
    now: () => new Date('2026-11-03T00:00:00.000Z'),
  });
  return { repo, audit, api };
}

test('both halves normalise instructions the same way', () => {
  const s = 'a \r\n\r\n\r\n b\t\n';
  assert.equal(normalizeInstructions(s), sidecarNormalize(s));
});

// Realistic top-level four jobs (accounting 1.1.0 shape). Hermetic copy — do not read outside the repo.
const ACCOUNTING_CRONS = [
  {
    name: 'books-daily',
    cron: '0 11 * * 1-5',
    tz: 'UTC',
    message:
      'Run the Mercury -> Books sync using mercury-books-sync in the mode the reviewed finance/books-sync.md sets. This message never sets a mode.',
    timeoutSeconds: 1200,
  },
  {
    name: 'held-items-weekly',
    cron: '0 12 * * 1',
    tz: 'UTC',
    message:
      'Produce the held-items digest plus four hygiene checks: duplicate contacts, unused categories, invoices sent but unpaid past terms, and bills due. Create one Books board card per finding; mutate nothing in Books.',
    timeoutSeconds: 900,
  },
  {
    name: 'month-end',
    cron: '0 12 1 * *',
    tz: 'UTC',
    message:
      'Produce the close checklist and close pack, written to the documents folder Books/<year>/<month>/; if unavailable write to the workspace and state that fallback. Create a Books board card for the close pack.',
    timeoutSeconds: 1800,
  },
  {
    name: 'health',
    cron: '0 6 * * *',
    tz: 'UTC',
    message:
      'Check akaunting_status and mercury_status and whether the bank token answers, without handling credentials. Create a Books board card when something stops answering.',
    timeoutSeconds: 300,
  },
];

function accountingTemplateJson(version = '1.1.0', over = {}) {
  const doc = JSON.parse(
    templateJson(version, {
      defaults: { id: 'accounting', name: 'Accounting' },
      body: {
        description:
          'Send books work: ledger reads, categorization, held-row review lists, invoice and bill preparation, and the books report. Do not send bank-side payments or money movement, bank credentials, payroll, taxes or work outside the books.',
        delegate:
          'Send books work as one whole batch per round with the review list numbered (H1, R1). Do not send one row at a time, money movement, a mode change the person did not set, or non-books work.',
        modelTier: 'plan',
        skills: [
          'books-module',
          'mercury-books-sync',
          'rag-search',
          'recall',
          'memory-topology',
          'board-conventions',
          'workflow-board',
          'work-topology',
        ],
        canSpawn: ['engineering', 'reviewer'],
      },
      documentSkills: {
        gdrive: ['google-drive', 'google-docs'],
        sharepoint: ['sharepoint-client'],
      },
      crons: ACCOUNTING_CRONS,
    }),
  );
  Object.assign(doc, over);
  return JSON.stringify(doc);
}

async function catalogOfAccounting(over = {}) {
  return catalogOf('1.1.0', SOUL, accountingTemplateJson('1.1.0', over));
}

function projectedAccountingCrons(id = 'helper') {
  // Same projection cleanCrons applies: semantic fields plus projector-only extras, any order.
  return [ACCOUNTING_CRONS[2], ACCOUNTING_CRONS[0], ACCOUNTING_CRONS[3], ACCOUNTING_CRONS[1]].map(
    (job) => ({
      ...job,
      agent: id,
      declarationKey: `axle.specialist.${id}.${job.name}`,
      deliver: false,
      necessity: 'ops',
      description: `Standing job for ${id}`,
    }),
  );
}

test('both halves normalise template crons the same way', () => {
  assert.deepEqual(
    normalizeTemplateCrons(ACCOUNTING_CRONS),
    sidecarNormalizeCrons(ACCOUNTING_CRONS),
  );
  assert.equal(cronsDigestOf(ACCOUNTING_CRONS), sidecarCronsDigest(ACCOUNTING_CRONS));
  assert.equal(cronsDigestOf(null), sidecarCronsDigest(undefined));
  assert.equal(cronsDigestOf([]), cronsDigestOf(null));
});

test('sanitize: an ok catalog from the sidecar scanner validates; malformed, persona-posted and missing do not', async () => {
  const cat = await catalogOf();
  assert.equal(cat.status, 'ok');
  assert.equal(cat.templates[ROLE].version, '1.0.0');
  assert.equal(sanitizeTemplateCatalog(undefined).status, 'unreported');
  assert.equal(
    sanitizeTemplateCatalog({ status: 'ok', templates: cat.templates }, MAIN).status,
    'untrusted',
  );
  const tampered = structuredClone(cat);
  tampered.templates[ROLE].digest = 'nope';
  assert.equal(sanitizeTemplateCatalog(tampered).status, 'invalid');
  assert.equal(
    sanitizeTemplateCatalog({ status: 'ok', templates: { other: cat.templates[ROLE] } }).status,
    'invalid',
    'role key must match',
  );
  assert.equal(sanitizeTemplateCatalog({ status: 'weird' }).status, 'invalid');
  assert.equal(
    sanitizeTemplateCatalog({ status: 'untrusted', templates: cat.templates }).status,
    'invalid',
    'a sender cannot pick a server-only status',
  );
  assert.deepEqual(
    sanitizeTemplateCatalog({ status: 'absent', templates: cat.templates }).templates,
    {},
  );
});

test('telemetry ingest sanitises the catalog without rejecting health', async () => {
  const cat = await catalogOf();
  const fromSidecar = validateTelemetryInput({ health: 'ok', specialistTemplates: cat }, SIDECAR);
  assert.equal(fromSidecar.body.specialistTemplates.status, 'ok');
  const fromPersona = validateTelemetryInput({ health: 'ok', specialistTemplates: cat }, MAIN);
  assert.equal(fromPersona.health, 'ok');
  assert.equal(fromPersona.body.specialistTemplates.status, 'untrusted');
  const bad = validateTelemetryInput(
    { health: 'ok', specialistTemplates: { status: 'ok', templates: { x: 1 } } },
    SIDECAR,
  );
  assert.equal(bad.body.specialistTemplates.status, 'invalid');
  assert.equal(
    'specialistTemplates' in validateTelemetryInput({ health: 'ok' }, SIDECAR).body,
    false,
    'older sidecar body unchanged',
  );
});

test('a binding request takes only name and version; spoofed fields are refused', () => {
  assert.deepEqual(parseTemplateRequest({ name: ROLE, version: '1.0.0' }), {
    name: ROLE,
    version: '1.0.0',
  });
  assert.equal(parseTemplateRequest(null), null);
  for (const spoof of [
    { name: ROLE, version: '1.0.0', digest: 'a'.repeat(64) },
    { name: ROLE, version: '1.0.0', drift: false },
    { name: ROLE, version: '1.0.0', url: 'https://example.test/t.json' },
    { name: ROLE, version: '1.0.0', contents: { body: {} } },
    { name: ROLE },
    { name: '../x', version: '1.0.0' },
    { name: ROLE, version: 'latest' },
    'example@1.0.0',
  ]) {
    assert.throws(
      () => parseTemplateRequest(spoof),
      (e) => e.status === 400,
      JSON.stringify(spoof),
    );
  }
});

test('bind refuses a missing catalog, an unknown name and a version that is not current', async () => {
  const cat = await catalogOf('1.2.0');
  for (const status of ['unreported', 'absent', 'invalid', 'untrusted', 'oversize']) {
    assert.throws(
      () => bindTemplate({ name: ROLE, version: '1.2.0' }, { status, templates: {} }, 'now'),
      (e) => e.status === 409,
    );
  }
  assert.throws(
    () => bindTemplate({ name: 'unknown', version: '1.2.0' }, cat, 'now'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => bindTemplate({ name: ROLE, version: '1.0.0' }, cat, 'now'),
    (e) => e.status === 409,
  );
  const b = bindTemplate({ name: ROLE, version: '1.2.0' }, cat, 'now');
  assert.equal(b.digest, cat.templates[ROLE].digest, 'digest comes from the catalog');
});

test('create binds server-side; a client drift flag or template contents never land', async () => {
  const ref = { current: await catalogOf() };
  const { api, audit } = harness(ref);
  const out = await api.create(
    'acme',
    {
      ...body(),
      template: { name: ROLE, version: '1.0.0' },
      templateDrift: { status: 'in-sync' },
      drift: false,
    },
    MAIN,
  );
  assert.equal(out.status, 'active');
  assert.deepEqual(Object.keys(out.spec.template).sort(), [
    'boundAt',
    'digest',
    'name',
    'role',
    'version',
  ]);
  assert.equal(out.spec.template.digest, ref.current.templates[ROLE].digest);
  assert.equal('templateDrift' in out.spec, false);
  assert.equal('drift' in out.spec, false);
  assert.equal(out.templateDrift.status, 'in-sync', JSON.stringify(out.templateDrift));
  assert.deepEqual(audit.events.at(-1).data.template, {
    name: ROLE,
    version: '1.0.0',
    digest: out.spec.template.digest,
  });
  await assert.rejects(
    api.create(
      'acme',
      {
        ...body({ id: 'other' }),
        template: { name: ROLE, version: '1.0.0', digest: 'f'.repeat(64) },
      },
      MAIN,
    ),
    (e) => e.status === 400,
  );
});

test('create with a template refuses safely when the catalog is missing or the version is stale', async () => {
  const ref = { current: { status: 'unreported', templates: {} } };
  const { api, repo } = harness(ref);
  await assert.rejects(
    api.create('acme', { ...body(), template: { name: ROLE, version: '1.0.0' } }, MAIN),
    (e) => e.status === 409,
  );
  ref.current = await catalogOf('2.0.0');
  await assert.rejects(
    api.create('acme', { ...body(), template: { name: ROLE, version: '1.0.0' } }, MAIN),
    (e) => e.status === 409,
  );
  assert.equal((await repo.list('acme')).length, 0, 'nothing stored');
  const legacy = await api.create('acme', body(), MAIN);
  assert.equal(legacy.status, 'active');
  assert.equal(legacy.spec.template, undefined);
  assert.deepEqual(legacy.templateDrift, { status: 'unbound' });
});

test('legacy rows stay compatible: no template key, unbound drift, ordinary updates work', async () => {
  const ref = { current: { status: 'unreported', templates: {} } };
  const { api, repo } = harness(ref);
  await repo.save({
    slug: 'acme',
    id: 'old',
    status: 'active',
    spec: {
      ...body({ id: 'old' }),
      modelTail: 'litellm/default',
      laneModel: null,
      spendCapUsd: 25,
      extraTools: [],
      crons: [],
    },
    proposal: null,
    spendCapUsd: 25,
    createdBy: 'x',
    updatedBy: 'x',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    retiredAt: null,
    lastActivityAt: null,
  });
  const listed = await api.list('acme');
  assert.deepEqual(listed.specialists[0].templateDrift, { status: 'unbound' });
  const updated = await api.update('acme', 'old', { name: 'Old seat' }, MAIN);
  assert.equal(updated.spec.name, 'Old seat');
  assert.equal('template' in updated.spec, false);
});

test('update keeps the binding when omitted, validates it when sent, clears it on null', async () => {
  const ref = { current: await catalogOf() };
  const { api } = harness(ref);
  await api.create('acme', { ...body(), template: { name: ROLE, version: '1.0.0' } }, MAIN);
  const kept = await api.update('acme', 'helper', { name: 'Helper two' }, MAIN);
  assert.equal(kept.spec.template.version, '1.0.0');
  await assert.rejects(
    api.update('acme', 'helper', { template: { name: ROLE, version: '9.9.9' } }, MAIN),
    (e) => e.status === 409,
  );
  await assert.rejects(
    api.update(
      'acme',
      'helper',
      { template: { name: ROLE, version: '1.0.0', drift: false } },
      MAIN,
    ),
    (e) => e.status === 400,
  );
  ref.current = { status: 'invalid', templates: {} };
  await assert.rejects(
    api.update('acme', 'helper', { template: { name: ROLE, version: '1.0.0' } }, MAIN),
    (e) => e.status === 409,
    'an invalid catalog cannot vouch on update',
  );
  const untouched = await api.update('acme', 'helper', { name: 'Helper three' }, MAIN);
  assert.equal(
    untouched.spec.template.version,
    '1.0.0',
    'an unrelated edit does not need the catalog',
  );
  assert.equal(untouched.templateDrift.status, 'unknown');
  const cleared = await api.update('acme', 'helper', { template: null }, MAIN);
  assert.equal(cleared.spec.template, undefined);
  assert.equal(cleared.templateDrift.status, 'unbound');
});

test('drift: a pack version bump, edited instructions, opt-outs and extra skills surface; names do not', async () => {
  const ref = { current: await catalogOf() };
  const { api } = harness(ref);
  await api.create(
    'acme',
    { ...body({ name: 'Any name', id: 'helper' }), template: { name: ROLE, version: '1.0.0' } },
    MAIN,
  );
  assert.equal((await api.get('acme', 'helper')).templateDrift.status, 'in-sync');
  ref.current = await catalogOf('1.1.0', `${SOUL}\nNew rule.\n`);
  const bumped = (await api.get('acme', 'helper')).templateDrift;
  assert.equal(bumped.status, 'drift');
  assert.equal(bumped.fields.version, 'mismatch');
  assert.equal(bumped.fields.instructions, 'mismatch');
  assert.deepEqual(bumped.current.version, '1.1.0');
  assert.equal(bumped.template.version, '1.0.0');
  ref.current = await catalogOf();
  const narrowed = await api.update(
    'acme',
    'helper',
    { dataAccess: ['workspace'], skills: ['recall', 'board-conventions', 'site-copy'] },
    MAIN,
  );
  assert.equal(narrowed.templateDrift.status, 'drift');
  assert.equal(narrowed.templateDrift.fields.dataAccess.status, 'narrower');
  assert.deepEqual(narrowed.templateDrift.fields.skills.extra, ['site-copy']);
  assert.deepEqual(
    narrowed.templateDrift.fields.skills.missing,
    [],
    'no document skill expected without the source',
  );
});

test('drift labels unknown when the catalog or entitlement is unavailable, and a removed template is drift', async () => {
  const cat = await catalogOf();
  const spec = {
    ...body(),
    extraTools: [],
    crons: [],
    template: bindTemplate({ name: ROLE, version: '1.0.0' }, cat, 'now'),
  };
  assert.equal(computeTemplateDrift(spec, cat, ENT).status, 'in-sync');
  assert.equal(
    computeTemplateDrift(spec, { status: 'invalid', templates: {} }, ENT).status,
    'unknown',
  );
  const noEnt = computeTemplateDrift(spec, cat, null);
  assert.equal(noEnt.status, 'unknown');
  assert.equal(noEnt.fields.dataAccess.status, 'unknown');
  assert.equal(computeTemplateDrift(spec, { status: 'ok', templates: {} }, ENT).status, 'drift');
  assert.equal(
    computeTemplateDrift({ ...spec, extraTools: ['srv/*'] }, cat, ENT).fields.extraTools,
    'mismatch',
  );
});

// canSpawnRule: 'roster' (U14). The template's written ids name the triad seats; a spoke that
// runs a different roster legally fills canSpawn with its own backplane seats instead.
const OTHER_ROSTER_ENT = {
  ...ENT,
  packSeats: ['main', 'quinton-quality', 'diana-designer'],
  backplane: ['quinton-quality', 'diana-designer'],
};

function rosterSpec(cat, canSpawn) {
  return {
    ...body({ canSpawn }),
    extraTools: [],
    crons: [],
    template: bindTemplate({ name: ROLE, version: '1.0.0' }, cat, 'now'),
  };
}

test('canSpawnRule roster: a triad spoke keeps the literal compare', async () => {
  const cat = await catalogOfRoster();
  assert.equal(
    computeTemplateDrift(rosterSpec(cat, ['engineering']), cat, ENT).fields.canSpawn.status,
    'match',
  );
  const changed = computeTemplateDrift(rosterSpec(cat, ['engineering', 'reviewer']), cat, ENT);
  assert.equal(
    changed.fields.canSpawn.status,
    'mismatch',
    'the triad is present, so the written ids are compared literally',
  );
  assert.deepEqual(changed.fields.canSpawn.extra, ['reviewer']);
  assert.equal(changed.status, 'drift');
});

test('canSpawnRule roster: another roster accepts any roster-legal canSpawn, including none', async () => {
  const cat = await catalogOfRoster();
  for (const live of [[], ['quinton-quality'], ['diana-designer', 'quinton-quality']]) {
    const d = computeTemplateDrift(rosterSpec(cat, live), cat, OTHER_ROSTER_ENT);
    assert.deepEqual(
      d.fields.canSpawn,
      { status: 'match', missing: [], extra: [] },
      JSON.stringify(live),
    );
    assert.equal(d.status, 'in-sync', JSON.stringify(live));
  }
});

test('canSpawnRule roster: an id off the live roster is a mismatch', async () => {
  const cat = await catalogOfRoster();
  const d = computeTemplateDrift(
    rosterSpec(cat, ['engineering', 'quinton-quality']),
    cat,
    OTHER_ROSTER_ENT,
  );
  assert.equal(d.fields.canSpawn.status, 'mismatch');
  assert.deepEqual(d.fields.canSpawn.extra, ['engineering']);
  assert.equal(d.status, 'drift');
});

test('canSpawnRule roster: the seat cannot name itself even when that id is on the roster', async () => {
  const cat = await catalogOfRoster();
  const spec = { ...rosterSpec(cat, ['quinton-quality', 'diana-designer']), id: 'quinton-quality' };
  const d = computeTemplateDrift(spec, cat, OTHER_ROSTER_ENT);
  assert.equal(d.fields.canSpawn.status, 'mismatch');
  assert.deepEqual(d.fields.canSpawn.extra, ['quinton-quality']);
  assert.equal(d.status, 'drift');
});

test('canSpawnRule roster: missing either triad seat uses the roster rule, not the written ids', async () => {
  const cat = await catalogOfRoster();
  const partial = {
    ...ENT,
    packSeats: ['main', 'engineering', 'quinton-quality'],
    backplane: ['engineering', 'quinton-quality'],
  };
  const legal = computeTemplateDrift(rosterSpec(cat, ['quinton-quality']), cat, partial);
  assert.equal(legal.fields.canSpawn.status, 'match');
  assert.equal(legal.status, 'in-sync');
  const off = computeTemplateDrift(rosterSpec(cat, ['reviewer']), cat, partial);
  assert.equal(off.fields.canSpawn.status, 'mismatch');
  assert.deepEqual(off.fields.canSpawn.extra, ['reviewer']);
});

test('canSpawnRule roster: a template that writes the triad still accepts a roster-legal substitution', async () => {
  const doc = JSON.parse(templateJson());
  doc.body.canSpawn = ['engineering', 'reviewer'];
  doc.canSpawnRule = 'roster';
  const cat = await catalogOf('1.0.0', SOUL, JSON.stringify(doc));
  assert.deepEqual(cat.templates[ROLE].body.canSpawn, ['engineering', 'reviewer']);
  const substituted = computeTemplateDrift(
    rosterSpec(cat, ['diana-designer', 'quinton-quality']),
    cat,
    OTHER_ROSTER_ENT,
  );
  assert.equal(substituted.fields.canSpawn.status, 'match');
  assert.equal(substituted.status, 'in-sync');
  const literal = computeTemplateDrift(rosterSpec(cat, ['engineering', 'reviewer']), cat, ENT);
  assert.equal(literal.fields.canSpawn.status, 'match');
  const drifted = computeTemplateDrift(rosterSpec(cat, ['quinton-quality']), cat, ENT);
  assert.equal(drifted.fields.canSpawn.status, 'mismatch');
  assert.deepEqual(drifted.fields.canSpawn.missing, ['engineering', 'reviewer']);
  assert.deepEqual(drifted.fields.canSpawn.extra, ['quinton-quality']);
});

test('canSpawnRule roster: an entitlement without the arrays it needs is unknown, not a throw', async () => {
  const cat = await catalogOfRoster();
  const spec = rosterSpec(cat, ['quinton-quality']);
  for (const ent of [
    {},
    { packSeats: 'engineering,reviewer' },
    { backplane: ['quinton-quality'] },
    { packSeats: ['main', 'quinton-quality'] },
  ]) {
    const d = computeTemplateDrift(spec, cat, ent);
    assert.equal(d.fields.canSpawn.status, 'unknown', JSON.stringify(ent));
    assert.equal(d.status, 'unknown', JSON.stringify(ent));
  }
  const triadWithoutBackplane = computeTemplateDrift(spec, cat, {
    packSeats: ['engineering', 'reviewer'],
  });
  assert.equal(
    triadWithoutBackplane.fields.canSpawn.status,
    'mismatch',
    'the triad is present, so the written ids are compared and backplane is unused',
  );
});

test('canSpawnRule roster without an entitlement is unknown, not a false verdict', async () => {
  const cat = await catalogOfRoster();
  const d = computeTemplateDrift(rosterSpec(cat, ['quinton-quality']), cat, null);
  assert.equal(d.fields.canSpawn.status, 'unknown');
  assert.equal(d.status, 'unknown');
});

test('without a canSpawnRule the compare stays literal and the key stays out of the catalog', async () => {
  const cat = await catalogOf();
  assert.equal('canSpawnRule' in cat.templates[ROLE].body, false);
  assert.equal(
    computeTemplateDrift(rosterSpec(cat, ['engineering']), cat, ENT).fields.canSpawn.status,
    'match',
  );
  assert.equal(
    computeTemplateDrift(rosterSpec(cat, ['quinton-quality']), cat, ENT).fields.canSpawn.status,
    'mismatch',
  );
});

test('a canSpawnRule other than roster marks the catalog invalid on both sides', async () => {
  for (const bad of ['typo', 'Roster', 'pack', '', ' roster', 1, true, false, [], {}]) {
    const scanned = await catalogOf('1.0.0', SOUL, rosterJson(bad));
    assert.equal(scanned.status, 'invalid', `sidecar rejects ${JSON.stringify(bad)}`);
  }
  const ok = await catalogOfRoster();
  assert.equal(ok.status, 'ok', 'a catalog that carries roster survives sanitisation');
  assert.equal(ok.templates[ROLE].body.canSpawnRule, 'roster');
  for (const bad of ['typo', 'Roster', 'pack', '', ' roster', 1, true, false, [], {}]) {
    const raw = structuredClone(ok);
    raw.templates[ROLE].body.canSpawnRule = bad;
    assert.equal(
      sanitizeTemplateCatalog(raw).status,
      'invalid',
      `sanitize rejects ${JSON.stringify(bad)}`,
    );
  }
});

test('a roster template does not weaken the canSpawn seat check', async () => {
  const ref = { current: await catalogOfRoster() };
  const { api } = harness(ref, OTHER_ROSTER_ENT);
  await assert.rejects(
    () =>
      api.create(
        'acme',
        { ...body({ canSpawn: ['not-a-seat'] }), template: { name: ROLE, version: '1.0.0' } },
        MAIN,
      ),
    (e) => e.status === 400 && /canSpawn not-a-seat is not a seat on this spoke/.test(e.message),
  );
});

test('a roster template on a non-triad spoke: a live seat filled from the roster reports in sync', async () => {
  const ref = { current: await catalogOfRoster() };
  const { api } = harness(ref, OTHER_ROSTER_ENT);
  const out = await api.create(
    'acme',
    {
      ...body({ canSpawn: ['quinton-quality', 'diana-designer'] }),
      template: { name: ROLE, version: '1.0.0' },
    },
    MAIN,
  );
  assert.equal(out.status, 'active');
  assert.equal(out.templateDrift.status, 'in-sync');
  assert.equal(out.templateDrift.fields.canSpawn.status, 'match');
});

test('a binding grants nothing: extra tools still wait for the spoke admin, and approval re-checks a new binding', async () => {
  const ref = { current: await catalogOf() };
  const { api } = harness(ref);
  const pending = await api.create(
    'acme',
    { ...body(), extraTools: ['srv/tool'], template: { name: ROLE, version: '1.0.0' } },
    MAIN,
  );
  assert.equal(pending.status, 'pending');
  assert.equal(pending.approval, 'spoke-admin');
  assert.equal(pending.proposal.template.version, '1.0.0');
  assert.equal(pending.proposalTemplateDrift.fields.extraTools, 'mismatch');
  ref.current = await catalogOf('1.1.0');
  await assert.rejects(
    api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN),
    (e) => e.status === 409,
  );
  ref.current = await catalogOf('1.0.0', `${SOUL}\nSame version, new text.\n`);
  await assert.rejects(
    api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN),
    (e) => e.status === 409,
    'same version with changed contents is refused',
  );
  ref.current = await catalogOf();
  const approved = await api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.status, 'active');
  assert.equal(approved.spec.template.version, '1.0.0');
});

test('an active seat with an unchanged binding can still be approved after a pack bump; a pending update keeps the live binding', async () => {
  const ref = { current: await catalogOf() };
  const { api } = harness(ref);
  await api.create('acme', { ...body(), template: { name: ROLE, version: '1.0.0' } }, MAIN);
  const proposed = await api.update('acme', 'helper', { extraTools: ['srv/tool'] }, MAIN);
  assert.equal(proposed.status, 'active');
  assert.deepEqual(proposed.spec.extraTools, []);
  assert.equal(proposed.spec.template.version, '1.0.0');
  assert.equal(proposed.proposal.template.version, '1.0.0');
  ref.current = await catalogOf('1.1.0');
  const approved = await api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN);
  assert.deepEqual(approved.spec.extraTools, ['srv/tool']);
  assert.equal(approved.templateDrift.fields.version, 'mismatch');
});

test('Telemetry.templateCatalog re-validates the newest stored catalog and reports unreported when absent', async () => {
  const { Telemetry } = await import('../src/telemetry.js');
  const cat = await catalogOf();
  const rowsFor = { current: [] };
  const pool = {
    async query(sql, params) {
      assert.match(sql, /specialistTemplates/);
      assert.deepEqual(params, ['acme']);
      return { rows: rowsFor.current };
    },
  };
  const t = new Telemetry({ pool, audit: new FakeAudit() });
  assert.equal((await t.templateCatalog('acme')).status, 'unreported');
  rowsFor.current = [{ reportedAt: new Date('2026-11-03T00:00:00Z'), catalog: cat }];
  const ok = await t.templateCatalog('acme');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.reportedAt, '2026-11-03T00:00:00.000Z');
  const forged = structuredClone(cat);
  forged.templates[ROLE].version = 'x';
  rowsFor.current = [{ reportedAt: null, catalog: forged }];
  assert.equal((await t.templateCatalog('acme')).status, 'invalid');
});

test('the catalog cap counts UTF-8 bytes, not JS characters', async () => {
  const cat = await catalogOf();
  const base = cat.templates[ROLE];
  const templates = {};
  for (let i = 0; i < 7; i += 1) {
    const role = `r${i}`;
    templates[role] = {
      ...structuredClone(base),
      role,
      body: { ...base.body, description: '€'.repeat(500), delegate: '€'.repeat(400) },
    };
  }
  const raw = { status: 'ok', templates };
  assert.ok(JSON.stringify(raw).length <= 12 * 1024, 'under the cap in characters');
  assert.ok(Buffer.byteLength(JSON.stringify(raw), 'utf8') > 12 * 1024, 'over the cap in bytes');
  assert.equal(sanitizeTemplateCatalog(raw).status, 'oversize');
  const one = { status: 'ok', templates: { r0: templates.r0 } };
  assert.equal(
    sanitizeTemplateCatalog(one).status,
    'ok',
    'non-ASCII text under the byte cap is fine',
  );
});

test('digests must be actual hex strings; arrays and objects that coerce are refused', async () => {
  const cat = await catalogOf();
  const hex = cat.templates[ROLE].digest;
  for (const field of ['digest', 'instructionsDigest', 'cronsDigest']) {
    for (const bad of [
      [hex],
      { toString: () => hex },
      { hex },
      1,
      'NOTHEX',
      hex.toUpperCase(),
      '',
    ]) {
      const raw = structuredClone({ status: 'ok', templates: cat.templates });
      raw.templates[ROLE][field] = bad;
      assert.equal(
        sanitizeTemplateCatalog(raw).status,
        'invalid',
        `${field} ${JSON.stringify(bad)}`,
      );
    }
  }
  // Explicit null fails closed for every digest field, including optional cronsDigest.
  for (const field of ['digest', 'instructionsDigest', 'cronsDigest']) {
    const raw = structuredClone({ status: 'ok', templates: cat.templates });
    raw.templates[ROLE][field] = null;
    assert.equal(sanitizeTemplateCatalog(raw).status, 'invalid', `${field} null`);
  }
  // Only a missing key is the legacy optional path.
  const legacy = structuredClone({ status: 'ok', templates: cat.templates });
  delete legacy.templates[ROLE].cronsDigest;
  assert.equal(sanitizeTemplateCatalog(legacy).status, 'ok');
  assert.equal('cronsDigest' in sanitizeTemplateCatalog(legacy).templates[ROLE], false);
});

test('accounting-shaped top-level crons: compact+sanitize carry digests; matching projected jobs are in sync', async () => {
  const cat = await catalogOfAccounting();
  assert.equal(cat.status, 'ok');
  const entry = cat.templates[ROLE];
  assert.match(entry.cronsDigest, /^[0-9a-f]{64}$/);
  assert.equal(entry.cronsDigest, cronsDigestOf(ACCOUNTING_CRONS));
  assert.equal('crons' in entry, false, 'full cron messages stay out of the compact catalog');
  const projected = projectedAccountingCrons('helper');
  const live = normalizeSpecialist({
    ...body({
      id: 'helper',
      description: entry.body.description,
      delegate: entry.body.delegate,
      skills: [...entry.body.skills, 'google-drive', 'google-docs'],
      dataAccess: ['workspace', 'gdrive'],
      canSpawn: ['engineering', 'reviewer'],
      crons: projected,
    }),
  });
  assert.equal(live.crons[0].deliver, false);
  const spec = { ...live, template: bindTemplate({ name: ROLE, version: '1.1.0' }, cat, 'now') };
  const d = computeTemplateDrift(spec, cat, ENT);
  assert.equal(d.fields.crons, 'match');
  assert.equal(d.status, 'in-sync');
});

test('cron drift: missing, extra, message, mode, schedule, timeout and deliver:true mismatch', async () => {
  const cat = await catalogOfAccounting();
  const binding = bindTemplate({ name: ROLE, version: '1.1.0' }, cat, 'now');
  const base = {
    ...body({
      description: cat.templates[ROLE].body.description,
      delegate: cat.templates[ROLE].body.delegate,
      skills: [...cat.templates[ROLE].body.skills, 'google-drive', 'google-docs'],
      dataAccess: ['workspace', 'gdrive'],
      canSpawn: ['engineering', 'reviewer'],
    }),
    extraTools: [],
    template: binding,
  };
  const match = computeTemplateDrift({ ...base, crons: projectedAccountingCrons() }, cat, ENT);
  assert.equal(match.fields.crons, 'match');

  const missing = projectedAccountingCrons().filter((j) => j.name !== 'health');
  assert.equal(
    computeTemplateDrift({ ...base, crons: missing }, cat, ENT).fields.crons,
    'mismatch',
  );

  const extra = [
    ...projectedAccountingCrons(),
    {
      name: 'bonus-job',
      every: '1d',
      tz: 'UTC',
      timeoutSeconds: 300,
      message: 'An extra standing job that the template never defined at all.',
      agent: 'helper',
      declarationKey: 'axle.specialist.helper.bonus-job',
      deliver: false,
      necessity: 'ops',
      description: 'x',
    },
  ];
  assert.equal(computeTemplateDrift({ ...base, crons: extra }, cat, ENT).fields.crons, 'mismatch');

  const message = projectedAccountingCrons().map((j) =>
    j.name === 'health' ? { ...j, message: `${j.message} edited.` } : j,
  );
  assert.equal(
    computeTemplateDrift({ ...base, crons: message }, cat, ENT).fields.crons,
    'mismatch',
  );

  const mode = projectedAccountingCrons().map((j) => {
    if (j.name !== 'health') return j;
    const { cron: _c, ...rest } = j;
    return { ...rest, every: '1d' };
  });
  assert.equal(
    computeTemplateDrift({ ...base, crons: mode }, cat, ENT).fields.crons,
    'mismatch',
    'cron vs every is a mode change',
  );

  const schedule = projectedAccountingCrons().map((j) =>
    j.name === 'health' ? { ...j, cron: '0 7 * * *' } : j,
  );
  assert.equal(
    computeTemplateDrift({ ...base, crons: schedule }, cat, ENT).fields.crons,
    'mismatch',
  );

  const timeout = projectedAccountingCrons().map((j) =>
    j.name === 'health' ? { ...j, timeoutSeconds: 600 } : j,
  );
  assert.equal(
    computeTemplateDrift({ ...base, crons: timeout }, cat, ENT).fields.crons,
    'mismatch',
  );

  const deliver = projectedAccountingCrons().map((j) =>
    j.name === 'health' ? { ...j, deliver: true } : j,
  );
  assert.equal(
    computeTemplateDrift({ ...base, crons: deliver }, cat, ENT).fields.crons,
    'mismatch',
  );

  for (const badDeliver of ['true', 'false', 1, 0, {}, []]) {
    const weird = projectedAccountingCrons().map((j) =>
      j.name === 'health' ? { ...j, deliver: badDeliver } : j,
    );
    assert.equal(
      computeTemplateDrift({ ...base, crons: weird }, cat, ENT).fields.crons,
      'mismatch',
      `deliver ${JSON.stringify(badDeliver)}`,
    );
  }

  const deliverAbsent = projectedAccountingCrons().map(({ deliver: _d, ...j }) => j);
  assert.equal(
    computeTemplateDrift({ ...base, crons: deliverAbsent }, cat, ENT).fields.crons,
    'match',
    'legacy absent deliver is false',
  );

  const spaced = projectedAccountingCrons().map((j) =>
    j.name === 'health' ? { ...j, cron: '0\t6  *\t*   *' } : j,
  );
  assert.equal(
    computeTemplateDrift({ ...base, crons: spaced }, cat, ENT).fields.crons,
    'match',
    'equivalent schedule whitespace matches',
  );
});

test('old catalog without cronsDigest keeps the legacy nonempty-mismatch behaviour', async () => {
  const cat = await catalogOfAccounting();
  const legacy = structuredClone(cat);
  delete legacy.templates[ROLE].cronsDigest;
  assert.equal(sanitizeTemplateCatalog(legacy).status, 'ok');
  const binding = bindTemplate({ name: ROLE, version: '1.1.0' }, legacy, 'now');
  const withJobs = {
    ...body({
      description: legacy.templates[ROLE].body.description,
      delegate: legacy.templates[ROLE].body.delegate,
      skills: [...legacy.templates[ROLE].body.skills, 'google-drive', 'google-docs'],
      canSpawn: ['engineering', 'reviewer'],
    }),
    extraTools: [],
    crons: projectedAccountingCrons(),
    template: binding,
  };
  assert.equal(
    computeTemplateDrift(withJobs, legacy, ENT).fields.crons,
    'mismatch',
    'must not false-match accounting jobs against old telemetry',
  );
  assert.equal(computeTemplateDrift({ ...withJobs, crons: [] }, legacy, ENT).fields.crons, 'match');
});

test('absent top-level crons digest the empty list so website-like templates require zero jobs', async () => {
  const cat = await catalogOf();
  assert.equal(cat.templates[ROLE].cronsDigest, cronsDigestOf([]));
  const binding = bindTemplate({ name: ROLE, version: '1.0.0' }, cat, 'now');
  const empty = { ...body(), extraTools: [], crons: [], template: binding };
  assert.equal(computeTemplateDrift(empty, cat, ENT).fields.crons, 'match');
  const nonempty = {
    ...empty,
    crons: [
      {
        name: 'digest',
        every: '1d',
        tz: 'UTC',
        timeoutSeconds: 300,
        message: 'Summarise yesterday and write it down.',
        deliver: false,
      },
    ],
  };
  assert.equal(computeTemplateDrift(nonempty, cat, ENT).fields.crons, 'mismatch');
  // A non-array must not coerce to [] and false-match an empty-cron template.
  assert.equal(
    computeTemplateDrift({ ...empty, crons: { name: 'digest' } }, cat, ENT).fields.crons,
    'mismatch',
  );
  assert.equal(
    computeTemplateDrift({ ...empty, crons: 'none' }, cat, ENT).fields.crons,
    'mismatch',
  );
});

test('normalizeTemplateCrons rejects deliver true and canonicalizes schedule whitespace', () => {
  assert.throws(() =>
    normalizeTemplateCrons([
      {
        name: 'job',
        every: '1d',
        message: 'Standing job message long enough here.',
        deliver: true,
      },
    ]),
  );
  assert.throws(() =>
    normalizeTemplateCrons([
      {
        name: 'job',
        every: '1d',
        message: 'Standing job message long enough here.',
        deliver: 'true',
      },
    ]),
  );
  const a = normalizeTemplateCrons([
    { name: 'job', cron: '0  6\t*\t*  *', message: 'Standing job message long enough here.' },
  ]);
  const b = normalizeTemplateCrons([
    { name: 'job', cron: '0 6 * * *', message: 'Standing job message long enough here.' },
  ]);
  assert.deepEqual(a, b);
  assert.equal(a[0].cron, '0 6 * * *');
  assert.equal(
    cronsDigestOf([
      { name: 'job', cron: '0\t6 *  * *', message: 'Standing job message long enough here.' },
    ]),
    cronsDigestOf([
      { name: 'job', cron: '0 6 * * *', message: 'Standing job message long enough here.' },
    ]),
  );
});

test('malformed, oversized and duplicate template crons fail the catalog closed', async () => {
  const badCases = {
    duplicate: [
      ...ACCOUNTING_CRONS,
      { ...ACCOUNTING_CRONS[0], message: `${ACCOUNTING_CRONS[0].message} copy` },
    ],
    six: [
      ...ACCOUNTING_CRONS,
      {
        name: 'extra-one',
        every: '1d',
        message: 'Fifth standing job still within the five-job specialist bound.',
      },
      {
        name: 'extra-two',
        every: '6h',
        message: 'A sixth job exceeds the five-job bound for specialists.',
      },
    ],
    bothModes: [
      {
        name: 'bad',
        cron: '0 6 * * *',
        every: '1d',
        message: 'Must not set cron and every together in one job.',
      },
    ],
    shortMessage: [{ name: 'bad', every: '1d', message: 'too short' }],
    badCron: [
      {
        name: 'bad',
        cron: 'not a cron',
        message: 'An invalid five-field expression must fail closed.',
      },
    ],
  };
  for (const [name, crons] of Object.entries(badCases)) {
    const scanned = await catalogOf('1.1.0', SOUL, accountingTemplateJson('1.1.0', { crons }));
    assert.equal(scanned.status, 'invalid', name);
    assert.deepEqual(scanned.templates, {});
  }
});

test('bank omission still reports narrower dataAccess drift even when crons match', async () => {
  const cat = await catalogOfAccounting();
  const ent = { ...ENT, dataAccess: ['workspace', 'gdrive', 'bank'] };
  const spec = {
    ...body({
      description: cat.templates[ROLE].body.description,
      delegate: cat.templates[ROLE].body.delegate,
      skills: [...cat.templates[ROLE].body.skills, 'google-drive', 'google-docs'],
      dataAccess: ['workspace', 'gdrive'],
      canSpawn: ['engineering', 'reviewer'],
      crons: projectedAccountingCrons(),
    }),
    extraTools: [],
    template: bindTemplate({ name: ROLE, version: '1.1.0' }, cat, 'now'),
  };
  const d = computeTemplateDrift(spec, cat, ent);
  assert.equal(d.fields.crons, 'match');
  assert.equal(d.fields.dataAccess.status, 'narrower');
  assert.deepEqual(d.fields.dataAccess.missing, ['bank']);
  assert.equal(d.status, 'drift');
});

test('tenant persona catalog reporting stays untrusted with cronsDigest present', async () => {
  const cat = await catalogOfAccounting();
  assert.equal(sanitizeTemplateCatalog(cat, MAIN).status, 'untrusted');
  assert.deepEqual(sanitizeTemplateCatalog(cat, MAIN).templates, {});
  assert.equal(sanitizeTemplateCatalog(cat, SIDECAR).status, 'ok');
});

// Template binding together with a chat channel binding (runtime-specialists D10).
const CHAT_ENT = { ...ENT, chatProviders: ['msteams'], reservedChannels: [] };
const CHANNEL = { provider: 'msteams', id: '19:c0ffee0000@thread.tacv2', label: '#example' };
const CHANNEL_ASK = {
  channel: CHANNEL,
  channelRequestedBy: 'the owner asked for the seat to answer in that channel',
};

function chatHarness(catalogRef) {
  const repo = new MemorySpecialistRepo();
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async create(slug, b) {
      this.created.push({ slug, b });
      return { id: 'd' };
    },
  };
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement: async () => CHAT_ENT,
    templates: async () => catalogRef.current,
    now: () => new Date('2026-11-03T00:00:00.000Z'),
  });
  return { repo, audit, api };
}

test('a pending channel binding plus a template: approval re-checks the template, and the template never skips channel approval', async () => {
  const ref = { current: await catalogOf() };
  const { api, repo, audit } = chatHarness(ref);
  const created = await api.create(
    'acme',
    { ...body(), ...CHANNEL_ASK, template: { name: ROLE, version: '1.0.0' } },
    MAIN,
  );
  assert.equal(
    created.status,
    'pending',
    'a channel still needs the admin even with a valid template',
  );
  assert.equal(created.approval, 'spoke-admin');
  assert.ok(created.reasons.some((r) => /channel/.test(r)));
  assert.equal(created.proposal.template.version, '1.0.0');
  assert.equal(created.proposal.channel.id, CHANNEL.id);
  const pendingAudit = audit.events.at(-1);
  assert.equal(pendingAudit.event, 'specialist.pending');
  assert.equal(pendingAudit.data.template.version, '1.0.0');
  assert.equal(pendingAudit.data.channel.id, CHANNEL.id);
  await assert.rejects(
    api.decide('acme', 'helper', { decision: 'approve' }, MAIN),
    (e) => e.status === 403,
    'main cannot approve its own channel',
  );
  ref.current = await catalogOf('1.1.0');
  await assert.rejects(
    api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN),
    (e) => e.status === 409,
  );
  const still = await repo.get('acme', 'helper');
  assert.equal(
    still.status,
    'pending',
    'a refused re-check leaves the proposal waiting and the channel unbound',
  );
  assert.ok(still.proposal.channel);
  ref.current = await catalogOf();
  const approved = await api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.status, 'active');
  assert.equal(approved.spec.channel.id, CHANNEL.id);
  assert.equal(approved.spec.template.version, '1.0.0');
  assert.equal(approved.templateDrift.status, 'in-sync');
  assert.equal(audit.events.at(-1).data.template.version, '1.0.0');
  assert.equal(audit.events.at(-1).data.channel.id, CHANNEL.id);
});

test('adding a channel to a templated live seat stays a proposal; the carried binding is not re-checked, a new one in the same update is', async () => {
  const ref = { current: await catalogOf() };
  const { api } = chatHarness(ref);
  await api.create('acme', { ...body(), template: { name: ROLE, version: '1.0.0' } }, MAIN);
  ref.current = await catalogOf('1.1.0');
  await assert.rejects(
    api.update(
      'acme',
      'helper',
      { ...CHANNEL_ASK, template: { name: ROLE, version: '1.0.0' } },
      MAIN,
    ),
    (e) => e.status === 409,
    'a stale template in a channel update is refused, nothing stored',
  );
  const proposed = await api.update('acme', 'helper', CHANNEL_ASK, MAIN);
  assert.equal(proposed.status, 'active');
  assert.equal(proposed.spec.channel, null, 'live seat keeps no channel until approval');
  assert.equal(proposed.proposal.channel.id, CHANNEL.id);
  assert.equal(proposed.proposal.template.version, '1.0.0');
  assert.equal(proposed.proposalTemplateDrift.fields.version, 'mismatch');
  const approved = await api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.spec.channel.id, CHANNEL.id);
  assert.equal(
    approved.templateDrift.status,
    'drift',
    'the pack bump shows as drift, not as a blocked channel approval',
  );
});

test('a legacy unbound seat still takes a channel through the normal proposal', async () => {
  const ref = { current: { status: 'unreported', templates: {} } };
  const { api } = chatHarness(ref);
  await api.create('acme', body(), MAIN);
  const proposed = await api.update('acme', 'helper', CHANNEL_ASK, MAIN);
  assert.equal(proposed.proposal.channel.id, CHANNEL.id);
  assert.deepEqual(proposed.proposalTemplateDrift, { status: 'unbound' });
  const approved = await api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.spec.channel.id, CHANNEL.id);
  assert.equal(approved.spec.template, undefined);
});
