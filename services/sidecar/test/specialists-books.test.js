import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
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

// The sidecar CI job tests inside a container that holds only this service, so the manifest-parity case runs
// only when the sibling manifests are on disk (the repo checkout); control-api runs the same check in its own job.
const manifestUrl = (server) => new URL(`../../mcp/${server}/tools.yaml`, import.meta.url);
const manifestsPresent = existsSync(manifestUrl('akaunting')) && existsSync(manifestUrl('mercury'));

test('Books and bank frozen grants match the complete manifests', {
  skip: !manifestsPresent && 'manifests not in this checkout',
}, async () => {
  for (const [server, tools] of [
    ['akaunting', AKAUNTING_TOOLS],
    ['mercury', MERCURY_TOOLS],
  ]) {
    const text = await readFile(manifestUrl(server), 'utf8');
    const names = [...text.matchAll(/^\s+- name: (\S+)\s*$/gm)].map((m) => m[1]);
    assert.deepEqual([...tools].sort(), names.sort());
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

import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson5 } from '../src/json5.js';
import { applySpecialistRegistry, renderSpecialistsMd } from '../src/specialists.js';

const row = (id, dataAccess = ['workspace', 'books', 'bank']) => ({
  id,
  status: 'active',
  spec: {
    ...spec,
    id,
    dataAccess,
    name: 'Books',
    description: 'Send bookkeeping.',
    instructions: 'Review the books and record evidence before making changes.',
    canSpawn: [],
    modelTier: 'plan',
    booksDeletes: false,
  },
});

test('Reads includes Books and bank', () => {
  assert.match(renderSpecialistsMd([row('accounting')]), /Reads: books, bank\./);
});

test('per-seat Books/bank clients converge, report restarts, and retire without removing another seat or workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'specialists-books-'));
  try {
    const overlayDir = join(dir, 'overlay'),
      workspaceDir = join(dir, 'workspace');
    await mkdir(overlayDir);
    await writeFile(
      join(overlayDir, 'agents.local.json5'),
      JSON.stringify({ entries: { main: { name: 'Main' } } }),
    );
    const options = {
      overlayDir,
      workspaceDir,
      mcpProxyPort: 8090,
      knownSkills: new Set(['books-module']),
      baseConfig: { agents: { ownership: 'explicit' }, mcp: { servers: {} } },
    };
    const first = row('accounting'),
      other = row('other');
    const apply = (rows) => applySpecialistRegistry({ ...options, rows });
    assert.equal((await apply([first, other])).needsRestart, true);
    const clients = parseJson5(await readFile(join(overlayDir, 'mcp.local.json5'), 'utf8'));
    for (const id of ['accounting', 'other'])
      for (const server of ['akaunting', 'mercury']) {
        assert.deepEqual(clients[`${server}-${id}`], {
          url: `http://127.0.0.1:8090/mcp/${server}`,
          transport: 'streamable-http',
          headers: { 'X-Axle-Persona': id },
        });
      }
    assert.equal((await apply([first, other])).needsRestart, false);
    const agents = parseJson5(await readFile(join(overlayDir, 'agents.local.json5'), 'utf8'));
    assert.ok(!agents.entries.accounting.tools.allow.some((t) => t.includes('akaunting_delete_')));
    const review = join(workspaceDir, 'accounting', 'review.md');
    await writeFile(review, 'Retain review evidence.');
    // Removing a grant on an active seat removes its client too.
    assert.equal(
      (await apply([row('accounting', ['workspace', 'bank']), other])).needsRestart,
      true,
    );
    const narrowed = parseJson5(await readFile(join(overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.equal(narrowed['akaunting-accounting'], undefined);
    assert.deepEqual(narrowed['mercury-accounting'], clients['mercury-accounting']);
    await apply([first, other]);
    const retired = await apply([{ ...first, status: 'retired' }, other]);
    assert.equal(retired.needsRestart, true);
    const after = parseJson5(await readFile(join(overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.deepEqual(after, {
      'akaunting-other': clients['akaunting-other'],
      'mercury-other': clients['mercury-other'],
    });
    assert.equal(await readFile(review, 'utf8'), 'Retain review evidence.');
    for (const file of ['AGENTS.md', 'IDENTITY.md', 'MEMORY.md'])
      await access(join(workspaceDir, 'accounting', file));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
