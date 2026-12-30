import assert from 'node:assert/strict';
import test from 'node:test';
import { Runners } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};
const REPO = 'example-org/fleet';
const CARD = 'https://boards.example.test/cards/15';
const ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.com',
  subject: 'admin-sub',
  mfa: true,
};
const ASSISTANT = {
  kind: 'assistant',
  role: 'hub-admin',
  binding: 'hub',
  email: 'bot@example.com',
};
const ASSISTANT_HUMAN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'bot@example.com',
  subject: 'bot-sub',
};

function description(owns = 'docs/**', runner = 'coding') {
  return [
    '## BRIEF',
    'Write the release note for the card.',
    'Source: example-org/fleet:docs/status/note.md',
    '## SCOPE',
    `repo: ${REPO}`,
    'base: main',
    'owns:',
    `- ${owns}`,
    'agent: engineering',
    '## VERIFY',
    '- the note names the card',
    '## BUDGET',
    'budget_usd: 8',
    'timeout_seconds: 900',
    'tier: budget',
    `runner: ${runner}`,
  ].join('\n');
}

function setup({
  flag = false,
  owns = 'docs/**',
  listName = 'In Progress',
  cardName = '',
  labels = [],
  includedLabels = null,
  cardLabels = null,
  boardLabels = null,
  labelLookupFails = false,
  labelIds = null,
  runner = 'coding',
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const cards = {
    async call(_slug, tool, args) {
      if (tool === 'planka_list_lists') {
        return { lists: [{ id: 'l1', name: listName }] };
      }
      if (tool === 'planka_list_labels') {
        if (labelLookupFails) throw new Error('labels unavailable');
        return { boardId: args.boardId, labels: boardLabels || [] };
      }
      if (tool !== 'planka_get_card') throw new Error('unexpected');
      return {
        item: {
          id: args.cardId,
          boardId: 'b1',
          listId: 'l1',
          description: description(owns, runner),
          ...(cardName ? { name: cardName } : {}),
          ...(labels.length ? { labels } : {}),
          ...(labelIds ? { labelIds } : {}),
        },
        included: {
          lists: [{ id: 'l1', name: listName }],
          ...(includedLabels ? { labels: includedLabels } : {}),
          ...(cardLabels ? { cardLabels } : {}),
        },
      };
    },
  };
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github: new FakeGitHubApp(),
    cards,
    jobTemplate: TEMPLATE,
    llmKeys: {
      enabled: true,
      async mint() {
        return {
          alias: 'runner-test',
          key: 'sk-test',
          budgetUsd: 8,
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
    },
    config: {
      allowedRepos: [REPO],
      hubSlug: 'hub',
      timeoutSeconds: 1800,
      llm: { enabled: true },
      instructionDispatchEnabled: flag,
      assistantAccounts: ['bot@example.com'],
    },
  });
  return { runners, audit };
}

const AGENT = { kind: 'hub-agent', slug: 'hub', persona: 'engineering' };

test('flag off keeps main behaviour: hub-agent can dispatch a review-list card', async () => {
  const { runners } = setup({ flag: false, listName: 'Human Review' });
  const created = await runners.dispatchCard({ card: CARD }, AGENT, { slug: 'hub' });
  assert.ok(created?.id);
});

test('flag on refuses hub-agent dispatch of a non-topology review-list card', async () => {
  const { runners } = setup({ flag: true, listName: 'Human Review' });
  await assert.rejects(
    () => runners.dispatchCard({ card: CARD }, AGENT, { slug: 'hub' }),
    (err) => err.status === 403 && /review list/.test(err.message),
  );
});

test('flag on fails closed when the card list cannot be read', async () => {
  const { runners } = setup({ flag: true, listName: 'Human Review' });
  runners.cards = {
    async call(_slug, tool, args) {
      if (tool === 'planka_get_card') {
        return { item: { id: args.cardId, description: description() } };
      }
      throw new Error('planka unavailable');
    },
  };
  await assert.rejects(
    () => runners.dispatchCard({ card: CARD }, AGENT, { slug: 'hub' }),
    (err) => err.status === 403 && /could not be read/.test(err.message),
  );
});

test('instruction dispatch does not skip the hop when approval.instructed cannot be written', async () => {
  const { runners } = setup({ flag: true, listName: 'Human Review' });
  runners.audit = {
    async append() {
      throw new Error('audit down');
    },
  };
  await assert.rejects(
    () =>
      runners.dispatchCard({ card: CARD }, ADMIN, {
        slug: 'hub',
        instruction: true,
        surface: 'pulse-assistant',
      }),
    (err) => err.status === 503,
  );
});

test('verified admin dispatch without instruction does not record approval.instructed', async () => {
  const { runners, audit } = setup({ flag: true, listName: 'Human Review' });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: false,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('verified admin T1 instruction skips the review-list hop when the flag is on', async () => {
  const { runners, audit } = setup({ flag: true, listName: 'Human Review' });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.ok(audit.events.some((e) => e.event === 'approval.instructed'));
  assert.equal(created.task?.draft, true);
});

test('instruction dispatch keeps the ordinary path when the flag is off', async () => {
  const { runners, audit } = setup({ flag: false, listName: 'Human Review' });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a human-only labeled card does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    cardLabels: [{ id: 'cl1', cardId: '15', labelId: 'lb1' }],
    boardLabels: [{ id: 'lb1', name: 'human-only', color: 'berry-red' }],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('flag on still lets an assistant-account human dispatch a card that is not on review', async () => {
  const { runners } = setup({ flag: true, listName: 'In Progress' });
  const created = await runners.dispatchCard({ card: CARD }, ASSISTANT_HUMAN, {
    slug: 'hub',
    instruction: true,
  });
  assert.ok(created?.id);
});

test('assistant principal cannot skip the review-list hop', async () => {
  const { runners } = setup({ flag: true, listName: 'Human Review' });
  await assert.rejects(
    () =>
      runners.dispatchCard({ card: CARD }, ASSISTANT, {
        slug: 'hub',
        instruction: true,
      }),
    (err) => err.status === 403,
  );
});

test('protected path instruction dispatch does not skip a gate', async () => {
  const { runners, audit } = setup({
    flag: true,
    owns: 'services/control-api/src/auth.js',
    listName: 'Human Review',
  });
  await assert.rejects(
    () => runners.dispatchCard({ card: CARD }, AGENT, { slug: 'hub' }),
    (err) => err.status === 403 && /review list/.test(err.message),
  );
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('decommission instruction dispatch does not skip the review-list hop', async () => {
  const { runners, audit } = setup({
    flag: true,
    owns: 'docs/decommission-notes.md',
    listName: 'Human Review',
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a recorded card label link named coder still gets the instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    cardLabels: [{ id: 'cl1', cardId: '15', labelId: 'lb1' }],
    boardLabels: [{ id: 'lb1', name: 'coder', color: 'berry-red' }],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    true,
  );
});

test('a decommission-labeled card does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    cardLabels: [{ id: 'cl1', cardId: '15', labelId: 'lb1' }],
    boardLabels: [{ id: 'lb1', name: 'decommission', color: 'berry-red' }],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('an unresolved label id is not treated as a label name', async () => {
  const { resolveCardLabelNames } = await import('../src/runners.js');
  const resolved = resolveCardLabelNames({ id: '15', labelIds: ['lb-decom'] }, { included: {} });
  assert.equal(resolved.unresolved, true);
  assert.deepEqual(resolved.names, []);
});

test('a label id is not resolved by matching another label name', async () => {
  const { resolveCardLabelNames } = await import('../src/runners.js');
  const resolved = resolveCardLabelNames(
    { id: '15', labelIds: ['coder'] },
    { included: { labels: [{ id: 'lb1', name: 'coder' }] } },
  );
  assert.equal(resolved.unresolved, true);
  assert.deepEqual(resolved.names, []);
});

test('a label id that the board names decommission does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    labelIds: ['lb-decom'],
    boardLabels: [{ id: 'lb-decom', name: 'decommission', color: 'berry-red' }],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('an empty board label lookup does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    labelIds: ['lb1'],
    boardLabels: [],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a subagent instruction does not skip the review-list hop', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    runner: 'subagent',
  });
  await runners
    .dispatchCard({ card: CARD }, ADMIN, {
      slug: 'hub',
      instruction: true,
      surface: 'pulse-assistant',
    })
    .catch(() => {});
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a failed board label lookup does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    cardLabels: [{ id: 'cl1', cardId: '15', labelId: 'lb1' }],
    labelLookupFails: true,
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a decommission-titled card does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    cardName: 'Decommission the retired spoke',
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('topology change still requires the review card', async () => {
  const { runners } = setup({ flag: true, owns: 'roster.yaml', listName: 'In Progress' });
  await assert.rejects(
    () =>
      runners.dispatchCard({ card: CARD }, ADMIN, {
        slug: 'hub',
        instruction: true,
      }),
    (err) => err.status === 403 && /review card|Human Review/.test(err.message),
  );
});

test('flag on allows topology dispatch when the card is on Human Review', async () => {
  const { runners } = setup({ flag: true, owns: 'roster.yaml', listName: 'Human Review' });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
  });
  assert.ok(created?.id);
});

test('T2 merge and T2 rollout never proceed on instruction or Auto mode', async () => {
  const { classifyActionTier, evaluateEscalationPolicy } = await import('../src/approval-tiers.js');
  for (const actionId of ['merge-pr', 'aks-rollout-restart', 'site-publish', 'terraform-apply']) {
    const cls = classifyActionTier({ actionId });
    assert.ok(cls.tier === 'T2' || cls.tier === 'T3_VERIFIED' || cls.tier === 'T3_ATTENDED');
    const auto = evaluateEscalationPolicy({ classification: cls, autoModeEnabled: true });
    assert.equal(auto.allowAuto, false, actionId);
  }
  const { runners, audit } = setup({
    flag: true,
    owns: 'services/control-api/src/auth.js',
    listName: 'Human Review',
  });
  await assert.rejects(
    () => runners.dispatchCard({ card: CARD }, AGENT, { slug: 'hub' }),
    (err) => err.status === 403,
  );
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a label object with an unknown id is unresolved even when it carries a name', async () => {
  const { resolveCardLabelNames } = await import('../src/runners.js');
  const resolved = resolveCardLabelNames(
    { id: '15', labels: [{ id: 'lb-missing', name: 'coder' }] },
    { included: { labels: [{ id: 'lb1', name: 'coder' }] } },
  );
  assert.equal(resolved.unresolved, true);
  assert.deepEqual(resolved.names, []);
});

test('a label object uses the board name for its id, not a mismatched attached name', async () => {
  const { resolveCardLabelNames } = await import('../src/runners.js');
  const resolved = resolveCardLabelNames(
    { id: '15', labels: [{ id: 'lb1', name: 'coder' }] },
    { included: { labels: [{ id: 'lb1', name: 'decommission' }] } },
  );
  assert.equal(resolved.unresolved, false);
  assert.deepEqual(resolved.names, ['decommission']);
});

test('an unknown labeled id with an attached name does not get an instruction skip', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    labels: [{ id: 'lb-missing', name: 'coder' }],
    boardLabels: [{ id: 'lb1', name: 'coder', color: 'berry-red' }],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('a mismatched label name does not hide a decommission board label', async () => {
  const { runners, audit } = setup({
    flag: true,
    listName: 'Human Review',
    labels: [{ id: 'lb1', name: 'coder' }],
    boardLabels: [{ id: 'lb1', name: 'decommission', color: 'berry-red' }],
  });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('instruction dispatch does not audit a skip when the card is not on review', async () => {
  const { runners, audit } = setup({ flag: true, listName: 'In Progress' });
  const created = await runners.dispatchCard({ card: CARD }, ADMIN, {
    slug: 'hub',
    instruction: true,
    surface: 'pulse-assistant',
  });
  assert.ok(created?.id);
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});

test('instruction dispatch does not audit a skip when the card list cannot be read', async () => {
  const { runners, audit } = setup({ flag: true, listName: 'Human Review' });
  runners.cards = {
    async call(_slug, tool, args) {
      if (tool === 'planka_get_card') {
        return { item: { id: args.cardId, description: description() } };
      }
      throw new Error('planka unavailable');
    },
  };
  await assert.rejects(
    () =>
      runners.dispatchCard({ card: CARD }, ADMIN, {
        slug: 'hub',
        instruction: true,
        surface: 'pulse-assistant',
      }),
    (err) => err.status === 403 && /could not be read/.test(err.message),
  );
  assert.equal(
    audit.events.some((e) => e.event === 'approval.instructed'),
    false,
  );
});
