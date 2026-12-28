import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  cronsDigestOf,
  instructionsDigest,
  MAX_CATALOG_BYTES,
  MAX_TEMPLATES,
  normalizeInstructions,
  normalizeTemplateCrons,
  scanTemplates,
  websiteModuleInstructions,
} from '../src/templates.js';

const AGENTS = '# Seat\n\nDo the delegated work and leave the result where main reads it.\n';
const SOUL = '## Voice\n\nPlain words.\n';

export function templateDoc(role, over = {}) {
  return {
    role,
    version: '1.0.0',
    defaults: { id: role, name: 'Example' },
    body: {
      description: 'Send example work. Do not send anything else.',
      delegate: 'Send one whole batch. Do not send a publish.',
      modelTier: 'plan',
      skills: ['recall', 'board-conventions'],
      canSpawn: ['engineering'],
    },
    documentSkills: { gdrive: ['google-drive'] },
    ...over,
  };
}

function pack(templates) {
  const skills = mkdtempSync(join(tmpdir(), 'axle-tpl-'));
  const root = join(skills, 'runtime-specialists', 'templates');
  mkdirSync(root, { recursive: true });
  for (const [role, files] of Object.entries(templates)) {
    mkdirSync(join(root, role), { recursive: true });
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(root, role, name), content);
  }
  return { skills, root };
}

const good = (role, over) => ({
  'template.json': JSON.stringify(templateDoc(role, over)),
  'AGENTS.md': AGENTS,
  'SOUL.md': SOUL,
  'MEMORY.md': '# MEMORY\n',
});

test('a pack without templates reports absent, not an error', async () => {
  const skills = mkdtempSync(join(tmpdir(), 'axle-tpl-'));
  assert.deepEqual(await scanTemplates(skills), { status: 'absent', templates: {} });
});

test('a valid template yields a compact entry with stable digests', async () => {
  const a = pack({ example: good('example') });
  const b = pack({ example: good('example') });
  const ra = await scanTemplates(a.skills);
  const rb = await scanTemplates(b.skills);
  assert.equal(ra.status, 'ok');
  const e = ra.templates.example;
  assert.equal(e.role, 'example');
  assert.equal(e.version, '1.0.0');
  assert.match(e.digest, /^[0-9a-f]{64}$/);
  assert.equal(e.digest, rb.templates.example.digest);
  assert.equal(e.instructionsDigest, instructionsDigest(AGENTS, SOUL));
  assert.equal(e.cronsDigest, cronsDigestOf([]), 'absent top-level crons digest the empty list');
  assert.deepEqual(e.body.skills, ['board-conventions', 'recall']);
  assert.deepEqual(e.documentSkills, { gdrive: ['google-drive'] });
  assert.equal('summary' in e, false, 'free text beyond the compared fields is not reported');
  assert.equal('crons' in e, false, 'cron messages are not copied into the compact catalog');
});

test('top-level crons produce an authoritative digest without copying messages', async () => {
  const crons = [
    {
      name: 'health',
      cron: '0 6 * * *',
      tz: 'UTC',
      message:
        'Check akaunting_status and mercury_status and whether the bank token answers, without handling credentials.',
      timeoutSeconds: 300,
    },
    {
      name: 'books-daily',
      cron: '0 11 * * 1-5',
      message:
        'Run the Mercury -> Books sync using mercury-books-sync in the mode the reviewed finance/books-sync.md sets.',
      timeoutSeconds: 1200,
    },
  ];
  const r = await scanTemplates(pack({ example: good('example', { crons }) }).skills);
  assert.equal(r.status, 'ok');
  assert.equal(r.templates.example.cronsDigest, cronsDigestOf(crons));
  assert.equal('crons' in r.templates.example, false);
  // New metadata only: an unchanged template.json keeps the same pack digest; absent and [] both digest empty.
  const plain = await scanTemplates(pack({ example: good('example') }).skills);
  const again = await scanTemplates(pack({ example: good('example') }).skills);
  assert.equal(plain.templates.example.digest, again.templates.example.digest);
  assert.equal(plain.templates.example.cronsDigest, cronsDigestOf([]));
  assert.notEqual(
    r.templates.example.digest,
    plain.templates.example.digest,
    'adding jobs changes template.json',
  );
});

test('malformed top-level crons mark the catalog invalid; body.crons stay forbidden', async () => {
  const dup = [
    { name: 'job', every: '1d', message: 'First standing job message long enough to pass.' },
    { name: 'job', every: '6h', message: 'Duplicate name must fail closed for the catalog.' },
  ];
  assert.equal(
    (await scanTemplates(pack({ example: good('example', { crons: dup }) }).skills)).status,
    'invalid',
  );
  const bodyCrons = good('example', {
    body: {
      ...templateDoc('example').body,
      crons: [
        {
          name: 'x',
          every: '1d',
          message: 'Body crons remain forbidden even when well formed enough.',
        },
      ],
    },
  });
  assert.equal((await scanTemplates(pack({ example: bodyCrons }).skills)).status, 'invalid');
  const deliverTrue = [
    {
      name: 'job',
      every: '1d',
      message: 'Top-level deliver true must fail the catalog closed.',
      deliver: true,
    },
  ];
  assert.equal(
    (await scanTemplates(pack({ example: good('example', { crons: deliverTrue }) }).skills)).status,
    'invalid',
  );
  const deliverOk = [
    {
      name: 'job',
      every: '1d',
      message: 'Explicit deliver false is allowed on a template job.',
      deliver: false,
    },
  ];
  assert.equal(
    (await scanTemplates(pack({ example: good('example', { crons: deliverOk }) }).skills)).status,
    'ok',
  );
});

test('a content change flips the digest; a whitespace-only instructions change keeps the instructions digest', async () => {
  const a = await scanTemplates(pack({ example: good('example') }).skills);
  const changed = await scanTemplates(
    pack({ example: { ...good('example'), 'SOUL.md': `${SOUL}  \n\n\n` } }).skills,
  );
  assert.notEqual(a.templates.example.digest, changed.templates.example.digest);
  assert.equal(
    a.templates.example.instructionsDigest,
    changed.templates.example.instructionsDigest,
  );
  assert.equal(normalizeInstructions('a  \r\n\r\n\r\nb\n'), 'a\n\nb');
});

test('top-level canSpawnRule: absent stays out of the compact entry, "roster" is carried, any other value or body placement is invalid', async (t) => {
  const plain = await scanTemplates(pack({ example: good('example') }).skills);
  assert.equal(plain.status, 'ok');
  assert.equal('canSpawnRule' in plain.templates.example.body, false);
  const nullRule = await scanTemplates(
    pack({
      example: good('example', { canSpawnRule: null }),
    }).skills,
  );
  assert.equal(nullRule.status, 'ok');
  assert.equal('canSpawnRule' in nullRule.templates.example.body, false);
  const roster = await scanTemplates(
    pack({
      example: good('example', { canSpawnRule: 'roster' }),
    }).skills,
  );
  assert.equal(roster.status, 'ok');
  assert.equal(roster.templates.example.body.canSpawnRule, 'roster');
  const misplaced = await scanTemplates(
    pack({
      example: good('example', {
        body: { ...templateDoc('example').body, canSpawnRule: 'roster' },
      }),
    }).skills,
  );
  assert.equal(misplaced.status, 'invalid');
  assert.deepEqual(misplaced.templates, {});
  assert.match(misplaced.error, /top-level/);
  for (const bad of ['typo', 'Roster', 'pack', '', ' roster', 1, true, false, [], {}]) {
    await t.test(`rejects ${JSON.stringify(bad)}`, async () => {
      const r = await scanTemplates(
        pack({
          example: good('example', { canSpawnRule: bad }),
        }).skills,
      );
      assert.equal(r.status, 'invalid');
      assert.deepEqual(r.templates, {});
    });
  }
});

const shippedSkillsDir = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packs',
  'spoke-base',
  'skills',
);

test('shipped spoke-base templates propagate top-level canSpawnRule', {
  skip: !existsSync(shippedSkillsDir),
}, async () => {
  const shipped = await scanTemplates(shippedSkillsDir);
  assert.equal(shipped.status, 'ok');
  for (const role of ['website', 'sales', 'outlook', 'gmail']) {
    assert.equal(
      shipped.templates[role]?.body?.canSpawnRule,
      'roster',
      `shipped ${role} template must propagate top-level canSpawnRule`,
    );
  }
});

test('invalid templates mark the whole catalog invalid with no templates', async (t) => {
  const cases = {
    'role differs from directory': good('example', { role: 'other' }),
    'bad version': good('example', { version: 'v1' }),
    'not json': { ...good('example'), 'template.json': '{' },
    'missing SOUL': {
      'template.json': JSON.stringify(templateDoc('example')),
      'AGENTS.md': AGENTS,
    },
    'template grants extraTools': good('example', {
      body: { ...templateDoc('example').body, extraTools: ['x/*'] },
    }),
    'unknown lane': good('example', {
      body: { ...templateDoc('example').body, modelTier: 'opus' },
    }),
    'oversize AGENTS': { ...good('example'), 'AGENTS.md': 'x'.repeat(17 * 1024) },
  };
  for (const [name, files] of Object.entries(cases)) {
    await t.test(name, async () => {
      const r = await scanTemplates(pack({ example: files }).skills);
      assert.equal(r.status, 'invalid');
      assert.deepEqual(r.templates, {});
      assert.ok(r.error && !r.error.includes(tmpdir()), 'no host path in the error');
    });
  }
});

test('symlinked template files and directories are refused', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'axle-outside-'));
  writeFileSync(join(outside, 'AGENTS.md'), AGENTS);
  const a = pack({
    example: { 'template.json': JSON.stringify(templateDoc('example')), 'SOUL.md': SOUL },
  });
  symlinkSync(join(outside, 'AGENTS.md'), join(a.root, 'example', 'AGENTS.md'));
  assert.equal((await scanTemplates(a.skills)).status, 'invalid');
  const b = pack({ example: good('example') });
  mkdirSync(join(outside, 'evil'));
  symlinkSync(join(outside, 'evil'), join(b.root, 'evil'));
  const rb = await scanTemplates(b.skills);
  assert.equal(rb.status, 'invalid');
  assert.match(rb.error, /symlink/);
});

test('a non-slug directory name and too many templates are refused', async () => {
  assert.equal(
    (await scanTemplates(pack({ Bad_Name: good('Bad_Name') }).skills)).status,
    'invalid',
  );
  const many = {};
  for (let i = 0; i <= MAX_TEMPLATES; i += 1) many[`t${i}`] = good(`t${i}`);
  assert.equal((await scanTemplates(pack(many).skills)).status, 'invalid');
});

test('the compact catalog stays inside its telemetry share', async () => {
  const many = {};
  for (let i = 0; i < MAX_TEMPLATES; i += 1) many[`t${i}`] = good(`t${i}`);
  const r = await scanTemplates(pack(many).skills);
  assert.equal(r.status, 'ok');
  assert.ok(JSON.stringify(r).length <= MAX_CATALOG_BYTES);
  const long = 'Send x. Do not send y. '.repeat(21).slice(0, 480);
  const big = {};
  for (let i = 0; i < MAX_TEMPLATES; i += 1)
    big[`t${i}`] = good(`t${i}`, {
      body: {
        ...templateDoc(`t${i}`).body,
        description: long,
        delegate: long.slice(0, 390),
        skills: Array.from({ length: 20 }, (_, k) => `skill-${k}-padding-name`),
      },
    });
  const rb = await scanTemplates(pack(big).skills);
  assert.equal(rb.status, 'oversize');
  assert.deepEqual(rb.templates, {});
});

test('a symlinked runtime-specialists directory is refused; a symlinked skillsDir mount is still trusted', async () => {
  const real = pack({ example: good('example') });
  const viaLink = mkdtempSync(join(tmpdir(), 'axle-tpl-link-'));
  symlinkSync(join(real.skills, 'runtime-specialists'), join(viaLink, 'runtime-specialists'));
  const r = await scanTemplates(viaLink);
  assert.equal(r.status, 'invalid');
  assert.deepEqual(r.templates, {});
  assert.match(r.error, /runtime-specialists/);
  const mount = join(mkdtempSync(join(tmpdir(), 'axle-tpl-mount-')), 'skills');
  symlinkSync(real.skills, mount);
  assert.equal((await scanTemplates(mount)).status, 'ok');
  const fileInstead = mkdtempSync(join(tmpdir(), 'axle-tpl-file-'));
  writeFileSync(join(fileInstead, 'runtime-specialists'), 'x');
  assert.equal((await scanTemplates(fileInstead)).status, 'invalid');
  const noTemplates = mkdtempSync(join(tmpdir(), 'axle-tpl-empty-'));
  mkdirSync(join(noTemplates, 'runtime-specialists'));
  assert.equal((await scanTemplates(noTemplates)).status, 'absent');
});

test('module provisioning reads its instructions only from a valid mounted website template', async () => {
  const p = pack({ website: good('website') });
  assert.equal(
    await websiteModuleInstructions(p.skills),
    normalizeInstructions(`${AGENTS}\n\n${SOUL}`),
  );
  const absent = pack({});
  await assert.rejects(
    () => websiteModuleInstructions(absent.skills),
    /requires the shipped website template/,
  );
  const invalid = pack({ website: good('website') });
  writeFileSync(join(invalid.root, 'website', 'template.json'), 'bad');
  await assert.rejects(
    () => websiteModuleInstructions(invalid.skills),
    /requires the shipped website template/,
  );
});

test('template crons with sideEffectClass send or delete require approver, cap, and ISO-8601 expiresAt', async () => {
  const base = {
    name: 'outbound-digest',
    cron: '0 9 * * 1',
    message: 'Send the approved weekly notice to the listed recipients.',
  };
  const approved = {
    ...base,
    sideEffectClass: 'send',
    approver: 'spoke-admin@example.com',
    cap: 5,
    expiresAt: '2027-06-30T23:59:59Z',
  };

  // Valid send and delete declarations pass both normalizeTemplateCrons and scanTemplates.
  for (const sideEffectClass of ['send', 'delete']) {
    const job = { ...approved, sideEffectClass };
    const norm = normalizeTemplateCrons([job]);
    assert.equal(norm[0].sideEffectClass, sideEffectClass);
    assert.equal(norm[0].approver, 'spoke-admin@example.com');
    assert.equal(norm[0].cap, 5);
    assert.equal(norm[0].expiresAt, '2027-06-30T23:59:59Z');
    const scanned = await scanTemplates(
      pack({ example: good('example', { crons: [job] }) }).skills,
    );
    assert.equal(scanned.status, 'ok');
    assert.equal(scanned.templates.example.cronsDigest, cronsDigestOf([job]));
  }

  // Read and internal_write do not require approval fields; omitted sideEffectClass stays legacy.
  for (const sideEffectClass of ['read', 'internal_write']) {
    const scanned = await scanTemplates(
      pack({ example: good('example', { crons: [{ ...base, sideEffectClass }] }) }).skills,
    );
    assert.equal(scanned.status, 'ok');
  }

  // Missing approver, cap, or expiresAt marks the catalog invalid and names the field.
  for (const [label, badJob, fieldRe] of [
    [
      'missing approver',
      { ...base, sideEffectClass: 'send', cap: 5, expiresAt: approved.expiresAt },
      /cron\.approver/,
    ],
    [
      'missing cap',
      {
        ...base,
        sideEffectClass: 'delete',
        approver: approved.approver,
        expiresAt: approved.expiresAt,
      },
      /cron\.cap/,
    ],
    [
      'missing expiresAt',
      { ...base, sideEffectClass: 'send', approver: approved.approver, cap: 5 },
      /cron\.expiresAt/,
    ],
    ['non-positive cap', { ...approved, cap: 0 }, /cron\.cap/],
    ['invalid expiresAt', { ...approved, expiresAt: '2026-02-30T00:00:00Z' }, /cron\.expiresAt/],
    ['unknown sideEffectClass', { ...base, sideEffectClass: 'external' }, /cron\.sideEffectClass/],
  ]) {
    assert.throws(() => normalizeTemplateCrons([badJob]), fieldRe, label);
    const scanned = await scanTemplates(
      pack({ example: good('example', { crons: [badJob] }) }).skills,
    );
    assert.equal(scanned.status, 'invalid', label);
    assert.match(scanned.error, fieldRe, label);
  }
});
