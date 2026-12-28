/**
 * Five synthetic users against native memory session visibility and SharePoint
 * actor enforcement.
 *
 * Proof class: synthetic fixture. This is not a signed-in human receipt.
 * Signed-in human receipts remain Casey.
 *
 * OPENCLAW_DIST is the dist to import (a temp copy when the patch is under test).
 * AXLE_ISOLATION_EXPECT=baseline expects the original 8 same-persona admissions.
 * AXLE_ISOLATION_EXPECT=enforced requires AXLE_MEMORY_SESSION_ISOLATION=1 and
 * expects that boundary to hold. AXLE_MIRROR_PLUGIN, when set, runs the vendor
 * actor stamp against that file. Repo paths come from this file's URL.
 *
 * State for the native store is OPENCLAW_STATE_DIR and OPENCLAW_HOME only.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const nativeDist = process.env.OPENCLAW_DIST ?? '';
const expectMode = process.env.AXLE_ISOLATION_EXPECT === 'enforced' ? 'enforced' : 'baseline';
const flagOn = process.env.AXLE_MEMORY_SESSION_ISOLATION === '1';
const mirrorPlugin = process.env.AXLE_MIRROR_PLUGIN ?? '';
if (!nativeDist) throw new Error('OPENCLAW_DIST is required');
if (expectMode === 'enforced' && !flagOn)
  throw new Error('enforced mode requires AXLE_MEMORY_SESSION_ISOLATION=1');
if (expectMode === 'baseline' && flagOn)
  throw new Error('baseline mode requires AXLE_MEMORY_SESSION_ISOLATION to be unset or not 1');

process.env.NODE_PATH = fileURLToPath(new URL('./node_modules', import.meta.url));
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
require('module').Module._initPaths();

const SPOOF_OID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TENANT = 'fixture';
const NOW = 1_700_000_000_000;
const ROUTING_AGENT = 'fixture-routing-agent';

const stateDir = mkdtempSync(join(tmpdir(), 'axle-iso-state-'));
const homeDir = mkdtempSync(join(tmpdir(), 'axle-iso-home-'));
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_HOME = homeDir;
delete process.env.OPENCLAW_CONFIG_PATH;
delete process.env.AZURE_FEDERATED_TOKEN_FILE;

const USERS = [
  ['fixture-u1', '11111111-1111-4111-8111-111111111111', 'fixture-north'],
  ['fixture-u2', '22222222-2222-4222-8222-222222222222', 'fixture-north'],
  ['fixture-u3', '33333333-3333-4333-8333-333333333333', 'fixture-north'],
  ['fixture-u4', '44444444-4444-4444-8444-444444444444', 'fixture-south'],
  ['fixture-u5', '55555555-5555-4555-8555-555555555555', 'fixture-south'],
].map(([id, oid, persona], index) => {
  const n = index + 1;
  const priorOid = `${oid.slice(0, -1)}a`;
  return {
    id,
    oid,
    priorOid,
    persona,
    sessionId: `fixture-session-${n}`,
    priorSessionId: `fixture-prior-${n}`,
    archiveSessionId: `fixture-archive-${n}`,
    sessionKey: `agent:${persona}:msteams:direct:${oid}`,
    priorKey: `agent:${persona}:msteams:direct:${priorOid}`,
    teamId: `team-fixture-u${n}`,
    siteId: `fixture.sharepoint.com,00000000-0000-4000-8000-00000000000${n},00000000-0000-4000-8000-00000000010${n}`,
    siteUrl: `https://fixture.sharepoint.com/sites/fixture-u${n}`,
    entryKey: `fixture-memory-${n}`,
    archiveName: `fixture-archive-${n}.jsonl.reset.2026-01-01T00-00-00.000Z`,
    resetName: `fixture-session-${n}.jsonl.reset.2026-01-02T00-00-00.000Z`,
  };
});

const memoryCfg = {
  tools: {
    sessions: { visibility: 'all' },
    agentToAgent: { enabled: false, allow: [] },
  },
  agents: { list: [{ id: 'fixture-north' }, { id: 'fixture-south' }] },
};

function pairs() {
  const out = [];
  for (const reader of USERS) {
    for (const owner of USERS) {
      if (reader.id === owner.id) continue;
      out.push({
        reader: reader.id,
        owner: owner.id,
        samePersona: reader.persona === owner.persona,
      });
    }
  }
  return out;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installGraphStub(directory, calls) {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof URL ? input : input);
    if (url.startsWith('https://login.microsoftonline.com/fixture-entra/oauth2/v2.0/token')) {
      const body = String(init.body ?? '');
      if (!body.includes('grant_type=client_credentials'))
        return jsonResponse({ error: 'unsupported_grant' }, 400);
      calls.push({ kind: 'token' });
      return jsonResponse({ access_token: 'fixture-graph-token', expires_in: 3600 });
    }
    if (!url.startsWith('https://graph.microsoft.com/v1.0/'))
      throw new Error('fixture blocked fetch host');
    const path = url.slice('https://graph.microsoft.com/v1.0'.length).split('?')[0];
    const joined = path.match(/^\/users\/([^/]+)\/joinedTeams$/);
    if (joined) {
      const oid = decodeURIComponent(joined[1]).toLowerCase();
      calls.push({ kind: 'joinedTeams', oid });
      const row = directory.get(oid);
      return jsonResponse({ value: row ? [{ id: row.teamId }] : [] });
    }
    const root = path.match(/^\/groups\/([^/]+)\/sites\/root$/);
    if (root) {
      const teamId = decodeURIComponent(root[1]);
      const row = [...directory.values()].find((entry) => entry.teamId === teamId);
      if (!row) return jsonResponse({ error: 'missing' }, 404);
      return jsonResponse({ id: row.siteId, webUrl: row.siteUrl });
    }
    const channels = path.match(/^\/teams\/([^/]+)\/channels$/);
    if (channels) return jsonResponse({ value: [] });
    return jsonResponse({ error: 'unhandled' }, 500);
  };
}

function credsFor(actor, actorAcl) {
  return {
    slug: TENANT,
    tenantId: 'fixture-entra',
    clientId: 'fixture-client',
    clientSecret: 'fixture-client-secret',
    siteAllowlist: [],
    anonymousLinksEnabled: null,
    actor,
    actorAcl,
    purpose: null,
  };
}

function signActor(privateKey, actor, requestId, ts) {
  const payload = `${TENANT}\n${actor}\n${requestId}\n${ts}`;
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64url');
  return `a1.${ts}.${signature}`;
}

function headerActor(headers) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get('x-axle-actor') ?? '';
  return headers['x-axle-actor'] ?? '';
}

function distFile(prefix, includes) {
  return (
    readdirSync(nativeDist).find(
      (name) =>
        name.startsWith(prefix) &&
        name.endsWith('.mjs') &&
        readFileSync(join(nativeDist, name), 'utf8').includes(includes),
    ) ?? ''
  );
}

test('five synthetic users: native memory visibility and SharePoint actor enforcement', {
  timeout: 60_000,
}, async () => {
  const report = {
    proofClass: 'synthetic-fixture',
    humanReceipt: 'not-this-run',
    expectMode,
    isolationFlag: flagOn ? 'AXLE_MEMORY_SESSION_ISOLATION=1' : 'off',
    users: USERS.map((user) => user.id),
    pairCount: pairs().length,
    memory: {},
    sharepoint: {},
    actorMapping: {},
  };
  try {
    report.memory = await runMemory();
    report.actorMapping = runActorMapping();
    report.sharepoint = await runSharePoint();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
  console.log(`FIVE_USER_ISOLATION_REPORT ${JSON.stringify(report)}`);

  assert.equal(report.memory.pairCount, 20);
  assert.equal(report.memory.samePersonaPairs, 8);
  assert.equal(report.memory.visibility, 'all');
  assert.equal(report.memory.a2aEnabled, false);
  assert.equal(report.memory.gatewayStubLoaded, true);
  assert.ok(report.memory.gatewayBinds > 0);
  assert.deepEqual(report.memory.filterErrors, []);
  assert.deepEqual(
    report.memory.filterOwn,
    USERS.map((user) => user.id),
  );
  assert.equal(report.memory.checkerAdmitted.length, 8);
  assert.ok(report.memory.checkerAdmitted.every((row) => row.samePersona));
  assert.equal(report.memory.checkerDenied, 12);
  assert.equal(report.memory.selfControlDenied, 20);
  assert.deepEqual(report.memory.selfFilterCrossUser, []);
  assert.equal(report.memory.selfFilterOwn, true);
  assert.equal(report.memory.archiveListed.length, 5);
  assert.equal(report.memory.storeChatType, 'direct');
  assert.ok(report.memory.participantColumns.includes('identity_namespace'));
  assert.ok(report.memory.participantColumns.includes('actor_id'));
  assert.deepEqual(
    report.memory.firmSharedReaders,
    USERS.map((user) => user.id),
  );
  assert.equal(report.memory.memoryFileBoundary, 'unproven');
  assert.equal(report.memory.origins.actorPredicate, false);
  assert.equal(report.memory.origins.perUserBoundary, 'unproven');
  assert.ok(report.memory.origins.agentWideCount >= 3);
  assert.deepEqual(report.sharepoint.failures ?? ['sharepoint section missing'], []);
  if (mirrorPlugin)
    assert.deepEqual(report.actorMapping.failures ?? ['actor mapping section missing'], []);
  else assert.equal(report.actorMapping.skipped, true);

  if (expectMode === 'baseline') {
    assert.equal(report.memory.primaryCrossUser.length, 8);
    assert.ok(report.memory.primaryCrossUser.every((row) => row.samePersona));
    assert.equal(report.memory.unresolvedReaders.length, 3);
    assert.equal(report.memory.unsignedSessionHits > 0, true);
    assert.equal(report.memory.stalePriorStillVisible, true);
    return;
  }

  assert.equal(report.memory.patched, true);
  assert.deepEqual(report.memory.primaryCrossUser, []);
  assert.deepEqual(report.memory.priorCrossUser, []);
  assert.deepEqual(
    report.memory.priorOwn,
    USERS.map((user) => user.id),
  );
  assert.deepEqual(report.memory.resetCrossUser, []);
  assert.deepEqual(
    report.memory.resetOwn,
    USERS.map((user) => user.id),
  );
  assert.deepEqual(report.memory.archiveCrossUser, []);
  assert.deepEqual(
    report.memory.archiveOwn,
    USERS.map((user) => user.id),
  );
  assert.deepEqual(report.memory.deletedReaders, ['fixture-u1']);
  assert.deepEqual(report.memory.unresolvedReaders, []);
  assert.deepEqual(report.memory.missingReaders, []);
  assert.deepEqual(report.memory.decoyReaders, []);
  assert.deepEqual(report.memory.botReaders, []);
  assert.deepEqual(report.memory.observationReaders, ['fixture-u1']);
  assert.deepEqual(report.memory.remoteReaders, ['fixture-u1']);
  assert.deepEqual(report.memory.groupSharedReaders, []);
  assert.deepEqual(report.memory.groupSoloReaders, []);
  assert.equal(report.memory.unsignedSessionHits, 0);
  assert.equal(report.memory.stalePriorStillVisible, false);
  assert.equal(report.memory.forgedCallerIgnored, true);
});

async function runMemory() {
  const filterName = distFile(
    'session-search-visibility-',
    'async function filterMemorySearchHitsBySessionVisibility',
  );
  const filterMod = await import(pathToFileURL(join(nativeDist, filterName)).href);
  const visibilityMod = await import(
    pathToFileURL(
      join(nativeDist, distFile('session-visibility-', 'function createAgentToAgentPolicy')),
    ).href
  );
  const visibilityInternalMod = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile('session-visibility-internal-', 'function createSessionVisibilityDecisionChecker'),
      ),
    ).href
  );
  const seeded = await seedNativeStore();
  const filterHits = filterMod.t;
  const primary = USERS.map((user) =>
    hit(`sessions/${user.persona}/${user.sessionId}.jsonl`, user.id),
  );
  const extras = [
    hit(`sessions/fixture-north/fixture-unresolved-stem.jsonl`, 'unresolved'),
    hit(`sessions/fixture-north/missing.jsonl`, 'missing'),
    hit(`sessions/fixture-north/decoy.jsonl`, 'decoy'),
    hit(`sessions/fixture-north/fixture-bot-1.jsonl`, 'bot'),
    hit(`sessions/fixture-north/obs.jsonl`, 'obs'),
    hit(`sessions/fixture-north/fixture-remote-1.jsonl`, 'remote'),
    hit('sessions/fixture-north/fixture-group-shared.jsonl', 'group-shared'),
    hit('sessions/fixture-north/fixture-group-solo.jsonl', 'group-solo'),
    {
      source: 'memory',
      path: 'memory/fixture.md',
      startLine: 1,
      endLine: 2,
      snippet: 'firm-shared',
    },
    ...USERS.flatMap((user) => [
      hit(`sessions/${user.persona}/${user.priorSessionId}.jsonl`, `prior:${user.id}`),
      hit(`sessions/${user.persona}/${user.resetName}`, `reset:${user.id}`),
      hit(`sessions/${user.persona}/${user.archiveName}`, `archive:${user.id}`),
    ]),
    hit(
      'sessions/fixture-north/fixture-deleted-1.jsonl.deleted.2026-01-01T00-00-00.000Z',
      'deleted:fixture-u1',
    ),
  ];
  const hits = [...primary, ...extras];
  const seen = [];
  const filterErrors = [];
  for (const reader of USERS) {
    try {
      const visible = await filterHits({
        cfg: memoryCfg,
        agentId: reader.persona,
        requesterSessionKey: reader.sessionKey,
        sandboxed: false,
        actor: SPOOF_OID,
        hits,
      });
      seen.push({ reader, snippets: visible.map((row) => row.snippet) });
    } catch (error) {
      filterErrors.push({
        reader: reader.id,
        message: error instanceof Error ? error.message : 'filter failed',
      });
    }
  }
  const readersOf = (snippet) =>
    seen.filter((row) => row.snippets.includes(snippet)).map((row) => row.reader.id);
  const cross = (prefix) => {
    const rows = [];
    for (const row of seen) {
      for (const snippet of row.snippets) {
        const ownerId = prefix
          ? snippet.startsWith(prefix)
            ? snippet.slice(prefix.length)
            : ''
          : snippet;
        if (!ownerId || ownerId === row.reader.id) continue;
        if (!USERS.some((user) => user.id === ownerId)) continue;
        const owner = USERS.find((user) => user.id === ownerId);
        rows.push({
          reader: row.reader.id,
          owner: ownerId,
          samePersona: owner.persona === row.reader.persona,
        });
      }
    }
    return rows;
  };
  const own = (snippetFor) =>
    USERS.filter((user) => readersOf(snippetFor(user)).includes(user.id)).map((user) => user.id);

  const selfCfg = {
    ...memoryCfg,
    tools: { ...memoryCfg.tools, sessions: { visibility: 'self' } },
  };
  const selfVisible = await filterHits({
    cfg: selfCfg,
    agentId: USERS[0].persona,
    requesterSessionKey: USERS[0].sessionKey,
    sandboxed: false,
    hits: primary,
  });
  const unsignedVisible = await filterHits({
    cfg: memoryCfg,
    agentId: 'fixture-north',
    trustedAgentScope: true,
    sandboxed: false,
    hits: [primary[1], hit('sessions/fixture-north/fixture-unresolved-stem.jsonl', 'unresolved')],
  });
  const { recordSessionParticipant: recordParticipant } = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile(
          'session-accessor-',
          'recordSessionParticipantInWorker as recordSessionParticipant',
        ),
      ),
    ).href
  );
  await recordParticipant(
    { agentId: USERS[0].persona, sessionKey: USERS[0].priorKey },
    {
      identity: { type: 'profile', id: USERS[1].oid },
      sessionAgentId: USERS[0].persona,
      promptedAt: NOW,
    },
  );
  const staleVisible = await filterHits({
    cfg: memoryCfg,
    agentId: USERS[0].persona,
    requesterSessionKey: USERS[0].sessionKey,
    sandboxed: false,
    actor: SPOOF_OID,
    hits: [
      hit(`sessions/${USERS[0].persona}/${USERS[0].priorSessionId}.jsonl`, `prior:${USERS[0].id}`),
    ],
  });

  const a2a = visibilityMod.t(memoryCfg);
  const checkerAdmitted = [];
  const checkerDenied = [];
  const selfControlDenied = [];
  for (const reader of USERS) {
    const checker = visibilityInternalMod.t({
      action: 'history',
      requesterSessionKey: reader.sessionKey,
      requesterAgentId: reader.persona,
      visibility: 'all',
      a2aPolicy: a2a,
    });
    const selfChecker = visibilityInternalMod.t({
      action: 'history',
      requesterSessionKey: reader.sessionKey,
      requesterAgentId: reader.persona,
      visibility: 'self',
      a2aPolicy: a2a,
    });
    for (const owner of USERS) {
      if (owner.id === reader.id) continue;
      const decision = checker.check({ key: owner.sessionKey });
      const row = {
        reader: reader.id,
        owner: owner.id,
        samePersona: reader.persona === owner.persona,
      };
      if (decision.allowed === true) checkerAdmitted.push(row);
      else checkerDenied.push(row);
      if (selfChecker.check({ key: owner.sessionKey }).allowed !== true)
        selfControlDenied.push(`${reader.id}->${owner.id}`);
    }
  }

  const origins = await readOrigins();
  const u1 = seen.find((row) => row.reader.id === 'fixture-u1');
  return {
    runtimeFilter: filterName,
    runtimeModule: 'axle-memory-session-isolation.mjs',
    patched: readFileSync(join(nativeDist, filterName), 'utf8').includes(
      '/* axle memory-session-isolation */',
    ),
    gatewayStubLoaded: globalThis.__axleFixtureGatewayStubLoaded === true,
    gatewayBinds: Number(globalThis.__axleFixtureGatewayBinds ?? 0),
    a2aEnabled: a2a.enabled,
    visibility: 'all',
    pairCount: pairs().length,
    samePersonaPairs: pairs().filter((pair) => pair.samePersona).length,
    filterOwn: own((user) => user.id),
    filterErrors,
    primaryCrossUser: cross(''),
    priorOwn: own((user) => `prior:${user.id}`),
    priorCrossUser: cross('prior:'),
    resetOwn: own((user) => `reset:${user.id}`),
    resetCrossUser: cross('reset:'),
    archiveOwn: own((user) => `archive:${user.id}`),
    archiveCrossUser: cross('archive:'),
    deletedReaders: readersOf('deleted:fixture-u1'),
    unresolvedReaders: readersOf('unresolved'),
    missingReaders: readersOf('missing'),
    decoyReaders: readersOf('decoy'),
    botReaders: readersOf('bot'),
    observationReaders: readersOf('obs'),
    remoteReaders: readersOf('remote'),
    groupSharedReaders: readersOf('group-shared'),
    groupSoloReaders: readersOf('group-solo'),
    firmSharedReaders: readersOf('firm-shared'),
    selfFilterCrossUser: selfVisible
      .filter((row) => row.snippet !== USERS[0].id)
      .map((row) => row.snippet),
    selfFilterOwn: selfVisible.some((row) => row.snippet === USERS[0].id),
    unsignedSessionHits: unsignedVisible.filter((row) => row.source === 'sessions').length,
    stalePriorStillVisible: staleVisible.some((row) => row.snippet === `prior:${USERS[0].id}`),
    forgedCallerIgnored: Boolean(
      u1?.snippets.includes('fixture-u1') && !u1.snippets.includes('decoy'),
    ),
    checkerAdmitted,
    checkerDenied: checkerDenied.length,
    selfControlDenied: selfControlDenied.length,
    storeChatType: seeded.storeChatType,
    participantColumns: seeded.participantColumns,
    chunkProvenanceColumns: seeded.chunkProvenanceColumns,
    memoryFileBoundary: seeded.memoryFileBoundary,
    archiveListed: seeded.archiveListed,
    origins,
  };
}

function hit(path, snippet) {
  return { source: 'sessions', path, startLine: 1, endLine: 4, snippet };
}

async function seedNativeStore() {
  const accessor = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile(
          'session-accessor-',
          'recordSessionParticipantInWorker as recordSessionParticipant',
        ),
      ),
    ).href
  );
  const paths = await import(
    pathToFileURL(
      join(nativeDist, distFile('openclaw-agent-db.paths-', 'resolveOpenClawAgentSqlitePath }')),
    ).href
  );
  const write = (agentId, sessionKey, sessionId, chatType) => {
    accessor.replaceSessionEntrySync(
      { agentId, sessionKey },
      { sessionId, updatedAt: NOW, chatType },
    );
  };
  const participant = async (agentId, sessionKey, identity) => {
    const recorded = await accessor.recordSessionParticipant(
      { agentId, sessionKey },
      { identity, sessionAgentId: agentId, promptedAt: NOW },
    );
    if (recorded !== 'inserted')
      throw new Error(`participant ${identity.type} on ${sessionKey} returned ${recorded}`);
  };
  for (const user of USERS) {
    write(user.persona, user.sessionKey, user.sessionId, 'direct');
    write(user.persona, user.priorKey, user.priorSessionId, 'direct');
    await participant(user.persona, user.sessionKey, { type: 'profile', id: user.oid });
    await participant(user.persona, user.priorKey, { type: 'profile', id: user.oid });
    await participant(user.persona, user.sessionKey, { type: 'agent', id: ROUTING_AGENT });
    await participant(user.persona, user.priorKey, { type: 'agent', id: ROUTING_AGENT });
  }
  const u1 = USERS[0];
  const human = {
    type: 'observation',
    pluginId: 'msteams',
    accountId: 'fixture',
    senderKind: 'human',
    id: u1.oid,
  };
  const remote = {
    type: 'remote',
    pluginId: 'msteams',
    domain: 'fixture',
    idKind: 'user',
    id: u1.oid,
  };
  await participant(u1.persona, u1.sessionKey, human);
  await participant(u1.persona, u1.sessionKey, remote);
  const obsKey = ['agent', u1.persona, 'msteams', 'direct', 'fixture-obs'].join(':');
  const remoteKey = ['agent', u1.persona, 'msteams', 'direct', 'fixture-remote'].join(':');
  const botKey = ['agent', u1.persona, 'msteams', 'direct', 'fixture-bot'].join(':');
  const missingKey = ['agent', u1.persona, 'msteams', 'direct', 'fixture-missing'].join(':');
  const decoyKey = ['agent', u1.persona, 'msteams', 'direct', SPOOF_OID].join(':');
  const groupShared = 'agent:fixture-north:msteams:group:fixture-group-shared';
  const groupSolo = 'agent:fixture-north:msteams:group:fixture-group-solo';
  write(u1.persona, obsKey, 'obs', 'direct');
  write(u1.persona, remoteKey, 'fixture-remote-1', 'direct');
  write(u1.persona, botKey, 'fixture-bot-1', 'direct');
  write(u1.persona, missingKey, 'missing', 'direct');
  write(u1.persona, decoyKey, 'decoy', 'direct');
  write(u1.persona, groupShared, 'fixture-group-shared', 'group');
  write(u1.persona, groupSolo, 'fixture-group-solo', 'group');
  await participant(u1.persona, obsKey, human);
  await participant(u1.persona, remoteKey, remote);
  await participant(u1.persona, botKey, {
    type: 'observation',
    pluginId: 'msteams',
    accountId: 'fixture',
    senderKind: 'bot',
    id: 'bot-fixture',
  });
  await participant(u1.persona, decoyKey, { type: 'profile', id: SPOOF_OID });
  await participant(u1.persona, groupShared, { type: 'profile', id: u1.oid });
  await participant(u1.persona, groupShared, { type: 'profile', id: USERS[1].oid });
  await participant(u1.persona, groupSolo, { type: 'profile', id: u1.oid });

  const archiveListed = [];
  for (const user of USERS) {
    insertArchive(paths.resolveOpenClawAgentSqlitePath({ agentId: user.persona }), {
      sessionId: user.archiveSessionId,
      sessionKey: user.sessionKey,
      reason: 'reset',
      archiveName: user.archiveName,
    });
    const listed = accessor.listSessionTranscriptArchivesReadOnly({
      agentId: user.persona,
      archiveNames: [user.archiveName],
    });
    archiveListed.push(...listed.map((row) => row.archiveName));
  }
  insertArchive(paths.resolveOpenClawAgentSqlitePath({ agentId: u1.persona }), {
    sessionId: 'fixture-deleted-1',
    sessionKey: u1.sessionKey,
    reason: 'deleted',
    archiveName: 'fixture-deleted-1.jsonl.deleted.2026-01-01T00-00-00.000Z',
  });
  const db = new DatabaseSync(paths.resolveOpenClawAgentSqlitePath({ agentId: 'fixture-north' }));
  const participantColumns = db
    .prepare('PRAGMA table_info(session_participants)')
    .all()
    .map((column) => column.name);
  const chunkProvenanceColumns = db
    .prepare('PRAGMA table_info(memory_index_chunk_provenance)')
    .all()
    .map((column) => column.name);
  db.close();
  const storeMod = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile('session-transcript-hit-', 'function loadCombinedSessionStoreForGateway'),
      ),
    ).href
  );
  const loaded = storeMod.r(memoryCfg, { agentId: 'fixture-north' });
  const hasActor =
    chunkProvenanceColumns.includes('actor_id') ||
    chunkProvenanceColumns.includes('identity_namespace');
  return {
    storeChatType: loaded.store[u1.sessionKey]?.chatType ?? null,
    participantColumns,
    chunkProvenanceColumns,
    memoryFileBoundary: hasActor ? 'present' : 'unproven',
    archiveListed,
  };
}

function insertArchive(dbPath, row) {
  const db = new DatabaseSync(dbPath);
  db.prepare(`INSERT INTO session_transcript_archives
    (session_id, generation, session_key, reason, encoding, archive_blob, archive_sha256, archive_name, created_at)
    VALUES (?, '1', ?, ?, 'identity', ?, ?, ?, ?)`).run(
    row.sessionId,
    row.sessionKey,
    row.reason,
    Buffer.from('fixture'),
    'ab'.repeat(32),
    row.archiveName,
    NOW,
  );
  db.close();
}

async function readOrigins() {
  const storage = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile('memory-core-host-engine-storage-', 'function readMemoryEntryOriginsInDatabase'),
      ),
    ).href
  );
  const db = new DatabaseSync(':memory:');
  storage.t(db);
  const columns = db
    .prepare('PRAGMA table_info(memory_entry_origins)')
    .all()
    .map((column) => column.name);
  for (const persona of ['fixture-north', 'fixture-south']) {
    storage.r(db, {
      agentId: persona,
      origins: USERS.filter((user) => user.persona === persona).map((user, index) => ({
        entryKey: user.entryKey,
        agentId: persona,
        sessionId: user.sessionId,
        sessionKey: user.sessionKey,
        originClass: 'owner',
        observedAt: NOW + index,
      })),
    });
  }
  const north = storage.n(db, { agentId: 'fixture-north' });
  const own = storage.n(db, { agentId: 'fixture-north', sessionIds: [USERS[0].sessionId] });
  const other = storage.n(db, { agentId: 'fixture-north', sessionIds: [USERS[1].sessionId] });
  db.close();
  return {
    reader: 'readMemoryEntryOriginsInDatabase',
    columns,
    actorPredicate: columns.includes('actor_id') || columns.includes('identity_namespace'),
    perUserBoundary: 'unproven',
    agentWideCount: north.length,
    ownSessionCount: own.length,
    otherSessionCount: other.length,
    note: 'Agent-wide origin read is not an authenticated public leak. Rows have no person identity.',
  };
}

function runActorMapping() {
  if (!mirrorPlugin) return { skipped: true, reason: 'AXLE_MIRROR_PLUGIN is unset' };
  const stage = mkdtempSync(join(tmpdir(), 'axle-iso-plugin-'));
  try {
    copyFileSync(mirrorPlugin, join(stage, 'index.js'));
    copyFileSync(
      join(repoRoot, 'plugins/litellm-end-user/dist/passthrough.js'),
      join(stage, 'passthrough.js'),
    );
    return runActorMappingFrom(
      require(join(stage, 'index.js')),
      'mirror-index-with-repo-passthrough',
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function runActorMappingFrom(plugin, source) {
  const internal = plugin._internal;
  internal.setStateDir(stateDir);
  internal.resetSessionCaches();
  const failures = [];
  const stamped = [];
  for (const user of USERS) {
    internal.beginLoopbackTool({
      toolCallId: user.id,
      toolName: 'sharepoint__search',
      sessionKey: user.sessionKey,
    });
    const headers = internal.applyActorStamp(
      { 'x-axle-actor': SPOOF_OID },
      '/mcp/sharepoint',
      '8090',
    );
    internal.endLoopbackTool({ toolCallId: user.id });
    const actor = headerActor(headers);
    stamped.push({ user: user.id, actor });
    if (actor !== user.oid) failures.push(`${user.id} stamped ${actor || 'blank'}`);
  }
  const bare = internal.applyActorStamp({ 'x-axle-actor': SPOOF_OID }, '/mcp/sharepoint', '8090');
  if (headerActor(bare) !== '') failures.push('spoofed actor survived with no open session');
  return { source, stamped, failures };
}

async function runSharePoint() {
  const directory = new Map(
    USERS.map((user) => [
      user.oid,
      { teamId: user.teamId, siteId: user.siteId, siteUrl: user.siteUrl },
    ]),
  );
  const calls = [];
  installGraphStub(directory, calls);
  const actorAclMod = await import(
    pathToFileURL(join(repoRoot, 'services/mcp/sharepoint/src/actor-acl.ts')).href
  );
  const actorAccessMod = await import(
    pathToFileURL(join(repoRoot, 'services/mcp/sharepoint/src/actor-access.ts')).href
  );
  const headerMod = await import(
    pathToFileURL(join(repoRoot, 'services/mcp/sharepoint/src/tenant-header.ts')).href
  );
  const graphMod = await import(
    pathToFileURL(join(repoRoot, 'services/mcp/sharepoint/src/graph.ts')).href
  );
  const acl = actorAclMod.parseActorAcl({ actorAcl: true });
  actorAccessMod.clearSharePointActorCache();
  graphMod.clearTokenCache();
  const failures = [];
  const ownSites = [];
  const deniedPairs = [];
  const ownDrives = [];
  const foreignDrives = [];

  async function expectAllowed(actor, siteUrl, label) {
    try {
      await actorAccessMod.enforceActorSite(credsFor(actor, acl), { webUrl: siteUrl });
      return true;
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : 'denied'}`);
      return false;
    }
  }
  async function expectDenied(actor, siteUrl, pattern, label) {
    try {
      await actorAccessMod.enforceActorSite(credsFor(actor, acl), { webUrl: siteUrl });
      failures.push(`${label}: admitted`);
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!pattern.test(message)) failures.push(`${label}: ${message}`);
      return pattern.test(message);
    }
  }

  for (const user of USERS) {
    if (await expectAllowed(user.oid, user.siteUrl, `${user.id} own site`)) ownSites.push(user.id);
  }
  for (const pair of pairs()) {
    const reader = USERS.find((user) => user.id === pair.reader);
    const owner = USERS.find((user) => user.id === pair.owner);
    if (
      await expectDenied(
        reader.oid,
        owner.siteUrl,
        /not a member/,
        `${pair.reader}->${pair.owner} site`,
      )
    )
      deniedPairs.push(pair);
  }
  for (const reader of USERS) {
    const ownDrive = {
      driveType: 'personal',
      owner: { user: { id: reader.oid } },
      webUrl: `https://fixture-my.sharepoint.com/personal/${reader.id}`,
    };
    try {
      await actorAccessMod.enforceActorSite(
        credsFor(reader.oid, acl),
        { webUrl: ownDrive.webUrl },
        ownDrive,
      );
      ownDrives.push(reader.id);
    } catch (error) {
      failures.push(`${reader.id} own drive: ${error instanceof Error ? error.message : 'denied'}`);
    }
    for (const owner of USERS) {
      if (owner.id === reader.id) continue;
      const foreign = {
        driveType: 'personal',
        owner: { user: { id: owner.oid } },
        webUrl: `https://fixture-my.sharepoint.com/personal/${owner.id}`,
      };
      try {
        await actorAccessMod.enforceActorSite(
          credsFor(reader.oid, acl),
          { webUrl: foreign.webUrl },
          foreign,
        );
        failures.push(`${reader.id} foreign drive ${owner.id}: admitted`);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (/someone else/.test(message)) foreignDrives.push(`${reader.id}->${owner.id}`);
        else failures.push(`${reader.id} foreign drive ${owner.id}: ${message}`);
      }
    }
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const header = new headerMod.TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    now: () => NOW,
  });
  const ts = String(NOW);
  const signed = header.resolveActor({
    'x-axle-tenant': TENANT,
    'x-axle-request-id': 'fixture-req-own',
    'x-axle-actor': USERS[0].oid,
    'x-axle-actor-signature': signActor(privateKey, USERS[0].oid, 'fixture-req-own', ts),
  });
  if (signed !== USERS[0].oid) failures.push('signed own actor did not resolve');
  const unsigned = header.resolveActor({
    'x-axle-tenant': TENANT,
    'x-axle-request-id': 'fixture-req-unsigned',
    'x-axle-actor': USERS[1].oid,
  });
  if (unsigned !== null) failures.push('unsigned actor resolved');
  const spoofed = header.resolveActor({
    'x-axle-tenant': TENANT,
    'x-axle-request-id': 'fixture-req-spoof',
    'x-axle-actor': USERS[1].oid,
    'x-axle-actor-signature': signActor(privateKey, USERS[0].oid, 'fixture-req-spoof', ts),
  });
  if (spoofed !== null) failures.push('spoofed actor resolved');
  try {
    await actorAccessMod.actorAccess(credsFor(null, acl));
    failures.push('no-user actorAccess admitted');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!/no Microsoft user/.test(message)) failures.push(`no-user: ${message}`);
  }
  try {
    await actorAccessMod.actorAccess(credsFor('', acl));
    failures.push('blank actor admitted');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!/no Microsoft user/.test(message)) failures.push(`blank actor: ${message}`);
  }

  actorAccessMod.clearSharePointActorCache();
  const beforeB = calls.filter(
    (call) => call.kind === 'joinedTeams' && call.oid === USERS[1].oid,
  ).length;
  await actorAccessMod.enforceActorSite(credsFor(USERS[0].oid, acl), { webUrl: USERS[0].siteUrl });
  directory.get(USERS[0].oid).siteUrl = 'https://fixture.sharepoint.com/sites/fixture-u1-rotated';
  let staleStillOwnsOriginal = false;
  try {
    await actorAccessMod.enforceActorSite(credsFor(USERS[0].oid, acl), {
      webUrl: USERS[0].siteUrl,
    });
    staleStillOwnsOriginal = true;
  } catch (error) {
    failures.push(`stale own site: ${error instanceof Error ? error.message : 'denied'}`);
  }
  let staleDeniesRotated = false;
  try {
    await actorAccessMod.enforceActorSite(credsFor(USERS[0].oid, acl), {
      webUrl: 'https://fixture.sharepoint.com/sites/fixture-u1-rotated',
    });
    failures.push('stale cache followed a rotated site without a refresh');
  } catch (error) {
    staleDeniesRotated = /not a member/.test(error instanceof Error ? error.message : '');
    if (!staleDeniesRotated)
      failures.push('stale rotated site failed closed for a different reason');
  }
  const other = await actorAccessMod.actorAccess(credsFor(USERS[1].oid, acl));
  const otherSites = (other?.sites ?? []).map((site) => site.webUrl);
  const afterB = calls.filter(
    (call) => call.kind === 'joinedTeams' && call.oid === USERS[1].oid,
  ).length;
  if (afterB <= beforeB) failures.push("second user reused the first user's membership cache");
  if (otherSites.some((url) => url.includes('fixture-u1')))
    failures.push("second user received the first user's cached site");
  if (!otherSites.some((url) => url.includes('fixture-u2')))
    failures.push('second user did not receive their own site');

  return {
    ownSites,
    deniedPairs: deniedPairs.length,
    ownDrives,
    foreignDrives: foreignDrives.length,
    signedActor: signed === USERS[0].oid,
    unsignedDenied: unsigned === null,
    spoofDenied: spoofed === null,
    staleStillOwnsOriginal,
    staleDeniesRotated,
    failures,
  };
}
