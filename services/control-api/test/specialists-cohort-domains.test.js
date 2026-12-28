import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DATA_DOMAINS as SIDECAR_DATA_DOMAINS,
  projectEntry as sidecarProjectEntry,
  toolsFor as sidecarToolsFor,
} from '../../sidecar/src/specialists.js';
import { scanTemplates } from '../../sidecar/src/templates.js';
import { parseYaml } from '../src/miniyaml.js';
import { computeTemplateDrift, sanitizeTemplateCatalog } from '../src/specialist-templates.js';
import {
  DATA_ACCESS,
  DATA_DOMAINS,
  MemorySpecialistRepo,
  normalizeSpecialist,
  projectEntry,
  projectionEffect,
  readSpokeEntitlement,
  Specialists,
  toolsFor,
} from '../src/specialists.js';
import { FakeAudit } from './fakes.js';

const MAIN = { kind: 'tenant', slug: 'example', persona: 'main' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:example',
  email: 'admin@example.test',
  client: 'pulse',
};

const FULL_ENT = {
  siteModuleEnabled: true,
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: [
    'workspace',
    'sharepoint',
    'gdrive',
    'books',
    'bank',
    'crm',
    'gmail',
    'gcal',
    'outlook',
  ],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'sharepoint',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
};

function makeBody(over = {}) {
  return {
    id: 'mail',
    name: 'Mail & Calendar',
    description: 'Send email and calendar requests. Do not send Drive or CRM work.',
    delegate: 'Send one complete mail or scheduling task per round.',
    requestedBy: 'Owner requested a dedicated mail specialist',
    instructions: 'Handle mailbox searches, calendar lookups, and unsent drafts carefully.',
    skills: [],
    dataAccess: ['workspace', 'gmail', 'gcal'],
    modelTier: 'plan',
    canSpawn: [],
    ...over,
  };
}

function harness(ent = FULL_ENT, catalog = { status: 'absent', templates: {} }) {
  const repo = new MemorySpecialistRepo();
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async create(...args) {
      this.created.push(args);
    },
  };
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement: async () => ent,
    templates: async () => catalog,
  });
  return { api, repo, audit, directives };
}

test('DATA_DOMAINS is frozen, matches DATA_ACCESS, and stays identical between control-api and sidecar', () => {
  assert.ok(DATA_DOMAINS && typeof DATA_DOMAINS === 'object');
  assert.ok(Object.isFrozen(DATA_DOMAINS));
  assert.deepEqual(DATA_ACCESS, Object.keys(DATA_DOMAINS));
  assert.deepEqual(DATA_DOMAINS, SIDECAR_DATA_DOMAINS);
  for (const domain of Object.values(DATA_DOMAINS)) {
    assert.ok(Object.isFrozen(domain));
    assert.ok(['none', 'exclusive-write', 'exclusive-all'].includes(domain.exclusivity));
  }
});

test('DATA_DOMAINS matches all five hub MCP manifests with zero drift', async () => {
  const readManifest = async (server) => {
    const manifest = parseYaml(
      await readFile(new URL(`../../mcp/${server}/tools.yaml`, import.meta.url), 'utf8'),
    );
    return manifest.spec.tools.map((t) => t.name).sort();
  };

  assert.deepEqual(
    [
      ...DATA_DOMAINS.books.readTools,
      ...DATA_DOMAINS.books.writeTools,
      ...DATA_DOMAINS.books.deleteTools,
    ].sort(),
    await readManifest('akaunting'),
  );
  assert.deepEqual([...DATA_DOMAINS.bank.readTools].sort(), await readManifest('mercury'));
  assert.deepEqual(
    [
      ...DATA_DOMAINS.crm.readTools,
      ...DATA_DOMAINS.crm.writeTools,
      ...DATA_DOMAINS.crm.deleteTools,
    ].sort(),
    await readManifest('crm'),
  );
  assert.deepEqual(
    [
      ...DATA_DOMAINS.outlook.readTools,
      ...DATA_DOMAINS.outlook.writeTools,
      ...DATA_DOMAINS.outlook.deniedTools,
    ].sort(),
    await readManifest('outlook'),
  );

  // gmail + gcal share services/mcp/gmail/tools.yaml; gmail_delete_draft lands in SC01; gmail_send stays denied for runtime specialists.
  const gmailManifest = await readManifest('gmail');
  const expectedGmail = [
    ...DATA_DOMAINS.gmail.readTools,
    ...DATA_DOMAINS.gmail.writeTools,
    ...DATA_DOMAINS.gmail.deniedTools,
    ...DATA_DOMAINS.gcal.readTools,
    ...(gmailManifest.includes('gmail_delete_draft') ? DATA_DOMAINS.gmail.deleteTools : []),
  ].sort();
  assert.deepEqual(expectedGmail, gmailManifest);
  assert.deepEqual([...DATA_DOMAINS.gmail.deleteTools], ['gmail_delete_draft']);
});

test('readSpokeEntitlement discovers crm, gmail, gcal, and outlook from spoke and hub configs', () => {
  const spoke = `mcp:
  servers:
    crm: {}
    gmail: {}
    outlook: {}
`;
  assert.deepEqual(readSpokeEntitlement(spoke).dataAccess, [
    'workspace',
    'crm',
    'gmail',
    'gcal',
    'outlook',
  ]);
  const hubText = `governedGateway:
  tenants:
    example:
      servers:
        - crm
        - gmail
        - outlook
`;
  assert.deepEqual(readSpokeEntitlement('', {}, { slug: 'example', hubText }).dataAccess, [
    'workspace',
    'crm',
    'gmail',
    'gcal',
    'outlook',
  ]);
  assert.deepEqual(readSpokeEntitlement('', {}, { slug: 'other', hubText }).dataAccess, [
    'workspace',
  ]);
});

test('ensureSiteSeat intersects template.defaultDataAccess with entitlement and never leaks books or bank', async () => {
  const root = mkdtempSync(join(tmpdir(), 'axle-site-f2-'));
  try {
    const dir = join(root, 'runtime-specialists', 'templates', 'website');
    mkdirSync(dir, { recursive: true });
    const agents = '# Website\n\nBuild and preview site edits in the workspace.\n';
    const soul = '## Voice\n\nClear and concise.\n';
    const instructions = `${agents.trimEnd()}\n\n${soul}`;
    writeFileSync(
      join(dir, 'template.json'),
      JSON.stringify({
        role: 'website',
        version: '2.0.0',
        defaults: { id: 'website', name: 'Website' },
        defaultDataAccess: ['workspace', 'sharepoint', 'gdrive'],
        laneContract: {
          owns: 'Website pages, copy, assets, and preview builds.',
          doesNotOwn: 'Production publishing, accounting, banking, or email.',
          handoffRule: 'Delegate website edits and preview reviews as a single batch.',
          toolPosture: 'workspace and connected documents; no books, bank, or mail.',
        },
        body: {
          description: 'Send website edits and previews. Do not send publishing or finance.',
          delegate: 'Send one complete website change batch per round.',
          modelTier: 'plan',
          skills: ['website-module'],
          canSpawn: ['engineering'],
        },
        documentSkills: { sharepoint: ['sharepoint-client'], gdrive: ['google-drive'] },
      }),
    );
    writeFileSync(join(dir, 'AGENTS.md'), agents);
    writeFileSync(join(dir, 'SOUL.md'), soul);
    const catalog = sanitizeTemplateCatalog(await scanTemplates(root));
    assert.equal(catalog.status, 'ok');
    assert.deepEqual(catalog.templates.website.defaultDataAccess, [
      'workspace',
      'sharepoint',
      'gdrive',
    ]);

    const ent = {
      ...FULL_ENT,
      dataAccess: ['workspace', 'sharepoint', 'books', 'bank', 'crm', 'gmail', 'gcal', 'outlook'],
    };
    const { api, repo } = harness(ent, catalog);
    const res = await api.ensureSiteSeat('example', { instructions }, MAIN);
    assert.deepEqual(res, { id: 'website', status: 'active', created: true });
    const row = await repo.get('example', 'website');
    assert.deepEqual(row.spec.dataAccess, ['workspace', 'sharepoint']);
    assert.deepEqual(row.spec.skills, ['website-module', 'sharepoint-client']);

    // Drift against a spoke with books/bank is in-sync (not narrower) because defaultDataAccess scopes expected grants.
    const drift = computeTemplateDrift(row.spec, catalog, ent);
    assert.equal(drift.status, 'in-sync');
    assert.equal(drift.fields.dataAccess.status, 'match');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exclusive-domain conflict returns 409, audits specialist.conflict, and releases on retire', async () => {
  const { api, audit } = harness();
  await api.create(
    'example',
    makeBody({
      id: 'mail',
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    }),
    MAIN,
  );

  // Second active seat claiming the same exclusive-write domain -> 409
  await assert.rejects(
    () =>
      api.create(
        'example',
        makeBody({
          id: 'mail-two',
          dataAccess: ['workspace', 'gmail'],
          exclusiveDomains: ['gmail'],
        }),
        MAIN,
      ),
    (e) => e.status === 409 && /gmail/.test(e.message) && /mail/.test(e.message),
  );
  const conflictEvent = audit.events.find((e) => e.event === 'specialist.conflict');
  assert.ok(conflictEvent, 'conflict must emit specialist.conflict audit event');
  assert.equal(conflictEvent.subject, 'mail-two');
  assert.deepEqual(conflictEvent.data.exclusiveDomains, ['gmail']);

  // Second active seat trying to claim exclusive-all domain (bank) -> 409
  await api.create(
    'example',
    makeBody({
      id: 'accounting',
      name: 'Accounting',
      dataAccess: ['workspace', 'bank'],
      exclusiveDomains: ['bank'],
    }),
    MAIN,
  );
  await assert.rejects(
    () =>
      api.create(
        'example',
        makeBody({
          id: 'treasury',
          name: 'Treasury',
          dataAccess: ['workspace', 'bank'],
          exclusiveDomains: ['bank'],
        }),
        MAIN,
      ),
    (e) => e.status === 409 && /bank/.test(e.message) && /accounting/.test(e.message),
  );

  // Active roster serialization exposes claimedDomains for governed-gateway (SC07)
  const activeRoster = await api.list('example', { status: 'active' });
  const mailRow = activeRoster.specialists.find((s) => s.id === 'mail');
  assert.deepEqual(mailRow.claimedDomains, [
    { domain: 'gmail', server: 'gmail', exclusivity: 'exclusive-write', draftDeletes: false },
  ]);

  // Retiring the owner releases the claim cleanly
  await api.retire('example', 'mail', MAIN);
  assert.deepEqual((await api.get('example', 'mail')).claimedDomains, []);
  const createdAfterRetire = await api.create(
    'example',
    makeBody({
      id: 'mail-two',
      dataAccess: ['workspace', 'gmail'],
      exclusiveDomains: ['gmail'],
    }),
    MAIN,
  );
  assert.equal(createdAfterRetire.status, 'active');

  // Updating another active seat to claim an already-claimed domain -> 409
  await api.create(
    'example',
    makeBody({
      id: 'helper',
      name: 'Helper',
      dataAccess: ['workspace'],
    }),
    MAIN,
  );
  await assert.rejects(
    () =>
      api.update(
        'example',
        'helper',
        { dataAccess: ['workspace', 'gmail'], exclusiveDomains: ['gmail'] },
        MAIN,
      ),
    (e) => e.status === 409 && /mail-two/.test(e.message),
  );

  // Removing a claimed domain from dataAccess without releasing exclusiveDomains -> 400; releasing lets another seat claim it
  await assert.rejects(
    () => api.update('example', 'mail-two', { dataAccess: ['workspace'] }, MAIN),
    (e) => e.status === 400 && /exclusiveDomains/.test(e.message),
  );
  await api.update(
    'example',
    'mail-two',
    { dataAccess: ['workspace'], exclusiveDomains: [] },
    MAIN,
  );

  // Pending proposal claiming a domain gets 409 at decide() if another seat claimed it first
  const pendingClaim = await api.create(
    'example',
    makeBody({
      id: 'mail-pending',
      dataAccess: ['workspace', 'gmail'],
      exclusiveDomains: ['gmail'],
      gmailDraftDeletes: true,
    }),
    MAIN,
  );
  assert.equal(pendingClaim.status, 'pending');
  await api.update(
    'example',
    'helper',
    { dataAccess: ['workspace', 'gmail'], exclusiveDomains: ['gmail'] },
    MAIN,
  );
  await assert.rejects(
    () => api.decide('example', 'mail-pending', { decision: 'approve' }, SPOKE_ADMIN),
    (e) => e.status === 409 && /helper/.test(e.message),
  );
});

test('exclusive-write allows non-owner read extraTools while blocking write/wildcard extraTools; exclusive-all blocks all', async () => {
  const { api } = harness();
  await api.create(
    'example',
    makeBody({
      id: 'mail',
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    }),
    MAIN,
  );
  await api.create(
    'example',
    makeBody({
      id: 'sales',
      name: 'Sales',
      dataAccess: ['workspace', 'crm'],
      exclusiveDomains: ['crm'],
    }),
    MAIN,
  );
  await api.create(
    'example',
    makeBody({
      id: 'accounting',
      name: 'Accounting',
      dataAccess: ['workspace', 'bank'],
      exclusiveDomains: ['bank'],
    }),
    MAIN,
  );

  // Non-owner read-only extraTools on exclusive-write domains (gmail, crm) -> pending approval (NOT 409)
  const triage = await api.create(
    'example',
    makeBody({
      id: 'triage',
      name: 'Triage',
      dataAccess: ['workspace', 'crm'],
      extraTools: ['gmail/gmail_search', 'gmail/gcal_list_events', 'crm/crm_query_records'],
    }),
    MAIN,
  );
  assert.equal(triage.status, 'pending');
  assert.equal(triage.approval, 'spoke-admin');

  // Non-owner write/delete/wildcard extraTools on exclusive-write domain -> 409
  for (const badTool of [
    'gmail/gmail_create_draft',
    'gmail/gmail_delete_draft',
    'gmail/*',
    'gmail-mail/*',
    'crm/crm_create_record',
    'crm/*',
  ]) {
    await assert.rejects(
      () =>
        api.create(
          'example',
          makeBody({
            id: 'rogue',
            name: 'Rogue',
            dataAccess: ['workspace'],
            extraTools: [badTool],
          }),
          MAIN,
        ),
      (e) => e.status === 409,
      `expected 409 for non-owner extraTools ${badTool}`,
    );
  }

  // Non-owner write-default dataAccess on exclusive-write domain (gmail) -> 409
  await assert.rejects(
    () =>
      api.create(
        'example',
        makeBody({
          id: 'rogue-mail',
          name: 'Rogue Mail',
          dataAccess: ['workspace', 'gmail'],
        }),
        MAIN,
      ),
    (e) => e.status === 409 && /gmail/.test(e.message),
  );

  // Non-owner read OR wildcard extraTools on exclusive-all domain (bank) -> 409
  for (const badTool of ['mercury/mercury_status', 'mercury/*']) {
    await assert.rejects(
      () =>
        api.create(
          'example',
          makeBody({
            id: 'rogue-bank',
            name: 'Rogue Bank',
            dataAccess: ['workspace'],
            extraTools: [badTool],
          }),
          MAIN,
        ),
      (e) => e.status === 409 && /bank/.test(e.message),
    );
  }
});

test('exclusiveDomains validation rejects unknown, non-exclusive, or ungranted domains with 400', () => {
  assert.deepEqual(normalizeSpecialist(makeBody()).exclusiveDomains, []);
  for (const bad of [
    'gmail',
    ['unknown'],
    ['workspace'],
    ['sharepoint'],
    ['gcal'],
    ['outlook'], // not in dataAccess ['workspace', 'gmail', 'gcal']
  ]) {
    assert.throws(
      () => normalizeSpecialist(makeBody({ exclusiveDomains: bad })),
      (e) => e.status === 400,
      `expected 400 for exclusiveDomains=${JSON.stringify(bad)}`,
    );
  }
});

test('spec.gmailDraftDeletes defaults false, requires admin approval, blocks extraTools bypasses, and persists', async () => {
  assert.equal(normalizeSpecialist(makeBody()).gmailDraftDeletes, false);
  for (const bad of [null, 0, 1, 'true', {}, []]) {
    assert.throws(
      () => normalizeSpecialist(makeBody({ gmailDraftDeletes: bad })),
      (e) => e.status === 400 && /gmailDraftDeletes/.test(e.message),
    );
  }

  // Default false omits gmail_delete_draft and blocks extraTools bypasses
  const baseSpec = normalizeSpecialist(
    makeBody({
      extraTools: [
        'gmail/gmail_delete_draft',
        'gmail-mail/gmail_delete_draft',
        'gmail/*',
        'gmail-mail/*',
      ],
    }),
  );
  const baseAllow = toolsFor(baseSpec);
  assert.ok(!baseAllow.some((t) => t.includes('gmail_delete_draft')));
  assert.ok(!baseAllow.some((t) => t === 'gmail/*' || t === 'gmail-mail/*'));
  assert.ok(baseAllow.includes('gmail-mail__gmail_search'));
  assert.ok(baseAllow.includes('gmail-mail__gmail_create_draft'));
  assert.ok(baseAllow.includes('gmail-mail__gcal_list_events'));
  assert.deepEqual(baseAllow, sidecarToolsFor(baseSpec));

  // Enabling gmailDraftDeletes without gmail in dataAccess -> 400
  const { api, repo, audit } = harness();
  await assert.rejects(
    () =>
      api.create(
        'example',
        makeBody({ id: 'nomail', dataAccess: ['workspace'], gmailDraftDeletes: true }),
        MAIN,
      ),
    (e) => e.status === 400 && /gmailDraftDeletes/.test(e.message),
  );

  // Enabling gmailDraftDeletes on create requires spoke-admin approval
  const pending = await api.create('example', makeBody({ gmailDraftDeletes: true }), MAIN);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.approval, 'spoke-admin');
  assert.ok(pending.reasons.some((r) => /gmail_delete_draft/.test(r)));

  const approved = await api.decide('example', 'mail', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.status, 'active');
  assert.equal(approved.spec.gmailDraftDeletes, true);
  assert.ok(toolsFor(approved.spec).includes('gmail-mail__gmail_delete_draft'));
  assert.deepEqual(toolsFor(approved.spec), sidecarToolsFor(approved.spec));
  assert.ok(
    audit.events.some(
      (e) => e.event === 'specialist.approved' && e.data.gmailDraftDeletes === true,
    ),
  );

  // Unrelated update on an already-approved seat does not re-trigger approval
  const renamed = await api.update('example', 'mail', { name: 'Inbox Specialist' }, MAIN);
  assert.equal(renamed.status, 'active');
  assert.equal(renamed.approval, 'applied');
  assert.equal((await repo.get('example', 'mail')).spec.gmailDraftDeletes, true);
});

test('Outlook projection grants exactly 14 ADR-020 read+draft tools and denies the 5 excluded tools', () => {
  const spec = normalizeSpecialist(
    makeBody({
      id: 'outlook-mail',
      dataAccess: ['workspace', 'outlook'],
      extraTools: [
        'outlook/outlook_send_mail',
        'outlook/outlook_cancel_event',
        'outlook/outlook_save_attachment_to_sharepoint',
        'outlook/outlook_create_event',
        'outlook/outlook_update_event',
        'outlook/*',
        'outlook-outlook-mail/*',
      ],
    }),
  );
  const allow = toolsFor(spec);
  const outlookTools = allow.filter((t) => t.startsWith('outlook-outlook-mail__'));
  assert.equal(outlookTools.length, 14);
  for (const denied of DATA_DOMAINS.outlook.deniedTools) {
    assert.ok(!allow.some((t) => t.includes(denied)), `must not project ${denied}`);
  }
  assert.ok(!allow.some((t) => t === 'outlook/*' || t === 'outlook-outlook-mail/*'));
  assert.deepEqual(allow, sidecarToolsFor(spec));

  const entry = projectEntry(spec);
  for (const denied of DATA_DOMAINS.outlook.deniedTools) {
    assert.ok(entry.tools.deny.includes(`outlook__${denied}`), `deny base ${denied}`);
    assert.ok(
      entry.tools.deny.includes(`outlook-outlook-mail__${denied}`),
      `deny per-seat ${denied}`,
    );
  }
  assert.deepEqual(entry, sidecarProjectEntry(spec));
  assert.equal(projectionEffect(spec).usableAfter, 'restart');
});

test('template.json validates optional defaultDataAccess, exclusiveDomains, and laneContract fail-closed', async () => {
  const makeCatalog = async (over) => {
    const root = mkdtempSync(join(tmpdir(), 'axle-tpl-v2-'));
    try {
      const dir = join(root, 'runtime-specialists', 'templates', 'mail');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'template.json'),
        JSON.stringify({
          role: 'mail',
          version: '1.0.0',
          defaults: { id: 'mail', name: 'Mail' },
          body: {
            description: 'Send mail tasks. Do not send Drive tasks.',
            delegate: 'Send one complete mail request per round.',
            modelTier: 'plan',
            skills: ['recall'],
            canSpawn: [],
          },
          ...over,
        }),
      );
      writeFileSync(join(dir, 'AGENTS.md'), '# Mail\n\nHandle email and calendar safely.\n');
      writeFileSync(join(dir, 'SOUL.md'), '## Voice\n\nConcise.\n');
      const scanned = await scanTemplates(root);
      const sanitized = sanitizeTemplateCatalog(scanned);
      return { scanned, sanitized };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const valid = await makeCatalog({
    defaultDataAccess: ['workspace', 'gmail', 'gcal'],
    exclusiveDomains: ['gmail'],
    laneContract: {
      owns: 'Email triage, calendar availability, and unsent reply drafts.',
      doesNotOwn: 'Sending email, Google Drive edits, CRM writes, or bookkeeping.',
      handoffRule: 'Delegate mail/calendar work with thread context and recipient constraints.',
      toolPosture: 'gmail + gcal read and draft-only; exclusive-write on gmail.',
    },
  });
  assert.equal(valid.scanned.status, 'ok');
  assert.equal(valid.sanitized.status, 'ok');
  assert.deepEqual(valid.sanitized.templates.mail.defaultDataAccess, [
    'workspace',
    'gmail',
    'gcal',
  ]);
  assert.deepEqual(valid.sanitized.templates.mail.exclusiveDomains, ['gmail']);
  assert.equal(
    valid.sanitized.templates.mail.laneContract.owns,
    'Email triage, calendar availability, and unsent reply drafts.',
  );

  for (const bad of [
    { defaultDataAccess: [] },
    { defaultDataAccess: ['not-a-domain'] },
    { exclusiveDomains: ['sharepoint'] },
    { defaultDataAccess: ['workspace', 'gcal'], exclusiveDomains: ['gmail'] },
    { laneContract: { owns: 'only one key' } },
    {
      laneContract: {
        owns: 'a',
        doesNotOwn: 'b',
        handoffRule: 'c',
        toolPosture: 'd',
        extraKey: 'nope',
      },
    },
    { laneContract: { owns: '', doesNotOwn: 'b', handoffRule: 'c', toolPosture: 'd' } },
  ]) {
    const res = await makeCatalog(bad);
    assert.equal(res.scanned.status, 'invalid', `sidecar should reject ${JSON.stringify(bad)}`);
    assert.equal(
      res.sanitized.status,
      'invalid',
      `control-api should reject ${JSON.stringify(bad)}`,
    );
  }
});

test('toolsFor rewrites owned-server extraTools to persona client, excludes crm deletes/wildcards, and projects crm-module tools', () => {
  const crmSpec = normalizeSpecialist(
    makeBody({
      id: 'crm',
      dataAccess: ['workspace', 'crm'],
      skills: ['crm-module'],
      extraTools: [
        'crm/crm_create_record',
        'crm/crm_update_record',
        'crm/crm_create_note',
        'crm/crm_create_task',
        'crm/crm_delete_record',
        'crm/*',
        'crm-crm/*',
        'gmail/gmail_search',
      ],
    }),
  );
  const crmAllow = toolsFor(crmSpec);
  for (const writeTool of DATA_DOMAINS.crm.writeTools) {
    assert.ok(crmAllow.includes(`crm-crm__${writeTool}`), `expected persona-prefixed ${writeTool}`);
    assert.ok(
      !crmAllow.includes(`crm/${writeTool}`),
      `must not emit bare base-client crm/${writeTool}`,
    );
  }
  assert.ok(!crmAllow.some((t) => t.includes('crm_delete_record')));
  assert.ok(!crmAllow.includes('crm/*'));
  assert.ok(!crmAllow.includes('crm-crm/*'));
  assert.ok(!crmAllow.includes('crm-crm__*'));
  assert.ok(crmAllow.includes('gmail/gmail_search'));
  assert.ok(crmAllow.includes('edit'));
  assert.ok(crmAllow.includes('ls'));
  assert.ok(!crmAllow.includes('view_image'));
  assert.deepEqual(crmAllow, sidecarToolsFor(crmSpec));

  const siblingSpec = normalizeSpecialist(
    makeBody({
      id: 'sales',
      dataAccess: ['workspace'],
      extraTools: ['crm/crm_query_records'],
    }),
  );
  const siblingAllow = toolsFor(siblingSpec);
  assert.ok(siblingAllow.includes('crm/crm_query_records'));
  assert.ok(!siblingAllow.includes('crm-sales__crm_query_records'));
  assert.deepEqual(siblingAllow, sidecarToolsFor(siblingSpec));
});
