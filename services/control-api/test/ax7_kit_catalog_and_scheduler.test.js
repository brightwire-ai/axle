import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AssistantScheduler } from '../src/assistant-scheduler.js';
import { detectSkillNameClashes, KitCatalog } from '../src/kit-catalog.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';

const HUB_ADMIN = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'admin@example.com' };
const RESTRICTED_ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  subject: 'axle-admin-assistant',
};
const HUB_AGENT = { kind: 'hub-agent', role: 'hub-agent', binding: 'hub', subject: 'hub-agent' };
const SPOKE_ADMIN = { kind: 'human', role: 'spoke-admin', binding: 'spoke', tenant: 'demo' };

test('AX7 (A9, A20): KitCatalog serves baked kit skills & actions with sha256 without GitHub and refuses overlay name clashes', async () => {
  const catalog = new KitCatalog({ overlayDocs: null });

  const listed = await catalog.listSkills(RESTRICTED_ASSISTANT);
  assert.ok(listed.kitVersion);
  assert.ok(listed.kitSha.startsWith('sha256:'));
  const names = listed.skills.map((s) => s.name);
  assert.ok(names.includes('trust-model'), `expected trust-model in ${names}`);
  assert.ok(names.includes('pr-cleanup'), `expected pr-cleanup in ${names}`);
  assert.ok(names.includes('decisions-digest'), `expected decisions-digest in ${names}`);
  assert.ok(names.includes('release-watch'), `expected release-watch in ${names}`);
  for (const s of listed.skills) {
    assert.equal(s.source, 'kit');
    assert.match(s.sha256, /^sha256:[0-9a-f]{64}$/);
  }

  const skill = await catalog.getSkill(HUB_ADMIN, 'pr-cleanup');
  assert.equal(skill.name, 'pr-cleanup');
  assert.equal(skill.source, 'kit');
  assert.match(skill.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.ok(skill.text.includes('plan_record'));

  const action = await catalog.getAction(RESTRICTED_ASSISTANT, 'fleet-adopt-release');
  assert.equal(action.id, 'fleet-adopt-release');
  assert.equal(action.action.executor, 'workflow');
  assert.match(action.sha256, /^sha256:[0-9a-f]{64}$/);

  // Non-admin / hub-agent / spoke-admin callers refused
  await assert.rejects(() => catalog.listSkills(HUB_AGENT), /403|forbidden|not accepted/i);
  await assert.rejects(
    () => catalog.getSkill(SPOKE_ADMIN, 'pr-cleanup'),
    /403|forbidden|not accepted/i,
  );
  await assert.rejects(
    () => catalog.getAction(HUB_AGENT, 'fleet-adopt-release'),
    /403|forbidden|not accepted/i,
  );

  // Path traversal / invalid IDs refused
  await assert.rejects(() => catalog.getSkill(HUB_ADMIN, '../secrets'), /invalid|400/i);
  await assert.rejects(() => catalog.getAction(HUB_ADMIN, '../policy-defaults'), /invalid|400/i);

  // A9: Overlay skill with unique name merges with sha256; clashing name fails closed (409)
  const overlayDocsOk = {
    list: async () => ({
      entries: [{ type: 'dir', name: 'tenant-ops', path: 'policies/skills/tenant-ops' }],
    }),
    read: async ({ path: p }) => {
      if (p === 'policies/skills/tenant-ops/SKILL.md') {
        return { text: '# Tenant Ops\nOverlay guidance.\n' };
      }
      throw new Error('not found');
    },
  };
  const withOverlay = new KitCatalog({ overlayDocs: overlayDocsOk, overlayRepo: 'org/fleet' });
  const merged = await withOverlay.listSkills(HUB_ADMIN);
  const overlayEntry = merged.skills.find((s) => s.name === 'tenant-ops');
  assert.ok(overlayEntry);
  assert.equal(overlayEntry.source, 'overlay');
  assert.match(overlayEntry.sha256, /^sha256:[0-9a-f]{64}$/);

  const overlaySkill = await withOverlay.getSkill(RESTRICTED_ASSISTANT, 'tenant-ops');
  assert.equal(overlaySkill.source, 'overlay');
  assert.ok(overlaySkill.text.includes('Tenant Ops'));

  // Clashing overlay skill name MUST fail (A9)
  assert.deepEqual(detectSkillNameClashes(['pr-cleanup'], ['pr-cleanup', 'custom']), [
    'pr-cleanup',
  ]);
  const overlayDocsClash = {
    list: async () => ({
      entries: [{ type: 'dir', name: 'pr-cleanup', path: 'policies/skills/pr-cleanup' }],
    }),
    read: async () => ({ text: '# Hijacked\n' }),
  };
  const clashingCatalog = new KitCatalog({
    overlayDocs: overlayDocsClash,
    overlayRepo: 'org/fleet',
  });
  await assert.rejects(() => clashingCatalog.listSkills(HUB_ADMIN), /clash/i);
});

test('AX7 (A20, A22, AK-D4): AssistantScheduler reads /kit routines with docs=null, sets operator-local & authority, and stops when overlay disables', async () => {
  // 2026-12-13 is a Sunday: 03:00 UTC matches memory-upload ("0 3 * * 0")
  const sunday0300 = Date.parse('2026-12-13T03:00:00Z');
  let nowMs = sunday0300;
  let disabledList = [];
  const policyStore = {
    current: async () => ({
      hours: { timezone: 'UTC', day_start: '09:00', weekdays_only: false },
      routines: {
        disabled: disabledList,
        overrides: {},
        caps: {},
        authority: { 'pr-cleanup': ['update-branch'] },
      },
    }),
  };
  const queue = new MemoryMentionQueue();
  const auditEvents = [];
  const audit = { append: async (ev) => auditEvents.push(ev) };
  const rules = [
    {
      name: 'hub-admin-assistant',
      mention: '@assistant',
      responders: [{ name: 'poller-1', kind: 'poll', priority: 1 }],
    },
  ];

  // Legacy default (useKitRoutines: false) with docs: null stays disabled (compatibility matrix)
  const legacySched = new AssistantScheduler({
    docs: null,
    policy: policyStore,
    queue,
    audit,
    rules,
    config: { enabled: true, mode: 'live', useKitRoutines: false },
    now: () => nowMs,
  });
  assert.equal(legacySched.enabled, false);

  // Kit mode (useKitRoutines: true) works with docs: null (A20: private axle repo unreachable!)
  const kitSched = new AssistantScheduler({
    docs: null,
    policy: policyStore,
    queue,
    audit,
    rules,
    config: { enabled: true, mode: 'live', useKitRoutines: true },
    now: () => nowMs,
  });
  assert.equal(kitSched.enabled, true);

  const routines = await kitSched.routines();
  const routineNames = routines.map((r) => r.name).sort();
  assert.ok(routineNames.includes('pr-cleanup'));
  assert.ok(routineNames.includes('decisions-digest'));
  assert.ok(routineNames.includes('release-watch'));
  assert.ok(routineNames.includes('memory-upload'));

  // Tick at Sunday 03:00 UTC -> memory-upload fires with caps.execution='operator-local'
  const tick1 = await kitSched.tick();
  const memFired = tick1.fired.find((f) => f.routine === 'memory-upload');
  assert.ok(memFired?.inserted, `expected memory-upload to fire: ${JSON.stringify(tick1)}`);
  const row = await queue.get(memFired.postId);
  assert.equal(row.kind, 'routine');
  assert.equal(row.routine, 'memory-upload');
  assert.equal(row.caps?.execution, 'operator-local');
  assert.equal(row.caps?.script, 'routines/memory-upload.sh');
  assert.deepEqual(row.caps?.authority, []);

  // Tick at 01:30 UTC Monday -> pr-cleanup fires with authority=['update-branch'] from overlay
  nowMs = Date.parse('2026-12-14T01:30:00Z');
  kitSched.lastMinute = nowMs - 60_000;
  const tick2 = await kitSched.tick();
  const prFired = tick2.fired.find((f) => f.routine === 'pr-cleanup');
  assert.ok(prFired?.inserted, `expected pr-cleanup to fire: ${JSON.stringify(tick2)}`);
  const prRow = await queue.get(prFired.postId);
  assert.deepEqual(prRow.caps?.authority, ['update-branch']);

  // A22: Disabling pr-cleanup in overlay stops it on the next resolution with zero local change!
  disabledList = ['pr-cleanup'];
  nowMs = Date.parse('2026-12-15T01:30:00Z');
  kitSched.lastMinute = nowMs - 60_000;
  const tick3 = await kitSched.tick();
  assert.equal(
    tick3.fired.some((f) => f.routine === 'pr-cleanup'),
    false,
    'disabled routine must not fire',
  );

  // Also test custom temp kitDir override
  const tmpKit = mkdtempSync(path.join(tmpdir(), 'ax7-kit-'));
  try {
    mkdirSync(path.join(tmpKit, 'routines'), { recursive: true });
    writeFileSync(
      path.join(tmpKit, 'routines', 'custom.md'),
      '---\nname: custom\nversion: 1.0.0\nschema: hub-admin-routine.v1\ntrigger: cron\nschedule: "0 * * * *"\ntimezone: UTC\n---\n# Custom\n',
    );
    const customSched = new AssistantScheduler({
      docs: null,
      policy: policyStore,
      queue: new MemoryMentionQueue(),
      audit,
      rules,
      config: { enabled: true, mode: 'shadow', useKitRoutines: true, kitDir: tmpKit },
      now: () => Date.parse('2026-12-15T04:00:00Z'),
    });
    const customList = await customSched.routines();
    assert.deepEqual(
      customList.map((r) => r.name),
      ['custom'],
    );
  } finally {
    rmSync(tmpKit, { recursive: true, force: true });
  }
});
