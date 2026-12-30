/**
 * Install manifest validation and the idempotent seeder: a first run, a re-run
 * that adds nothing, and a partial re-run that fills only the holes.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type BoardCardView,
  type BoardView,
  type SeedClient,
  seedInstall,
} from '../deploy-seed.js';
import {
  type InstallManifest,
  loadProfile,
  PHASE_KEYS,
  SPOKE_DEPLOYMENT_PHASE_KEYS,
  validateInstallManifest,
} from '../install-manifest.js';
import { buildMcpServer } from '../server.js';
import { FIXED_LABELS, PROJECT_LISTS } from '../template.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

const here = dirname(fileURLToPath(import.meta.url));
const E2E = [
  /login/i,
  /sso/i,
  /chat/i,
  /model/i,
  /planka/i,
  /control api/i,
  /mail/i,
  /backup/i,
  /cost tag/i,
];

function mini(): InstallManifest {
  return {
    apiVersion: 'axle.dev/v1',
    kind: 'InstallManifest',
    metadata: { name: 'mini', title: 'Mini', summary: 'Fixture for the seeder.' },
    spec: {
      phases: [
        {
          key: 'p0',
          title: 'P0 Access and identity',
          cards: [
            {
              key: 'p0-a',
              title: 'Access',
              description: 'Open the door.',
              owner: 'human-gate',
              dependsOn: [],
              checklist: ['sign in', 'record the owner'],
            },
            {
              key: 'p0-b',
              title: 'Roles',
              description: 'Roles replicate.',
              owner: 'haa',
              dependsOn: ['p0-a'],
              checklist: ['roles visible'],
            },
          ],
        },
        {
          key: 'p1',
          title: 'P1 Terraform and infra',
          cards: [
            {
              key: 'p1-apply',
              title: 'Apply',
              description: 'Apply it.',
              owner: 'coding-agent',
              dependsOn: ['p0-b'],
              checklist: ['plan empty'],
            },
          ],
        },
      ],
    },
  };
}

class MemoryPlanka implements SeedClient {
  readonly boards = new Map<string, BoardView>();
  private seq = 1;
  readonly calls = {
    template: 0,
    lists: 0,
    labels: 0,
    cards: 0,
    tasks: 0,
    taskLists: 0,
    attachments: 0,
  };

  private next(prefix: string): string {
    this.seq += 1;
    return `${prefix}${this.seq}`;
  }

  private store(id: string): BoardView {
    const board = this.boards.get(id);
    if (!board) throw new Error(`no board ${id}`);
    return board;
  }

  async listBoards(projectId: string) {
    return [...this.boards.values()]
      .filter((board) => board.projectId === projectId)
      .map((board) => ({ id: board.id, name: board.name, projectId }));
  }

  async getBoard(boardId: string): Promise<BoardView> {
    return structuredClone(this.store(boardId));
  }

  async createFromTemplate(projectId: string, name: string): Promise<BoardView> {
    this.calls.template += 1;
    const lists = PROJECT_LISTS.map((listName, i) => ({
      id: this.next('l'),
      name: listName,
      position: (i + 1) * 65536,
    }));
    const labels = Object.keys(FIXED_LABELS).map((labelName, i) => ({
      id: this.next('lb'),
      name: labelName,
      position: (i + 1) * 65536,
    }));
    const first = lists[0];
    const board: BoardView = {
      id: this.next('b'),
      name,
      projectId,
      lists,
      labels,
      cards: first
        ? [
            {
              id: this.next('c'),
              name: `EPIC — ${name}`,
              description: 'epic, no deploy key',
              listId: first.id,
              position: 65536,
              labelIds: [],
              checklist: { id: null, items: [] },
            },
          ]
        : [],
    };
    this.boards.set(board.id, board);
    return structuredClone(board);
  }

  async createList(boardId: string, name: string, position: number) {
    this.calls.lists += 1;
    const list = { id: this.next('l'), name, position };
    this.store(boardId).lists.push(list);
    return list;
  }

  async createLabel(boardId: string, name: string, _color: string, position: number) {
    this.calls.labels += 1;
    const label = { id: this.next('lb'), name, position };
    this.store(boardId).labels.push(label);
    return { id: label.id, name };
  }

  async createCard(listId: string, name: string, description: string, position: number) {
    this.calls.cards += 1;
    const board = [...this.boards.values()].find((item) =>
      item.lists.some((list) => list.id === listId),
    );
    if (!board) throw new Error(`no list ${listId}`);
    const card: BoardCardView = {
      id: this.next('c'),
      name,
      description,
      listId,
      position,
      labelIds: [],
      checklist: { id: null, items: [] },
    };
    board.cards.push(card);
    return { id: card.id };
  }

  async addLabel(cardId: string, labelId: string) {
    this.calls.attachments += 1;
    const card = [...this.boards.values()]
      .flatMap((board) => board.cards)
      .find((item) => item.id === cardId);
    if (!card) throw new Error(`no card ${cardId}`);
    if (!card.labelIds.includes(labelId)) card.labelIds.push(labelId);
  }

  async createTaskList(cardId: string, _name: string, _position: number) {
    this.calls.taskLists += 1;
    const card = [...this.boards.values()]
      .flatMap((board) => board.cards)
      .find((item) => item.id === cardId);
    if (!card) throw new Error(`no card ${cardId}`);
    const id = this.next('tl');
    card.checklist.id = id;
    return { id };
  }

  async createTask(taskListId: string, name: string, _position: number) {
    this.calls.tasks += 1;
    const card = [...this.boards.values()]
      .flatMap((board) => board.cards)
      .find((item) => item.checklist.id === taskListId);
    if (!card) throw new Error(`no checklist ${taskListId}`);
    card.checklist.items.push(name);
    return { id: this.next('t') };
  }
}

const input = { customer: 'Acme', profile: 'mini', projectId: 'p1', dryRun: false };

test('azure-customer and gcp-hub match the schema, the seven phases, and the standard E2E card', () => {
  for (const name of ['azure-customer', 'gcp-hub'] as const) {
    const manifest = loadProfile(name);
    assert.deepEqual(validateInstallManifest(manifest), []);
    assert.equal(manifest.metadata.name, name);
    assert.deepEqual(
      manifest.spec.phases.map((phase) => phase.key),
      [...PHASE_KEYS],
    );
    const e2e = manifest.spec.phases
      .flatMap((phase) => phase.cards)
      .find((card) => card.key === 'p4-e2e');
    assert.ok(e2e, `${name} has p4-e2e`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const text = e2e!.checklist.join('\n');
    for (const phrase of E2E) assert.match(text, phrase, `${name} checklist`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(e2e!.verify?.id, 'e2e-standard');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(e2e!.owner, 'haa');
  }
});

test('the validator rejects a bad owner, a duplicate key, an unknown dependency, and a cycle', () => {
  const doc = loadProfile('azure-customer');
  const owner = structuredClone(doc) as InstallManifest;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  owner.spec.phases[0]!.cards[0]!.owner =
    'casey' as InstallManifest['spec']['phases'][0]['cards'][0]['owner'];
  assert.match(validateInstallManifest(owner).join(' '), /owner/);

  const extra = structuredClone(doc) as unknown as Record<string, unknown>;
  extra.note = 'no';
  assert.match(validateInstallManifest(extra).join(' '), /unexpected property note/);

  const dup = structuredClone(doc);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  dup.spec.phases[1]!.cards[0]!.key = dup.spec.phases[0]!.cards[0]!.key;
  assert.match(validateInstallManifest(dup).join(' '), /duplicate card key/);

  const missing = structuredClone(doc);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  missing.spec.phases[0]!.cards[0]!.dependsOn = ['not-a-card'];
  assert.match(validateInstallManifest(missing).join(' '), /unknown card not-a-card/);

  const cycle = structuredClone(doc);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const first = cycle.spec.phases[0]!.cards[0]!;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const second = cycle.spec.phases[0]!.cards[1]!;
  first.dependsOn = [second.key];
  second.dependsOn = [first.key];
  assert.match(validateInstallManifest(cycle).join(' '), /cycle/);

  const order = structuredClone(doc);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const swap = order.spec.phases[0]!;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  order.spec.phases[0] = order.spec.phases[1]!;
  order.spec.phases[1] = swap;
  assert.match(validateInstallManifest(order).join(' '), /phases must be/);
});

test('the packaged templates match deploy/templates when the repo is present', () => {
  const repo = join(here, '..', '..', '..', '..', '..', 'deploy', 'templates');
  if (!existsSync(repo)) return;
  const packaged = join(here, '..', '..', 'templates');
  for (const name of [
    'install-manifest.schema.json',
    'azure-customer.yaml',
    'gcp-hub.yaml',
    'spoke-deployment.yaml',
  ]) {
    assert.equal(
      readFileSync(join(packaged, name), 'utf8'),
      readFileSync(join(repo, name), 'utf8'),
      name,
    );
  }
});

test('spoke-deployment validates cleanly and enforces all 6 gated stages, owners, evidence, and DoD', () => {
  const manifest = loadProfile('spoke-deployment');
  assert.deepEqual(validateInstallManifest(manifest), []);
  assert.equal(manifest.metadata.name, 'spoke-deployment');
  assert.deepEqual(
    manifest.spec.phases.map((phase) => phase.key),
    [...SPOKE_DEPLOYMENT_PHASE_KEYS],
  );
  assert.equal(manifest.spec.phases.length, 6);

  const stageTitles = manifest.spec.phases.map((phase) => phase.title);
  for (const expectedTitle of [
    /Infrastructure/i,
    /Identity & SSO/i,
    /Chat/i,
    /Models & Agents/i,
    /Acceptance/i,
    /Handoff/i,
  ]) {
    assert.ok(
      stageTitles.some((title) => expectedTitle.test(title)),
      `missing stage title matching ${expectedTitle}`,
    );
  }

  for (const phase of manifest.spec.phases) {
    assert.ok(
      phase.cards.some((card) => Boolean(card.verify && card.verify.evidence.length > 0)),
      `stage ${phase.key} has at least one verify block with evidence`,
    );
  }

  const allText = [
    manifest.metadata.summary,
    ...manifest.spec.phases.flatMap((phase) =>
      phase.cards.flatMap((card) => [
        card.title,
        card.description,
        ...card.checklist,
        ...(card.verify?.evidence ?? []),
      ]),
    ),
  ].join('\n');

  for (const requiredPhrase of [
    /non-bot test user/i,
    /@mention/i,
    /\bDM\b/,
    /DM channels/i,
    /--deliver/i,
    /Argo/i,
    /watchdog/i,
    /agentToAgent/i,
    /dmPolicy/i,
    /groupPolicy/i,
    /Terraform/i,
    /standing Planka/i,
    /primary model/i,
    /§3c/,
    /agent-to-agent core seats/i,
    /§3d/,
    /channel DM\/group policy/i,
  ]) {
    assert.match(allText, requiredPhrase, `spoke-deployment covers ${requiredPhrase}`);
  }

  assert.doesNotMatch(
    allText,
    /does not yet emit an automated row/i,
    'spoke-deployment still claims test-spoke.sh has no DM/group policy row',
  );

  // Negative checks: missing stage, swapped stages, stage missing verify block, broken stage gate.
  const missingStage = structuredClone(manifest);
  missingStage.spec.phases.pop();
  assert.match(validateInstallManifest(missingStage).join(' '), /phases must be/);

  const swapped = structuredClone(manifest);
  // biome-ignore lint/style/noNonNullAssertion: test fixture has 6 stages
  const firstStage = swapped.spec.phases[0]!;
  // biome-ignore lint/style/noNonNullAssertion: test fixture has 6 stages
  swapped.spec.phases[0] = swapped.spec.phases[1]!;
  swapped.spec.phases[1] = firstStage;
  assert.match(validateInstallManifest(swapped).join(' '), /phases must be/);

  const noVerify = structuredClone(manifest);
  // biome-ignore lint/style/noNonNullAssertion: test fixture stage 2 has cards
  for (const card of noVerify.spec.phases[1]!.cards) delete card.verify;
  assert.match(validateInstallManifest(noVerify).join(' '), /must include at least one verify/);

  const unGated = structuredClone(manifest);
  // biome-ignore lint/style/noNonNullAssertion: test fixture stage 3 has cards
  for (const card of unGated.spec.phases[2]!.cards) card.dependsOn = [];
  assert.match(validateInstallManifest(unGated).join(' '), /must depend on a card from stage/);

  const extraUnGated = structuredClone(manifest);
  // biome-ignore lint/style/noNonNullAssertion: test fixture stage 2 exists
  extraUnGated.spec.phases[1]!.cards.push({
    key: 's2-rogue-ungated',
    title: 'Ungated card in Stage 2',
    description: 'Should be rejected because Stage 2..6 cards must declare dependsOn.',
    owner: 'hub-agent',
    dependsOn: [],
    checklist: ['should fail validation'],
  });
  assert.match(
    validateInstallManifest(extraUnGated).join(' '),
    /s2-rogue-ungated.*non-empty dependsOn/,
  );

  const forwardDep = structuredClone(manifest);
  // biome-ignore lint/style/noNonNullAssertion: test fixture stages 2 and 3 exist
  const stage3CardKey = forwardDep.spec.phases[2]!.cards[0]!.key;
  // biome-ignore lint/style/noNonNullAssertion: test fixture stage 2 exists
  forwardDep.spec.phases[1]!.cards.push({
    key: 's2-forward-dep',
    title: 'Forward-dependent card in Stage 2',
    description: 'Should be rejected because a card cannot depend on a later stage.',
    owner: 'hub-agent',
    dependsOn: [stage3CardKey],
    checklist: ['should fail validation'],
  });
  assert.match(
    validateInstallManifest(forwardDep).join(' '),
    /s2-forward-dep.*cannot depend on later stage/,
  );
});

test('a first run creates the board, lists, cards, and checklist; dry-run writes nothing', async () => {
  const memory = new MemoryPlanka();
  const preview = await seedInstall(mini(), memory, { ...input, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.written, false);
  assert.equal(preview.board.action, 'create');
  assert.equal(preview.board.name, 'Install · Acme');
  assert.equal(preview.counts.cards, 3);
  assert.deepEqual(memory.calls, {
    template: 0,
    lists: 0,
    labels: 0,
    cards: 0,
    tasks: 0,
    taskLists: 0,
    attachments: 0,
  });

  const seeded = await seedInstall(mini(), memory, input);
  assert.equal(seeded.written, true);
  assert.equal(seeded.board.action, 'create');
  assert.equal(seeded.counts.cards, 3);
  assert.equal(memory.calls.template, 1);
  assert.equal(memory.calls.cards, 3);
  assert.equal(memory.calls.lists, 2);
  assert.equal(memory.calls.tasks, 4);
  assert.equal(memory.calls.attachments, 3);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const board = [...memory.boards.values()][0]!;
  const keyed = board.cards.filter((card) => card.description.includes('<!-- deploy-key:'));
  assert.equal(keyed.length, 3);
  assert.match(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    keyed.find((card) => card.description.includes('deploy-key: p0-b'))!.description,
    /## Depends on\n- `p0-a` — Access/,
  );
  assert.ok(board.cards.some((card) => card.name.startsWith('EPIC')));
  assert.ok(board.labels.some((label) => label.name === 'owner:human-gate'));
});

test('a re-run adds no cards, tasks, labels, or lists', async () => {
  const memory = new MemoryPlanka();
  await seedInstall(mini(), memory, input);
  const before = { ...memory.calls };
  const again = await seedInstall(mini(), memory, input);
  assert.equal(again.board.action, 'reuse');
  assert.equal(again.counts.cards, 0);
  assert.equal(again.counts.tasks, 0);
  assert.equal(again.counts.lists, 0);
  assert.equal(again.counts.labels, 0);
  assert.equal(again.counts.labelAttachments, 0);
  assert.deepEqual(memory.calls, before);
  assert.equal(memory.boards.size, 1);
});

test('a partial re-run adds the missing card and the missing checklist item only', async () => {
  const memory = new MemoryPlanka();
  await seedInstall(mini(), memory, input);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const board = [...memory.boards.values()][0]!;
  const dropped = board.cards.findIndex((card) => card.description.includes('deploy-key: p0-b'));
  assert.ok(dropped >= 0);
  board.cards.splice(dropped, 1);
  const access = board.cards.find((card) => card.description.includes('deploy-key: p0-a'));
  assert.ok(access);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  access!.checklist.items = ['sign in'];
  const before = { ...memory.calls };

  const again = await seedInstall(mini(), memory, input);
  assert.equal(again.counts.cards, 1);
  assert.equal(again.cards.find((card) => card.key === 'p0-b')?.action, 'create');
  assert.equal(again.cards.find((card) => card.key === 'p0-a')?.action, 'reuse');
  assert.deepEqual(
    again.cards.find((card) => card.key === 'p0-a')?.checklist.map((item) => item.action),
    ['reuse', 'create'],
  );
  assert.equal(memory.calls.cards, before.cards + 1);
  assert.equal(memory.calls.template, before.template);
  assert.equal(memory.calls.lists, before.lists);
  const roles = board.cards.filter((card) => card.description.includes('deploy-key: p0-b'));
  assert.equal(roles.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.deepEqual(access!.checklist.items, ['sign in', 'record the owner']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.deepEqual(roles[0]!.checklist.items, ['roles visible']);
});

test('deploy_seed_board against Planka creates once and a second call does not duplicate', async () => {
  const fake = await new FakePlanka('key-seed').start();
  try {
    const resolver = new TenantResolver(
      new Map([['seed', { slug: 'seed', apiUrl: fake.apiUrl, apiKey: 'key-seed' }]]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const mcp = buildMcpServer('seed', resolver, true) as any;
    const call = (args: Record<string, unknown>) =>
      mcp._registeredTools.deploy_seed_board.handler(args, {});
    const dry = await call({
      customer: 'Tenant A Energy',
      profile: 'azure-customer',
      dryRun: true,
    });
    assert.equal(dry.isError, undefined);
    assert.equal(dry.structuredContent.written, false);
    assert.equal(dry.structuredContent.profile, 'azure-customer');
    assert.ok(dry.structuredContent.counts.cards > 10);
    assert.equal(fake.seen.length, 0, 'dry-run with no board does not call Planka');

    const first = await call({
      customer: 'Tenant A Energy',
      profile: 'azure-customer',
      projectId: 'p1',
    });
    assert.equal(first.isError, undefined, first.content?.[0]?.text);
    assert.equal(first.structuredContent.written, true);
    assert.equal(first.structuredContent.board.action, 'create');
    const created = first.structuredContent.counts.cards;
    assert.ok(created > 10);

    const second = await call({
      customer: 'Tenant A Energy',
      profile: 'azure-customer',
      projectId: 'p1',
    });
    assert.equal(second.isError, undefined, second.content?.[0]?.text);
    assert.equal(second.structuredContent.board.action, 'reuse');
    assert.equal(second.structuredContent.counts.cards, 0);
    assert.equal(second.structuredContent.counts.tasks, 0);
    assert.equal(second.structuredContent.counts.lists, 0);
    assert.equal(second.structuredContent.counts.labelAttachments, 0);
    assert.equal(
      fake.seen.filter((row) => row.method === 'POST' && row.path === '/projects/p1/boards').length,
      1,
    );

    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const readOnly = buildMcpServer('seed', resolver, false) as any;
    const denied = await readOnly._registeredTools.deploy_seed_board.handler(
      { customer: 'Tenant A Energy', profile: 'azure-customer', projectId: 'p1' },
      {},
    );
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /MCP_PLANKA_ALLOW_WRITES/);
  } finally {
    fake.stop();
  }
});

test('deploy_seed_board seeds spoke-deployment with 6 gated stages idempotently', async () => {
  const fake = await new FakePlanka('key-spoke-seed').start();
  try {
    const resolver = new TenantResolver(
      new Map([['hub', { slug: 'hub', apiUrl: fake.apiUrl, apiKey: 'key-spoke-seed' }]]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing test pattern
    const mcp = buildMcpServer('hub', resolver, true) as any;
    const call = (args: Record<string, unknown>) =>
      mcp._registeredTools.deploy_seed_board.handler(args, {});

    const dry = await call({
      customer: 'Acme Spoke',
      profile: 'spoke-deployment',
      dryRun: true,
    });
    assert.equal(dry.isError, undefined, dry.content?.[0]?.text);
    assert.equal(dry.structuredContent.written, false);
    assert.equal(dry.structuredContent.profile, 'spoke-deployment');
    assert.equal(dry.structuredContent.lists.length, 6);
    assert.ok(dry.structuredContent.counts.cards >= 6);

    const first = await call({
      customer: 'Acme Spoke',
      profile: 'spoke-deployment',
      projectId: 'p1',
    });
    assert.equal(first.isError, undefined, first.content?.[0]?.text);
    assert.equal(first.structuredContent.written, true);
    assert.equal(first.structuredContent.board.action, 'create');
    assert.equal(first.structuredContent.lists.length, 6);

    const second = await call({
      customer: 'Acme Spoke',
      profile: 'spoke-deployment',
      projectId: 'p1',
    });
    assert.equal(second.isError, undefined, second.content?.[0]?.text);
    assert.equal(second.structuredContent.board.action, 'reuse');
    assert.equal(second.structuredContent.counts.cards, 0);
    assert.equal(second.structuredContent.counts.lists, 0);
    assert.equal(second.structuredContent.counts.tasks, 0);
  } finally {
    fake.stop();
  }
});
