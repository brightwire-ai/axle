import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHubTopologyOwns, Runners, validateRunnerInput } from '../src/runners.js';

const HUB_CARD_ID = '900000000000000001';

test('#74 assertHubTopologyOwns accepts both Admin Review and legacy Human Review while refusing In Progress / Ready / missing card', () => {
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['bootstrap/**', 'roster.yaml', 'versions.yaml', 'hub/values.yaml'], {
      slug: 'hub',
      cardId: HUB_CARD_ID,
      cardList: 'Admin Review',
    }),
  );
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['bootstrap/**', 'roster.yaml'], {
      slug: 'hub',
      cardId: HUB_CARD_ID,
      cardList: 'Human Review',
    }),
  );
  assert.throws(
    () =>
      assertHubTopologyOwns(['bootstrap/**'], {
        slug: 'hub',
        cardId: HUB_CARD_ID,
        cardList: 'In Progress',
      }),
    (err) =>
      err.status === 403 && /Admin Review/.test(err.message) && /Human Review/.test(err.message),
  );
  assert.throws(
    () =>
      assertHubTopologyOwns(['bootstrap/**'], {
        slug: 'hub',
        cardId: null,
        cardList: null,
      }),
    (err) => err.status === 403,
  );
});

test('#74 ordering: OWNS outside repo path policy fails immediately with 403 and ZERO Planka RPC calls before topology check', async () => {
  const audits = [];
  let plankaCalls = 0;
  const fakeKube = {
    jobs: [],
    async createJob(j) {
      this.jobs.push(j);
    },
  };
  const fakePool = {
    tables: { runners: [] },
    async query() {
      return { rows: [], rowCount: 0 };
    },
  };

  const runners = new Runners({
    pool: fakePool,
    kube: fakeKube,
    github: {},
    audit: {
      async append(e) {
        audits.push(e);
      },
    },
    cards: {
      async call() {
        plankaCalls += 1;
        return {
          item: { id: HUB_CARD_ID, listId: 'l1' },
          included: { lists: [{ id: 'l1', name: 'In Progress' }] },
        };
      },
    },
    config: {
      hubSlug: 'hub',
      namespace: 'runners',
      jobTemplatePath: '/dev/null',
      image: 'example.invalid/runner:test',
      controlApiUrl: 'http://control-api.internal',
      bootstrapSecret: 'test-bootstrap-secret-1234',
      allowedRepos: ['example-org/platform'],
      repoPolicies: {
        'example-org/platform': {
          paths: ['docs/**'],
          ops: ['write'],
        },
      },
      llmEnabled: true,
    },
  });

  // Card OWNS ['bootstrap/**'] (a C72 hub topology path!), while repo policy allows ONLY ['docs/**'].
  const input = validateRunnerInput(
    {
      repo: 'example-org/platform',
      title: 'Out-of-policy topology owns test',
      reason: 'Verify path policy runs before Planka topology lookup',
      cardId: HUB_CARD_ID,
      owns: ['bootstrap/**'],
      task: {
        kind: 'llm',
        brief:
          'Update docs safely while verifying runner path policy enforcement before topology check',
        acceptance: ['docs updated'],
      },
    },
    {
      allowedRepos: ['example-org/platform'],
      repoPolicies: {
        'example-org/platform': { paths: ['docs/**'], ops: ['write'] },
      },
      llmEnabled: true,
    },
  );

  await assert.rejects(
    runners.create({ ...input, owns: ['bootstrap/**'] }, { kind: 'hub' }, { slug: 'hub' }),
    (err) => err.status === 403 && /outside the runner path policy/.test(err.message),
  );
  assert.equal(plankaCalls, 0, 'path policy violation must refuse BEFORE any Planka RPC call');
  assert.equal(fakeKube.jobs.length, 0, 'zero Jobs created on refusal');
  assert.ok(
    audits.some(
      (e) => e.event === 'runner.owns-policy-refused' && e.data?.reason === 'owns_outside_policy',
    ),
    'path policy refusal must emit audit event',
  );
});

test('#74 topology check: OWNS inside policy passes on Admin Review and legacy Human Review and refuses In Progress', async () => {
  const mkRunners = (listName) => {
    let plankaCalls = 0;
    const runners = new Runners({
      pool: {
        async query() {
          return { rows: [], rowCount: 0 };
        },
      },
      kube: {
        jobs: [],
        async createJob(j) {
          this.jobs.push(j);
        },
      },
      audit: { async append() {} },
      cards: {
        async call() {
          plankaCalls += 1;
          return {
            item: { id: HUB_CARD_ID, listId: 'l1' },
            included: { lists: [{ id: 'l1', name: listName }] },
          };
        },
      },
      config: {
        hubSlug: 'hub',
        namespace: 'runners',
        image: 'example.invalid/runner:test',
        controlApiUrl: 'http://control-api.internal',
        bootstrapSecret: 'test-bootstrap-secret-1234',
        allowedRepos: ['example-org/platform'],
        repoPolicies: {
          'example-org/platform': { paths: ['bootstrap/**'], ops: ['write'] },
        },
        llmEnabled: true,
      },
    });
    return { runners, getCalls: () => plankaCalls };
  };

  // In Progress -> refuses at topology check (after policy passes)
  const inProg = mkRunners('In Progress');
  await assert.rejects(
    inProg.runners.refuseHubTopologyOwns(['bootstrap/**'], { slug: 'hub', cardId: HUB_CARD_ID }),
    (err) => err.status === 403 && /In Progress/.test(err.message),
  );
  assert.equal(inProg.getCalls(), 1);

  // Admin Review -> allowed!
  const adminRev = mkRunners('Admin Review');
  await assert.doesNotReject(
    adminRev.runners.refuseHubTopologyOwns(['bootstrap/**'], { slug: 'hub', cardId: HUB_CARD_ID }),
  );
  assert.equal(adminRev.getCalls(), 1);

  // Legacy Human Review -> allowed!
  const humanRev = mkRunners('Human Review');
  await assert.doesNotReject(
    humanRev.runners.refuseHubTopologyOwns(['bootstrap/**'], { slug: 'hub', cardId: HUB_CARD_ID }),
  );
  assert.equal(humanRev.getCalls(), 1);
});
