import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const patchSrc = fileURLToPath(new URL('./axle-session-tool-isolation.mjs', import.meta.url));
let tempDir = '';
let allowFn = null;

const entries = new Map();
const participants = new Map();
let participantsReturnOverride;

before(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'axle-sti-unit-'));
  copyFileSync(patchSrc, join(tempDir, 'axle-session-tool-isolation.mjs'));
  writeFileSync(
    join(tempDir, 'session-accessor.sqlite-entry-availability-IIDVGcDu.mjs'),
    `export function t({ sessionKey }) {
      return globalThis.__stiStub.loadEntry(sessionKey);
    }\n`,
  );
  writeFileSync(
    join(tempDir, 'session-accessor.sqlite-participant-read-C1odPdJm.mjs'),
    `export function t({ sessionKey }) {
      return globalThis.__stiStub.listParticipants(sessionKey);
    }\n`,
  );
  writeFileSync(
    join(tempDir, 'session-participant-identity-DMHSks5_.mjs'),
    `export function n(identity) {
      return identity?.type === 'remote' ? 'remote' : 'local';
    }\n`,
  );
  globalThis.__stiStub = {
    loadEntry(sessionKey) {
      if (!entries.has(sessionKey)) return { found: false };
      return { found: true, value: { entry: entries.get(sessionKey) } };
    },
    listParticipants(sessionKey) {
      if (participantsReturnOverride !== undefined) return participantsReturnOverride;
      // The real reader omits the key when the session has zero rows.
      const rows = participants.get(sessionKey);
      if (!Array.isArray(rows) || rows.length === 0) return new Map();
      return new Map([[sessionKey, rows]]);
    },
  };
  const mod = await import(pathToFileURL(join(tempDir, 'axle-session-tool-isolation.mjs')).href);
  allowFn = mod.sessionToolParticipantsAllow;
});

after(() => {
  delete globalThis.__stiStub;
  delete process.env.AXLE_SESSION_TOOL_ISOLATION;
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function reset() {
  entries.clear();
  participants.clear();
  participantsReturnOverride = undefined;
  process.env.AXLE_SESSION_TOOL_ISOLATION = '1';
}

const REQUESTER_DIRECT = 'agent:main:msteams:direct:alice';
const REQUESTER_CHANNEL = 'agent:main:msteams:channel:general';
const WORD_MAIN = 'agent:word:main';

test('flag unset or 0 leaves guard off (returns true immediately)', () => {
  reset();
  delete process.env.AXLE_SESSION_TOOL_ISOLATION;
  assert.equal(
    allowFn({
      requesterSessionKey: REQUESTER_DIRECT,
      targetSessionKey: 'agent:other:msteams:direct:bob',
    }),
    true,
  );
  process.env.AXLE_SESSION_TOOL_ISOLATION = '0';
  assert.equal(
    allowFn({
      requesterSessionKey: REQUESTER_DIRECT,
      targetSessionKey: 'agent:other:msteams:direct:bob',
    }),
    true,
  );
});

test('allows cross-agent handoff from Teams direct and channel to unbound machine-only main (repeat calls)', () => {
  reset();
  entries.set(WORD_MAIN, { chatType: 'direct' });
  participants.set(WORD_MAIN, []);
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
    true,
  );
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
    true,
  );
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_CHANNEL, targetSessionKey: WORD_MAIN }),
    true,
  );
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_CHANNEL, targetSessionKey: WORD_MAIN }),
    true,
  );

  participants.set(WORD_MAIN, [
    { identity: { type: 'agent', id: 'router-agent' } },
    { identity: { type: 'observation', senderKind: 'agent', id: 'peer-agent' } },
  ]);
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
    true,
  );
});

test('denies same-agent main and cross-agent :direct: / :dm: keys', () => {
  reset();
  const sameMain = 'agent:main:main';
  entries.set(sameMain, { chatType: 'direct' });
  participants.set(sameMain, [{ identity: { type: 'agent', id: 'router-agent' } }]);
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: sameMain }),
    false,
  );

  for (const key of ['agent:word:msteams:direct:u', 'agent:word:msteams:dm:u']) {
    entries.set(key, { chatType: 'direct' });
    participants.set(key, [{ identity: { type: 'agent', id: 'router-agent' } }]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: key }),
      false,
      key,
    );
  }
});

test('denies unbound machine main when any external routing metadata is present or malformed', () => {
  const routingCases = [
    { chatType: 'direct', channel: 'msteams' },
    { chatType: 'direct', lastChannel: 'msteams' },
    { chatType: 'direct', lastTo: 'user:123' },
    { chatType: 'direct', lastAccountId: 'acct-1' },
    { chatType: 'direct', lastThreadId: 't-1' },
    { chatType: 'direct', groupId: 'grp-1' },
    { chatType: 'direct', groupChannel: '#eng' },
    { chatType: 'direct', space: 'space-1' },
    { chatType: 'direct', subject: 'topic' },
    { chatType: 'direct', deliveryContext: { channel: 'msteams' } },
    { chatType: 'direct', deliveryContext: { chatType: 'direct' } },
    { chatType: 'direct', deliveryContext: 'malformed' },
    { chatType: 'direct', origin: { provider: 'msteams' } },
    { chatType: 'direct', origin: { chatType: 'direct' } },
    { chatType: 'direct', origin: ['malformed'] },
    { chatType: 'direct', channel: {} },
    { chatType: 'direct', lastTo: 42 },
    { chatType: 'direct', deliveryContext: { to: [] } },
    { chatType: 'direct', deliveryContext: { route: 'external' } },
    { chatType: 'direct', origin: { routingToken: 'x' } },
    { chatType: 'direct', route: { channel: 'fixturechat' } },
    { chatType: 'direct', route: 'malformed' },
    {
      chatType: 'direct',
      delivery: {
        kind: 'external',
        route: { channel: 'fixturechat', target: { to: 'fixture-peer' } },
        context: { channel: 'fixturechat', to: 'fixture-peer' },
        origin: { provider: 'fixturechat', to: 'fixture-peer' },
      },
    },
    { chatType: 'direct', delivery: { kind: 'external' } },
    { chatType: 'direct', delivery: { kind: 'future-kind' } },
    { chatType: 'direct', delivery: { kind: 'None' } },
    { chatType: 'direct', delivery: {} },
    { chatType: 'direct', delivery: { kind: 'none', route: { channel: 'fixturechat' } } },
    { chatType: 'direct', delivery: { kind: 'internal', context: { to: 'fixture-peer' } } },
    { chatType: 'direct', delivery: [{ kind: 'none' }] },
    { chatType: 'direct', delivery: 'none' },
    { chatType: 'direct', delivery: null },
  ];
  for (const entry of routingCases) {
    reset();
    entries.set(WORD_MAIN, entry);
    // One machine row, so only the routing metadata can cause the denial.
    participants.set(WORD_MAIN, [{ identity: { type: 'agent', id: 'router-agent' } }]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
      JSON.stringify(entry),
    );
  }
});

test('denies unbound machine main when any non-agent participant exists or read fails', () => {
  const trailingHole = [{ identity: { type: 'agent', id: 'router-agent' } }];
  trailingHole.length = 2;
  const leadingHole = [];
  leadingHole[1] = { identity: { type: 'agent', id: 'router-agent' } };
  const badParticipants = [
    [{ identity: { type: 'profile', id: 'alice' } }],
    [{ identity: { type: 'remote', id: 'alice' } }],
    [{ identity: { type: 'observation', senderKind: 'human', id: 'alice' } }],
    [{ identity: { type: 'observation', senderKind: 'bot', id: 'bot-1' } }],
    [{ identity: { type: 'observation', senderKind: 'unknown', id: 'unk-1' } }],
    [{ identity: { type: 'legacy', id: 'leg-1' } }],
    [{ identity: { type: 'agent', id: 'router' } }, { identity: { type: 'profile', id: 'alice' } }],
    new Array(1),
    trailingHole,
    leadingHole,
  ];
  for (const rows of badParticipants) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct' });
    participants.set(WORD_MAIN, rows);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
      JSON.stringify(rows),
    );
  }

  reset();
  entries.set(WORD_MAIN, { chatType: 'direct' });
  participantsReturnOverride = null;
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
    false,
  );

  for (const badMap of [
    new Map([['agent:other:main', []]]),
    new Map([[WORD_MAIN, []]]),
    new Map([[WORD_MAIN, null]]),
    { get: () => [] },
    { get: () => undefined, has: () => false, size: 0 },
    [],
  ]) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct' });
    participantsReturnOverride = badMap;
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
    );
  }
});

test('preserves private human DM and unsafe context isolation', () => {
  reset();
  const aliceDm = REQUESTER_DIRECT;
  const bobDm = 'agent:main:msteams:direct:bob';
  entries.set(aliceDm, { chatType: 'direct' });
  entries.set(bobDm, { chatType: 'direct' });
  participants.set(aliceDm, [{ identity: { type: 'profile', id: 'alice' } }]);
  participants.set(bobDm, [{ identity: { type: 'profile', id: 'bob' } }]);
  assert.equal(allowFn({ requesterSessionKey: aliceDm, targetSessionKey: aliceDm }), true);
  assert.equal(allowFn({ requesterSessionKey: aliceDm, targetSessionKey: bobDm }), false);
  for (const unsafe of [
    'agent:word:msteams:group:g1',
    'agent:word:msteams:channel:c1',
    'agent:word:msteams:explicit:e1',
    'global',
  ]) {
    assert.equal(
      allowFn({ requesterSessionKey: aliceDm, targetSessionKey: unsafe }),
      false,
      unsafe,
    );
  }
});

test('allows zero-row machine main only when the real reader shape and the entry agree', () => {
  for (const entry of [
    { chatType: 'direct' },
    { chatType: 'direct', delivery: { kind: 'none' } },
    { chatType: 'direct', delivery: { kind: 'internal' } },
    { chatType: 'direct', delivery: { kind: 'none' }, participants: [], participantCount: 0 },
  ]) {
    reset();
    entries.set(WORD_MAIN, entry);
    participantsReturnOverride = new Map();
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      true,
      JSON.stringify(entry),
    );
  }

  const sparse = [];
  sparse.length = 1;
  for (const entry of [
    { chatType: 'direct', participants: [{ identity: { type: 'agent', id: 'router-agent' } }] },
    { chatType: 'direct', participants: [{ identity: { type: 'profile', id: 'alice' } }] },
    { chatType: 'direct', participants: sparse },
    { chatType: 'direct', participants: 'malformed' },
    { chatType: 'direct', participants: {} },
    { chatType: 'direct', participants: null },
    { chatType: 'direct', participantCount: 1 },
    { chatType: 'direct', participantCount: '0' },
    { chatType: 'direct', participantCount: null },
    { chatType: 'direct', participantCount: Number.NaN },
    { chatType: 'direct', participants: [], participantCount: 2 },
  ]) {
    reset();
    entries.set(WORD_MAIN, entry);
    participantsReturnOverride = new Map();
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
      JSON.stringify(entry),
    );
  }

  // A zero-row :direct: key and a same-agent main stay closed.
  for (const key of ['agent:word:msteams:direct:u', 'agent:word:msteams:dm:u', 'agent:main:main']) {
    reset();
    entries.set(key, { chatType: 'direct', delivery: { kind: 'none' } });
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: key }),
      false,
      key,
    );
  }
});

test('allows stored delivery none or internal with machine-only rows', () => {
  for (const delivery of [{ kind: 'none' }, { kind: 'internal' }]) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct', delivery });
    participants.set(WORD_MAIN, [{ identity: { type: 'agent', id: 'router-agent' } }]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      true,
      JSON.stringify(delivery),
    );
  }
});

test('denies unbound machine main that has a parent or spawn link', () => {
  for (const link of [
    { parentSessionKey: 'agent:other:main' },
    { spawnedBy: 'agent:other:main' },
    { parentSessionKey: REQUESTER_DIRECT },
    { spawnedBy: REQUESTER_DIRECT },
    { parentSessionKey: 42 },
    { spawnedBy: {} },
    { parentSessionKey: ['agent:other:main'] },
    { spawnedBy: true },
  ]) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct', delivery: { kind: 'none' }, ...link });
    participants.set(WORD_MAIN, [{ identity: { type: 'agent', id: 'router-agent' } }]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
      JSON.stringify(link),
    );
  }
  for (const link of [{ parentSessionKey: '' }, { spawnedBy: '  ' }, { parentSessionKey: null }]) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct', delivery: { kind: 'none' }, ...link });
    participants.set(WORD_MAIN, [{ identity: { type: 'agent', id: 'router-agent' } }]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      true,
      JSON.stringify(link),
    );
  }
});

test('denies a machine main whose entry projection contradicts its rows', () => {
  const agentRow = { identity: { type: 'agent', id: 'router-agent' } };
  const sparse = [];
  sparse.length = 1;
  for (const projection of [
    { participants: [{ identity: { type: 'profile', id: 'bob' } }], participantCount: 1 },
    { participants: 'malformed', participantCount: 1 },
    { participants: [agentRow], participantCount: 2 },
    { participantCount: 1 },
    { participants: [] },
    { participantCount: 0 },
    { participants: [], participantCount: 0 },
    { participants: sparse },
  ]) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct', delivery: { kind: 'none' }, ...projection });
    participants.set(WORD_MAIN, [agentRow]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
      JSON.stringify(projection),
    );
  }
  reset();
  entries.set(WORD_MAIN, {
    chatType: 'direct',
    delivery: { kind: 'none' },
    participants: [agentRow],
    participantCount: 1,
  });
  participants.set(WORD_MAIN, [agentRow]);
  assert.equal(
    allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
    true,
  );
  for (const id of ['', undefined, 42]) {
    reset();
    entries.set(WORD_MAIN, { chatType: 'direct', delivery: { kind: 'none' } });
    participants.set(WORD_MAIN, [{ identity: { type: 'agent', id } }]);
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: WORD_MAIN }),
      false,
      String(id),
    );
  }
});

test('denies non-canonical spellings of a direct main', () => {
  for (const key of ['agent:Main:main', 'agent:Word:main', 'agent:word:MAIN', 'agent:word!:main']) {
    reset();
    entries.set(key, { chatType: 'direct', delivery: { kind: 'none' } });
    assert.equal(
      allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: key }),
      false,
      key,
    );
  }
});

test('denies DM keys when chatType is malformed or unknown', () => {
  for (const key of ['agent:word:msteams:direct:bob', 'agent:word:msteams:dm:bob']) {
    for (const chatType of ['DIRECT', 'dm', 'unknown', 42]) {
      reset();
      entries.set(key, { chatType });
      participants.set(key, [{ identity: { type: 'observation', senderKind: 'bot', id: 'b1' } }]);
      assert.equal(
        allowFn({ requesterSessionKey: REQUESTER_DIRECT, targetSessionKey: key }),
        false,
        key + ' ' + String(chatType),
      );
    }
  }
});
