// Template binding (U11) and the seat's own Planka identity (U13, runtime-specialists D13) together. An invalid
// binding or a merely pending proposal never creates a Planka user or key; approval re-checks the current template
// before any provisioning. Real sidecar scanner + sanitizeTemplateCatalog for a generic role, real Specialists and
// PlankaSeats against the shared Planka/store fakes. No tenant-specific or shipped template.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scanTemplates } from '../../sidecar/src/templates.js';
import { boardAlreadyGone, seatSecretName } from '../src/specialist-planka-seats.js';
import { sanitizeTemplateCatalog } from '../src/specialist-templates.js';
import { ASK, ENT, harness, MAIN, SPOKE_ADMIN } from './planka-seat-fakes.js';

const ROLE = 'example';
const AGENTS =
  '# Example seat\n\nDo the delegated example work and leave the result on the card.\n';
const SOUL = '## Voice\n\nPlain words, short sentences.\n';
const INSTRUCTIONS = `${AGENTS.trimEnd()}\n\n${SOUL}`;
const SEAT = { plankaSeat: { boards: ['101', '102'] }, plankaSeatRequestedBy: ASK };

async function catalogOf(version = '1.0.0', soul = SOUL) {
  const skills = mkdtempSync(join(tmpdir(), 'axle-cat-'));
  const dir = join(skills, 'runtime-specialists', 'templates', ROLE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'template.json'),
    JSON.stringify({
      role: ROLE,
      version,
      defaults: { id: ROLE, name: 'Example' },
      body: {
        description: 'Send example work and its files. Do not send a publish or other work.',
        delegate: 'Send one whole batch per round. Do not send one tweak at a time.',
        modelTier: 'plan',
        skills: ['recall', 'board-conventions'],
      },
    }),
  );
  writeFileSync(join(dir, 'AGENTS.md'), AGENTS);
  writeFileSync(join(dir, 'SOUL.md'), soul);
  return sanitizeTemplateCatalog(await scanTemplates(skills));
}

function body(over = {}) {
  return {
    id: 'helper',
    name: 'Helper',
    description: 'Send example work and its files. Do not send a publish or other work.',
    delegate: 'Send one whole batch per round. Do not send one tweak at a time.',
    requestedBy: 'the owner, in their words',
    instructions: INSTRUCTIONS,
    skills: ['recall', 'board-conventions'],
    dataAccess: ['workspace'],
    modelTier: 'plan',
    ...over,
  };
}

async function setup() {
  const ref = { current: await catalogOf() };
  const h = harness({ templates: async () => ref.current });
  return { ...h, ref };
}

const noProvisioning = (h, why) => {
  assert.deepEqual(h.admin.calls, [], `${why}: no Planka admin call`);
  assert.equal(h.admin.minted.length, 0, `${why}: no key`);
  assert.equal(h.store.secrets.size, 0, `${why}: no secret`);
};

test('an invalid binding with a seat request creates nothing, on create and on update', async () => {
  const h = await setup();
  for (const template of [
    { name: 'unknown', version: '1.0.0' },
    { name: ROLE, version: '9.9.9' },
    { name: ROLE, version: '1.0.0', digest: 'a'.repeat(64) },
  ]) {
    await assert.rejects(
      h.api.create('acme', body({ template, ...SEAT }), MAIN),
      (e) => e.status === 400 || e.status === 409,
    );
  }
  noProvisioning(h, 'create');
  await h.api.create('acme', body(), MAIN);
  await assert.rejects(
    h.api.update(
      'acme',
      'helper',
      { template: { name: 'unknown', version: '1.0.0' }, ...SEAT },
      MAIN,
    ),
    (e) => e.status === 400,
  );
  noProvisioning(h, 'update');
  assert.equal((await h.repo.get('acme', 'helper')).spec.plankaSeat, null);
});

test('a valid new binding with a seat request only waits: no user, no key, no secret', async () => {
  const h = await setup();
  const out = await h.api.create(
    'acme',
    body({ template: { name: ROLE, version: '1.0.0' }, ...SEAT }),
    MAIN,
  );
  assert.equal(out.status, 'pending');
  assert.equal(out.proposal.template.version, '1.0.0');
  assert.deepEqual(out.proposal.plankaSeat.boards, ['101', '102']);
  noProvisioning(h, 'pending');
});

test('approval re-checks the current template first: a changed version, digest or missing catalog refuses before any user or key', async () => {
  for (const change of ['version', 'digest', 'unreported']) {
    const h = await setup();
    await h.api.create('acme', body({ template: { name: ROLE, version: '1.0.0' }, ...SEAT }), MAIN);
    if (change === 'version') h.ref.current = await catalogOf('1.1.0');
    if (change === 'digest')
      h.ref.current = await catalogOf('1.0.0', '## Voice\n\nChanged words.\n');
    if (change === 'unreported') h.ref.current = sanitizeTemplateCatalog(undefined);
    await assert.rejects(
      h.api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN),
      (e) => e.status === 409,
      change,
    );
    noProvisioning(h, change);
    const row = await h.repo.get('acme', 'helper');
    assert.equal(row.status, 'pending', change);
    assert.equal(row.plankaSeat, null, change);
  }
});

test('an approval against the current catalog provisions once and keeps binding, drift and identity status', async () => {
  const h = await setup();
  await h.api.create('acme', body({ template: { name: ROLE, version: '1.0.0' }, ...SEAT }), MAIN);
  const d = await h.api.decide('acme', 'helper', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(d.status, 'active');
  assert.equal(d.spec.template.name, ROLE);
  assert.equal(d.spec.template.version, '1.0.0');
  assert.equal(d.spec.template.digest, h.ref.current.templates[ROLE].digest);
  assert.equal(d.templateDrift.status, 'in-sync');
  assert.equal(d.plankaSeat.status, 'active');
  assert.equal(h.admin.list('acme').length, 1);
  assert.equal(h.admin.minted.length, 1);
  assert.ok(h.admin.whoIs('acme', h.store.latest(seatSecretName('acme', 'helper'))));
  const ev = h.audit.events.find((e) => e.event === 'specialist.approved');
  assert.deepEqual(ev.data.template, {
    name: ROLE,
    version: '1.0.0',
    digest: d.spec.template.digest,
  });
  assert.deepEqual(ev.data.plankaSeatBoards, ['101', '102']);
  const listed = (await h.api.list('acme')).specialists[0];
  assert.equal(listed.templateDrift.status, 'in-sync');
  assert.equal(listed.plankaSeat.status, 'active');
  // An ordinary update keeps the binding and the identity; nothing is minted again.
  const u = await h.api.update('acme', 'helper', { name: 'Helper Two' }, MAIN);
  assert.equal(u.approval, 'applied');
  assert.equal(u.spec.template.digest, d.spec.template.digest);
  assert.equal(u.spec.template.boundAt, d.spec.template.boundAt);
  assert.equal(u.plankaSeat.status, 'active');
  assert.equal(h.admin.minted.length, 1);
  // A pack update afterwards shows as drift, not a revocation.
  h.ref.current = await catalogOf('1.1.0');
  const later = await h.api.get('acme', 'helper');
  assert.equal(later.templateDrift.status, 'drift');
  assert.equal(later.plankaSeat.status, 'active');
});

test('board cleanup: only mcp-planka saying the board or membership is gone counts as done', () => {
  assert.equal(
    boardAlreadyGone('tool error: seat_x is not a member of board 101. Nothing was modified.'),
    true,
  );
  assert.equal(
    boardAlreadyGone('tool error: Planka HTTP 404 (acme): {"code":"E_NOT_FOUND"}'),
    true,
  );
  assert.equal(
    boardAlreadyGone('gateway 404 on planka_remove_board_member: <html>Not Found</html>'),
    false,
  );
  assert.equal(
    boardAlreadyGone('gateway 404 on planka_remove_board_member: tool error: Planka HTTP 404 ('),
    false,
  );
  assert.equal(boardAlreadyGone('fetch failed: not found'), false);
  assert.equal(boardAlreadyGone('tool error: Planka HTTP 502 (acme): upstream'), false);
  assert.equal(boardAlreadyGone(''), false);
});

test('a gateway route 404 while leaving an old board keeps the seat from active until the membership is gone', async () => {
  const h = harness();
  await h.api.create(
    'acme',
    { ...body({ id: 'marketing' }), plankaSeat: { boards: ['101'] }, plankaSeatRequestedBy: ASK },
    MAIN,
  );
  await h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  await h.api.update(
    'acme',
    'marketing',
    { plankaSeat: { boards: ['103'] }, plankaSeatRequestedBy: ASK },
    MAIN,
  );
  const call = h.seating.call.bind(h.seating);
  let routeDown = true;
  h.seating.call = async (slug, tool, args) => {
    if (routeDown && tool === 'planka_remove_board_member')
      throw new Error('gateway 404 on planka_remove_board_member: Not Found');
    return call(slug, tool, args);
  };
  const d = await h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(
    h.seating.boards.acme['103'].get('seat_marketing'),
    'editor',
    'the new board was granted',
  );
  assert.equal(
    h.seating.boards.acme['101'].has('seat_marketing'),
    true,
    'the old membership is still there',
  );
  assert.notEqual(d.plankaSeat.status, 'active', 'not active while an old membership may remain');
  assert.match(d.plankaSeat.error, /gateway 404/);
  routeDown = false;
  const fixed = await h.api.plankaSeatAction(
    'acme',
    'marketing',
    { action: 'reconcile' },
    SPOKE_ADMIN,
  );
  assert.equal(fixed.plankaSeat.status, 'active');
  assert.deepEqual(fixed.plankaSeat.boards, ['103']);
  assert.equal(h.seating.boards.acme['101'].has('seat_marketing'), false);
});

test('a gateway route 404 during revoke: the key still dies first and the board stays pending', async () => {
  const h = harness();
  await h.api.create(
    'acme',
    { ...body({ id: 'marketing' }), plankaSeat: { boards: ['101'] }, plankaSeatRequestedBy: ASK },
    MAIN,
  );
  await h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  const call = h.seating.call.bind(h.seating);
  h.seating.call = async (slug, tool, args) => {
    if (tool === 'planka_remove_board_member')
      throw new Error('gateway 404 on planka_remove_board_member: Not Found');
    return call(slug, tool, args);
  };
  const r = await h.api.retire('acme', 'marketing', MAIN);
  assert.equal(r.plankaSeat.status, 'revoked');
  assert.deepEqual(r.plankaSeat.pendingCleanup, ['101']);
  assert.equal(h.admin.whoIs('acme', h.store.latest(seatSecretName('acme', 'marketing'))), null);
  const revokeAt = h.admin.calls.findIndex((c) => c[0] === 'revokeUser');
  assert.ok(revokeAt >= 0);
  void ENT;
});
