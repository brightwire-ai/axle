import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseYaml } from '../../control-api/src/miniyaml.js';
import {
  AKAUNTING_TOOLS,
  BOOKS_MODULE_TOOLS,
  MERCURY_TOOLS,
  toolsFor,
} from '../src/specialists.js';

const spec = {
  id: 'accounting',
  dataAccess: ['workspace', 'books', 'bank'],
  skills: ['books-module'],
  extraTools: [],
};

test('Books and bank frozen grants match the complete manifests', async () => {
  for (const [server, tools] of [
    ['akaunting', AKAUNTING_TOOLS],
    ['mercury', MERCURY_TOOLS],
  ]) {
    const manifest = parseYaml(
      await readFile(new URL(`../../mcp/${server}/tools.yaml`, import.meta.url), 'utf8'),
    );
    assert.deepEqual([...tools].sort(), manifest.spec.tools.map((t) => t.name).sort());
    assert.ok(Object.isFrozen(tools));
    assert.equal(tools.length, new Set(tools).size);
  }
});

test('Books and bank project every manifest tool explicitly, including all deletes and file tools', () => {
  const allow = toolsFor(spec);
  for (const tool of AKAUNTING_TOOLS) assert.ok(allow.includes(`akaunting-accounting__${tool}`));
  for (const tool of MERCURY_TOOLS) assert.ok(allow.includes(`mercury-accounting__${tool}`));
  assert.equal(
    allow.filter((t) => t.startsWith('akaunting-accounting__')).length,
    AKAUNTING_TOOLS.length,
  );
  assert.equal(allow.filter((t) => t.includes('__akaunting_delete_')).length, 7);
  for (const tool of BOOKS_MODULE_TOOLS) assert.ok(allow.includes(tool));
  assert.ok(!allow.some((t) => /sign/i.test(t)));
});

test('Books delete opt-out removes exactly deletes and blocks explicit and wildcard extraTools bypasses', () => {
  const expected = toolsFor(spec).filter((t) => !t.includes('__akaunting_delete_'));
  assert.deepEqual(toolsFor({ ...spec, booksDeletes: false }), expected);
  assert.deepEqual(
    toolsFor({
      ...spec,
      booksDeletes: false,
      extraTools: [
        'akaunting/*',
        'akaunting-accounting/*',
        'akaunting-accounting/akaunting_delete_contact',
        ...AKAUNTING_TOOLS.filter((t) => t.startsWith('akaunting_delete_')).map(
          (t) => `akaunting/${t}`,
        ),
      ],
    }),
    expected,
  );
  const withoutBooks = {
    ...spec,
    dataAccess: ['bank'],
    extraTools: ['akaunting/akaunting_delete_invoice'],
  };
  assert.deepEqual(toolsFor({ ...withoutBooks, booksDeletes: false }), toolsFor(withoutBooks));
});

test('bank-only spec grants every Mercury tool and no Akaunting tool', () => {
  const allow = toolsFor({ ...spec, dataAccess: ['bank'] });
  assert.deepEqual(
    allow.filter((t) => t.startsWith('mercury-')),
    MERCURY_TOOLS.map((t) => `mercury-accounting__${t}`).sort(),
  );
  assert.ok(!allow.some((t) => t.startsWith('akaunting')));
});

import { toolsFor as sidecarToolsFor } from '../../sidecar/src/specialists.js';
import {
  MemorySpecialistRepo,
  normalizeSpecialist,
  projectionEffect,
  readSpokeEntitlement,
  Specialists,
} from '../src/specialists.js';
import { FakeAudit } from './fakes.js';

const body = {
  ...spec,
  name: 'Accounting',
  description: 'Send bookkeeping. Do not send legal work.',
  delegate: 'Send bookkeeping.',
  requestedBy: 'User request',
  instructions: 'Review the books and record evidence before making changes.',
};
const entitlement = {
  packSeats: ['main'],
  backplane: [],
  dataAccess: ['workspace', 'books', 'bank'],
  maxPersonas: 8,
  selfServiceSpendUsd: 50,
  spendCeilingUsd: 50,
};
const principal = { kind: 'tenant', slug: 'example', persona: 'main' };
function harness(ent = entitlement) {
  const repo = new MemorySpecialistRepo(),
    audit = new FakeAudit();
  const directives = {
    created: [],
    async create(...args) {
      this.created.push(args);
    },
  };
  const api = new Specialists({ repo, audit, directives, entitlement: async () => ent });
  return { api, repo, audit, directives };
}

test('control-api and sidecar toolsFor stay identical for Books/bank and opt-out', () => {
  for (const booksDeletes of [true, false, undefined]) {
    const value = {
      ...spec,
      booksDeletes,
      extraTools: ['akaunting/*', 'akaunting/akaunting_delete_contact', 'mercury/mercury_status'],
    };
    assert.deepEqual(toolsFor(value), sidecarToolsFor(value));
  }
});

test('Books requires an enabled module and server; bank requires its server, never a document provider', () => {
  const spoke = 'mcp:\n  servers:\n    akaunting: {}\n    mercury: {}\n';
  const modulesText = 'modules: [{name: akaunting, enabled: true}]';
  assert.deepEqual(
    readSpokeEntitlement(spoke, {}, { modulesText }).dataAccess,
    entitlement.dataAccess,
  );
  assert.deepEqual(readSpokeEntitlement(spoke).dataAccess, ['workspace', 'bank']);
  assert.deepEqual(readSpokeEntitlement('', {}, { modulesText }).dataAccess, ['workspace']);
  for (const modules of [
    'modules: [{name: books, enabled: true}]',
    'modules: {akaunting: {enabled: true}}',
    'modules: {books: {enabled: true}}',
  ]) {
    assert.deepEqual(
      readSpokeEntitlement(spoke, {}, { modulesText: modules }).dataAccess,
      entitlement.dataAccess,
    );
  }
  for (const modules of [
    'modules: [{name: akaunting, enabled: false}]',
    'modules: {books: {enabled: true, state: uninstall}}',
    'modules: [',
  ]) {
    assert.deepEqual(readSpokeEntitlement(spoke, {}, { modulesText: modules }).dataAccess, [
      'workspace',
      'bank',
    ]);
  }
  const hubText =
    'governedGateway:\n  tenants:\n    example:\n      servers:\n        - akaunting\n        - mercury\n';
  assert.deepEqual(
    readSpokeEntitlement('', {}, { slug: 'example', hubText, modulesText }).dataAccess,
    entitlement.dataAccess,
  );
  assert.deepEqual(
    readSpokeEntitlement('', {}, { slug: 'other', hubText, modulesText }).dataAccess,
    ['workspace'],
  );
  assert.deepEqual(
    readSpokeEntitlement('documents:\n  provider: books\n', {}, { modulesText }).dataAccess,
    ['workspace'],
  );
  assert.equal(readSpokeEntitlement(spoke, {}, { modulesText }).documentsProvider, 'none');
});

test('booksDeletes validates booleans, defaults true, persists across update and reconcile, and is audited', async () => {
  assert.equal(normalizeSpecialist(body).booksDeletes, true);
  for (const value of [null, 0, 1, 'false', {}, []]) {
    assert.throws(
      () => normalizeSpecialist({ ...body, booksDeletes: value }),
      (e) => e.status === 400 && /booksDeletes/.test(e.message),
    );
  }
  const { api, repo, audit, directives } = harness();
  const created = await api.create('example', { ...body, booksDeletes: false }, principal);
  assert.equal(created.projection.usableAfter, 'restart');
  const updated = await api.update('example', 'accounting', { name: 'Books' }, principal);
  assert.equal(updated.spec.booksDeletes, false);
  await api.reconcile('example', 'accounting');
  const stored = await repo.get('example', 'accounting');
  assert.equal(stored.spec.booksDeletes, false);
  assert.ok(!sidecarToolsFor(stored.spec).some((t) => t.includes('akaunting_delete_')));
  for (const event of audit.events) {
    assert.equal(event.data.booksDeletes, false);
    assert.deepEqual(event.data.dataAccess, entitlement.dataAccess);
  }
  assert.equal(directives.created.length, 3);
  assert.equal(projectionEffect({ dataAccess: ['workspace'] }, spec).usableAfter, 'restart');
  await api.update('example', 'accounting', { booksDeletes: true }, principal);
  assert.ok(
    toolsFor((await repo.get('example', 'accounting')).spec).some((t) =>
      t.includes('akaunting_delete_'),
    ),
  );
});

test('create and update refuse disconnected Books and bank sources', async () => {
  for (const source of ['books', 'bank']) {
    const { api, repo } = harness({ ...entitlement, dataAccess: ['workspace'] });
    await assert.rejects(
      () => api.create('example', { ...body, dataAccess: [source] }, principal),
      (e) => e.status === 400 && e.message.includes(`${source} is not connected on this spoke`),
    );
    assert.deepEqual(await repo.list('example'), []);
    await api.create('example', { ...body, dataAccess: ['workspace'] }, principal);
    await assert.rejects(
      () => api.update('example', 'accounting', { dataAccess: [source] }, principal),
      (e) => e.status === 400 && e.message.includes(`${source} is not connected on this spoke`),
    );
  }
});
