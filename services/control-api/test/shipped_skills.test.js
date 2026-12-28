import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Docs } from '../src/docs.js';
import {
  PREMIUM_MODEL_USE_SKILL,
  SHIPPED_SKILLS_REPO,
  ShippedSkills,
} from '../src/shipped-skills.js';

function github() {
  return {
    calls: [],
    async getFile(repo, path, ref) {
      this.calls.push(['getFile', repo, path, ref]);
      return null;
    },
    async listDirectory(repo, path, ref) {
      this.calls.push(['list', repo, path, ref]);
      return null;
    },
  };
}

function customerDocs(extra = {}) {
  const gh = github();
  const docs = new Docs({
    github: gh,
    config: { repos: ['example-org/fleet'], extraRepos: [] },
    platformRepo: () => {
      throw new Error('platform hub must not be called');
    },
    ...extra,
  });
  return { docs, gh };
}

test('docs_read of repo platform returns the shipped premium-model-use skill', async () => {
  const { docs, gh } = customerDocs();
  const page = await docs.read({ repo: SHIPPED_SKILLS_REPO, path: PREMIUM_MODEL_USE_SKILL });
  const onDisk = await readFile(join(docs.shipped.root, PREMIUM_MODEL_USE_SKILL), 'utf8');
  assert.equal(page.repo, 'platform');
  assert.equal(page.path, PREMIUM_MODEL_USE_SKILL);
  assert.equal(page.ref, 'shipped');
  assert.equal(page.source, 'shipped');
  assert.equal(page.text, onDisk);
  assert.equal(page.truncated, false);
  assert.equal(gh.calls.length, 0);
  const again = await docs.read({ repo: 'platform', path: PREMIUM_MODEL_USE_SKILL, ref: 'main' });
  assert.equal(again.sha, page.sha);
  const listed = await docs.list({ repo: 'platform', path: 'docs/skills/hub-admin' });
  assert.equal(listed.source, 'shipped');
  assert.ok(listed.entries.some((e) => e.name === 'premium-model-use' && e.type === 'dir'));
  assert.ok(listed.entries.every((e) => e.path.startsWith('docs/skills/')));
  assert.equal(gh.calls.length, 0);
});

test('repo platform refuses paths outside docs/skills and does not open another repository', async () => {
  const { docs, gh } = customerDocs();
  const refused = [
    ['README.md', 403],
    ['docs/operations/fleet-operations-guide.md', 403],
    ['docs/routines/hub-admin/thread-follow.md', 403],
    ['docs/guides/agent-escalation.md', 403],
    ['services/control-api/src/docs.js', 400],
    ['docs/skills/hub-admin/premium-model-use/SKILL.js', 400],
    ['docs/skills/../../README.md', 400],
    ['../docs/skills/hub-admin/premium-model-use/SKILL.md', 400],
  ];
  for (const [path, status] of refused) {
    await assert.rejects(
      () => docs.read({ repo: 'platform', path }),
      (err) => err.status === status,
      path,
    );
  }
  await assert.rejects(
    () => docs.list({ repo: 'platform', path: '' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => docs.list({ repo: 'platform', path: 'docs' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => docs.read({ repo: 'platform', path: PREMIUM_MODEL_USE_SKILL, ref: 'feature' }),
    (err) => err.status === 404 && /no other ref/.test(err.message),
  );
  await assert.rejects(
    () => docs.read({ repo: 'example-org/axle', path: PREMIUM_MODEL_USE_SKILL }),
    (err) => err.status === 403 && /DIGEST_REPOS/.test(err.message),
  );
  await assert.rejects(
    () => docs.read({ repo: 'axle', path: PREMIUM_MODEL_USE_SKILL }),
    (err) => err.status === 403 && /DIGEST_REPOS/.test(err.message),
  );
  assert.equal(gh.calls.length, 0);
});

test('a symlink inside the shipped tree is refused and not followed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shipped-skills-'));
  try {
    const skillDir = join(root, 'docs/skills/hub-admin/premium-model-use');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# premium\n');
    await symlink('/etc/passwd', join(root, 'docs/skills/leak.md'));
    const docs = new Docs({
      github: null,
      config: { repos: [], shippedSkillsRoot: root },
    });
    const page = await docs.read({ repo: 'platform', path: PREMIUM_MODEL_USE_SKILL });
    assert.equal(page.text, '# premium\n');
    await assert.rejects(
      () => docs.read({ repo: 'platform', path: 'docs/skills/leak.md' }),
      (err) => err.status === 403 && /outside the shipped skills/.test(err.message),
    );
    const list = await docs.list({ repo: 'platform', path: 'docs/skills' });
    assert.equal(
      list.entries.some((e) => e.name === 'leak.md'),
      false,
    );
    await assert.rejects(
      () => docs.read({ repo: 'example-org/fleet', path: 'README.md' }),
      (err) => err.status === 503,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing shipped tree does not invent a platform repository read', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'no-skills-'));
  try {
    const skills = new ShippedSkills({ root: empty });
    assert.equal(skills.available, false);
    const docs = new Docs({
      github: github(),
      config: { repos: ['example-org/fleet'], shippedSkillsRoot: empty },
    });
    await assert.rejects(
      () => docs.read({ repo: 'platform', path: PREMIUM_MODEL_USE_SKILL }),
      (err) => err.status === 503 && /not in this hub image/.test(err.message),
    );
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});
