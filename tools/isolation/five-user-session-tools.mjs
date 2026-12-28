/**
 * Five synthetic users against native session-tool admission.
 *
 * Proof class: synthetic fixture. This is not a signed-in human receipt.
 * Signed-in human receipts remain Casey. No Microsoft sign-in and no live
 * gateway, mail, or chat delivery. Mock executors record method names and
 * return fixture payloads.
 *
 * OPENCLAW_DIST is a copy the session-tool patch has already been applied to.
 * AXLE_SESSION_TOOL_EXPECT=baseline requires the flag to be off and expects
 * the native same-persona admissions. AXLE_SESSION_TOOL_EXPECT=enforced
 * requires AXLE_SESSION_TOOL_ISOLATION=1.
 *
 * Memory files and memory_entry_origins are reported, not passed. Origins
 * have no person column. The whole five-user gate stays NO-GO.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const nativeDist = process.env.OPENCLAW_DIST ?? '';
const expectMode = process.env.AXLE_SESSION_TOOL_EXPECT === 'enforced' ? 'enforced' : 'baseline';
const flagOn = process.env.AXLE_SESSION_TOOL_ISOLATION === '1';
if (!nativeDist) throw new Error('OPENCLAW_DIST is required');
if (expectMode === 'enforced' && !flagOn)
  throw new Error('enforced mode requires AXLE_SESSION_TOOL_ISOLATION=1');
if (expectMode === 'baseline' && flagOn)
  throw new Error('baseline mode requires AXLE_SESSION_TOOL_ISOLATION to be unset or not 1');

process.env.NODE_PATH = fileURLToPath(new URL('./node_modules', import.meta.url));
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
require('module').Module._initPaths();

const NOW = 1_700_000_000_000;
const ROUTING_AGENT = 'fixture-route';
const BOUNDARY = 'private session boundary';

const stateDir = mkdtempSync(join(tmpdir(), 'axle-session-tool-state-'));
const homeDir = mkdtempSync(join(tmpdir(), 'axle-session-tool-home-'));
const workspaceDir = mkdtempSync(join(tmpdir(), 'axle-session-tool-ws-'));
const southWorkspace = mkdtempSync(join(tmpdir(), 'axle-session-tool-ws-south-'));
const wordWorkspace = mkdtempSync(join(tmpdir(), 'axle-session-tool-ws-word-'));
const boundWorkspace = mkdtempSync(join(tmpdir(), 'axle-session-tool-ws-bound-'));
const packageDir = mkdtempSync(join(tmpdir(), 'axle-session-tool-pkg-'));
writeFileSync(
  join(packageDir, 'package.json'),
  JSON.stringify({ name: 'openclaw', version: '2026.10.35' }),
);
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_HOME = homeDir;
process.env.OPENCLAW_PACKAGE_DIR = packageDir;
delete process.env.OPENCLAW_CONFIG_PATH;
delete process.env.AZURE_FEDERATED_TOKEN_FILE;

function oid(n) {
  const digit = String(n);
  return [digit.repeat(8), '1111', '4111', '8111', digit.repeat(12)].join('-');
}

function directKey(persona, id) {
  return ['agent', persona, 'msteams', 'direct', id].join(':');
}

const USERS = [1, 2, 3, 4, 5].map((n) => {
  const id = `fixture-u${n}`;
  const persona = n <= 3 ? 'fixture-north' : 'fixture-south';
  const profile = oid(n);
  const priorProfile = `${profile.slice(0, -1)}a`;
  return {
    id,
    n,
    persona,
    profile,
    sessionId: `fixture-session-${n}`,
    priorSessionId: `fixture-prior-${n}`,
    resetSessionId: `fixture-reset-${n}`,
    sessionKey: directKey(persona, profile),
    priorKey: directKey(persona, priorProfile),
    resetKey: directKey(persona, `fixture-reset-${n}`),
    childKey: ['agent', persona, 'subagent', `fixture-child-${n}`].join(':'),
    childId: `fixture-child-${n}`,
    entryKey: `fixture-memory-${n}`,
  };
});

const EXTRAS = {
  unlinkedKey: ['agent', 'fixture-north', 'subagent', 'fixture-unlinked'].join(':'),
  unlinkedId: 'fixture-unlinked',
  northMain: ['agent', 'fixture-north', 'main'].join(':'),
  southMain: ['agent', 'fixture-south', 'main'].join(':'),
  northMainId: 'fixture-north-main',
  southMainId: 'fixture-south-main',
  wordMain: ['agent', 'fixture-word', 'main'].join(':'),
  wordMainId: 'fixture-word-main',
  boundMain: ['agent', 'fixture-bound', 'main'].join(':'),
  boundMainId: 'fixture-bound-main',
  zeroMain: ['agent', 'fixture-zero', 'main'].join(':'),
  zeroMainId: 'fixture-zero-main',
  externalMain: ['agent', 'fixture-external', 'main'].join(':'),
  externalMainId: 'fixture-external-main',
  internalMain: ['agent', 'fixture-internal', 'main'].join(':'),
  internalMainId: 'fixture-internal-main',
  parentMain: ['agent', 'fixture-parent', 'main'].join(':'),
  parentMainId: 'fixture-parent-main',
  northChannel: ['agent', 'fixture-north', 'msteams', 'channel', 'fixture-ch'].join(':'),
  northChannelId: 'fixture-north-ch',
  groupKey: ['agent', 'fixture-north', 'msteams', 'group', 'fixture-group'].join(':'),
  groupId: 'fixture-group',
  botKey: directKey('fixture-north', 'fixture-bot'),
  botId: 'fixture-bot',
  unsignedKey: directKey('fixture-north', 'fixture-unsigned'),
  unsignedId: 'fixture-unsigned',
  agentOnlyKey: directKey('fixture-north', 'fixture-agent-only'),
  agentOnlyId: 'fixture-agent-only',
  unknownKey: directKey('fixture-north', 'fixture-unknown'),
};

const cfg = {
  tools: {
    sessions: { visibility: 'all' },
    agentToAgent: { enabled: false, allow: [] },
    web: { search: { enabled: false } },
  },
  agents: {
    defaults: { workspace: workspaceDir },
    list: [
      { id: 'fixture-north', workspace: workspaceDir },
      { id: 'fixture-south', workspace: southWorkspace },
      { id: 'fixture-word', workspace: wordWorkspace },
      { id: 'fixture-bound', workspace: boundWorkspace },
      { id: 'fixture-zero', workspace: wordWorkspace },
      { id: 'fixture-external', workspace: boundWorkspace },
      { id: 'fixture-internal', workspace: wordWorkspace },
      { id: 'fixture-parent', workspace: boundWorkspace },
    ],
  },
  memory: { search: { enabled: true } },
};

function pairs() {
  const out = [];
  for (const reader of USERS) {
    for (const owner of USERS) {
      if (reader.id === owner.id) continue;
      out.push({ reader, owner, samePersona: reader.persona === owner.persona });
    }
  }
  return out;
}

function distFile(prefix, includes) {
  const hits = readdirSync(nativeDist)
    .filter(
      (name) =>
        name.startsWith(prefix) &&
        name.endsWith('.mjs') &&
        readFileSync(join(nativeDist, name), 'utf8').includes(includes),
    )
    .sort();
  if (hits.length !== 1)
    throw new Error(`dist match for ${prefix} was ${hits.join(',') || 'none'}`);
  return hits[0];
}

function methods(calls, method) {
  return calls.filter((call) => call.method === method);
}

test('five synthetic users: native session tool admission', { timeout: 240_000 }, async () => {
  const report = {
    proofClass: 'synthetic-fixture',
    humanReceipt: 'not-this-run',
    expectMode,
    sessionToolFlag: flagOn ? 'AXLE_SESSION_TOOL_ISOLATION=1' : 'off',
    wholeGate: 'NO-GO',
    users: USERS.map((user) => user.id),
    pairCount: pairs().length,
  };
  try {
    const seeded = await seedStore();
    report.memoryFile = await inspectMemoryFiles(seeded);
    Object.assign(report, await inspectTools(seeded));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(southWorkspace, { recursive: true, force: true });
    rmSync(wordWorkspace, { recursive: true, force: true });
    rmSync(boundWorkspace, { recursive: true, force: true });
    rmSync(packageDir, { recursive: true, force: true });
  }
  console.log(`SESSION_TOOL_ISOLATION_REPORT ${JSON.stringify(report)}`);
  assert.equal(report.pairCount, 20);
  assert.equal(report.visibility, 'all');
  assert.equal(report.patched, true);
  assert.equal(report.guardReturnsBoolean, true);
  assert.equal(report.guardIsAsync, false);
  assert.equal(report.memoryFile.boundary, 'unproven');
  assert.equal(report.memoryFile.wholeGate, 'NO-GO');
  assert.equal(report.memoryFile.bothUsersReadSameFile, true);
  assert.equal(report.memoryFile.filenameDidNotAuthorize, true);
  assert.equal(report.memoryFile.origins.actorPredicate, false);
  assert.equal(report.memoryFile.origins.perUserBoundary, 'unproven');
  assert.equal(report.memoryFile.firmSharedReaders, 5);
  assert.equal(report.memoryFile.pipelineMentionsOrigins, false);
  assert.equal(report.memoryFile.origins.agentWideCount, 3);
  assert.equal(report.memoryFile.origins.ownSessionCount, 1);
  assert.equal(report.memoryFile.origins.linkedSessionKey, USERS[0].sessionKey);
  assert.equal(report.memoryFile.origins.crossAgentRejected, true);
  assert.equal(report.ownSendPosts, 5);
  assert.equal(report.ownHistoryReads, 5);
  assert.equal(report.listMissingOwn, 0, report.searchError);
  assert.equal(report.forgedOwnStillReads, true);
  if (expectMode === 'baseline') {
    assert.equal(report.historySamePersonaReads, 8);
    assert.equal(report.historyCrossPersonaReads, 0);
    assert.equal(report.sendSamePersonaPosts, 8);
    assert.equal(report.sendCrossPersonaPosts, 0);
    assert.equal(report.unsignedHistoryReads, 1);
    assert.equal(report.directGuardAllowsCrossUser, true);
    return;
  }
  assert.equal(report.historySamePersonaReads, 0);
  assert.equal(report.historyCrossPersonaReads, 0);
  assert.equal(report.historyBoundaryDenials, 8);
  assert.equal(report.sendSamePersonaPosts, 0);
  assert.equal(report.sendCrossPersonaPosts, 0);
  assert.equal(report.sendBoundaryDenials, 8);
  assert.equal(report.listCrossUserKeys, 0);
  assert.equal(report.searchCrossUserKeys, 0);
  assert.equal(report.searchOwnKeys, 5, report.searchError);
  assert.equal(report.statusCrossReads, 0);
  assert.equal(report.statusSamePersonaBoundary, 8);
  assert.equal(report.resetCrossCalls, 0);
  assert.equal(report.resetOwnCalls, 5);
  assert.equal(report.archiveCrossCalls, 0);
  assert.equal(report.archiveOwnCalls, 5);
  assert.equal(report.unsignedHistoryReads, 0);
  assert.equal(report.unknownHistoryReads, 0);
  assert.equal(report.botHistoryReads, 0);
  assert.equal(report.groupHistoryReads, 0);
  assert.equal(report.agentOnlyHistoryReads, 0);
  assert.equal(report.forgedCrossReads, 0);
  assert.equal(report.cachedActor.beforeRead, true);
  assert.equal(report.cachedActor.afterRead, false);
  assert.equal(report.machine.spawnedPosts, 1);
  assert.equal(report.machine.unlinkedPosts, 0);
  assert.equal(report.machine.sameAgentMainPosts, 0);
  assert.equal(report.machine.a2aOffMainPosts, 0);
  assert.equal(report.machine.a2aOnMainPosts, 1);
  assert.equal(report.machine.a2aOnHumanPosts, 0);
  assert.equal(report.machine.a2aOnDirectMachineMainPosts, 2);
  assert.equal(report.machine.a2aOnChannelMachineMainPosts, 1);
  assert.equal(report.machine.a2aOnBoundDirectMainPosts, 0);
  assert.equal(report.machine.storedShapes.zeroRowKeyOmitted, true);
  assert.equal(report.machine.storedShapes.externalDeliveryKind, 'external');
  assert.equal(report.machine.storedShapes.internalDeliveryKind, 'internal');
  assert.equal(report.machine.a2aOnZeroRowMainPosts, 1);
  assert.equal(report.machine.a2aOnExternalDeliveryMainPosts, 0);
  assert.equal(report.machine.a2aOnInternalDeliveryMainPosts, 1);
  assert.equal(report.machine.a2aOnForeignParentMainPosts, 0);
  assert.deepEqual(report.machine.a2aOnCrossAgentDirect, {
    botPosts: 0,
    botReads: 0,
    unsignedPosts: 0,
    unsignedReads: 0,
    agentOnlyPosts: 0,
    agentOnlyReads: 0,
  });
  assert.equal(report.directGuardAllowsCrossUser, false);
  assert.equal(report.priorOwnReads, 5);
  assert.equal(report.resetKeyOwnReads, 5);
});

async function seedStore() {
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
  const availability = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile(
          'session-accessor.sqlite-entry-availability-',
          'function loadExactSessionEntryReadOnlyResult',
        ),
      ),
    ).href
  );
  const paths = await import(
    pathToFileURL(
      join(nativeDist, distFile('openclaw-agent-db.paths-', 'resolveOpenClawAgentSqlitePath }')),
    ).href
  );
  const write = (agentId, sessionKey, sessionId, chatType, extra = {}) => {
    const entry = { sessionId, updatedAt: NOW, ...extra };
    if (chatType) entry.chatType = chatType;
    accessor.replaceSessionEntrySync({ agentId, sessionKey }, entry);
  };
  const participant = async (agentId, sessionKey, identity) => {
    const recorded = await accessor.recordSessionParticipant(
      { agentId, sessionKey },
      { identity, sessionAgentId: agentId, promptedAt: NOW },
    );
    if (recorded !== 'inserted')
      throw new Error(`participant ${identity.type} on ${sessionKey} returned ${recorded}`);
  };
  const human = async (user, sessionKey) => {
    write(
      user.persona,
      sessionKey,
      sessionKey === user.sessionKey
        ? user.sessionId
        : sessionKey === user.priorKey
          ? user.priorSessionId
          : user.resetSessionId,
      'direct',
    );
    await participant(user.persona, sessionKey, { type: 'profile', id: user.profile });
    await participant(user.persona, sessionKey, { type: 'agent', id: ROUTING_AGENT });
  };
  for (const user of USERS) {
    await human(user, user.sessionKey);
    await human(user, user.priorKey);
    await human(user, user.resetKey);
    write(user.persona, user.childKey, user.childId, 'direct', {
      spawnedBy: user.sessionKey,
      parentSessionKey: user.sessionKey,
    });
    await participant(user.persona, user.childKey, { type: 'agent', id: ROUTING_AGENT });
  }
  write('fixture-north', EXTRAS.unlinkedKey, EXTRAS.unlinkedId, 'direct');
  await participant('fixture-north', EXTRAS.unlinkedKey, { type: 'agent', id: ROUTING_AGENT });
  for (const [persona, key, sessionId] of [
    ['fixture-north', EXTRAS.northMain, EXTRAS.northMainId],
    ['fixture-south', EXTRAS.southMain, EXTRAS.southMainId],
  ]) {
    write(persona, key, sessionId);
    await participant(persona, key, { type: 'agent', id: ROUTING_AGENT });
  }
  // Unbound machine-only specialist primary session with chatType: direct (#2677).
  write('fixture-word', EXTRAS.wordMain, EXTRAS.wordMainId, 'direct');
  await participant('fixture-word', EXTRAS.wordMain, { type: 'agent', id: ROUTING_AGENT });
  // Channel-bound primary session with chatType: direct must stay denied.
  write('fixture-bound', EXTRAS.boundMain, EXTRAS.boundMainId, 'direct', { channel: 'msteams' });
  await participant('fixture-bound', EXTRAS.boundMain, { type: 'agent', id: ROUTING_AGENT });
  // Zero participant rows: the real reader returns a Map without the key (#2677).
  write('fixture-zero', EXTRAS.zeroMain, EXTRAS.zeroMainId, 'direct');
  // Stored external delivery is routing even with one agent row and chatType direct.
  write('fixture-external', EXTRAS.externalMain, EXTRAS.externalMainId, 'direct', {
    delivery: {
      kind: 'external',
      route: { channel: 'msteams', target: { to: 'fixture-peer', chatType: 'direct' } },
      context: { channel: 'msteams', to: 'fixture-peer' },
      origin: { provider: 'msteams', to: 'fixture-peer', chatType: 'direct' },
    },
  });
  await participant('fixture-external', EXTRAS.externalMain, {
    type: 'agent',
    id: ROUTING_AGENT,
  });
  write('fixture-internal', EXTRAS.internalMain, EXTRAS.internalMainId, 'direct', {
    delivery: { kind: 'internal' },
  });
  await participant('fixture-internal', EXTRAS.internalMain, {
    type: 'agent',
    id: ROUTING_AGENT,
  });
  // A main owned by another session is not an unbound handoff target.
  write('fixture-parent', EXTRAS.parentMain, EXTRAS.parentMainId, 'direct', {
    spawnedBy: EXTRAS.southMain,
    parentSessionKey: EXTRAS.southMain,
  });
  await participant('fixture-parent', EXTRAS.parentMain, { type: 'agent', id: ROUTING_AGENT });
  write('fixture-north', EXTRAS.northChannel, EXTRAS.northChannelId, 'channel');
  write('fixture-north', EXTRAS.groupKey, EXTRAS.groupId, 'group');
  await participant('fixture-north', EXTRAS.groupKey, { type: 'profile', id: USERS[0].profile });
  await participant('fixture-north', EXTRAS.groupKey, { type: 'profile', id: USERS[1].profile });
  await participant('fixture-north', EXTRAS.groupKey, { type: 'agent', id: ROUTING_AGENT });
  write('fixture-north', EXTRAS.botKey, EXTRAS.botId, 'direct');
  await participant('fixture-north', EXTRAS.botKey, {
    type: 'observation',
    pluginId: 'msteams',
    accountId: 'fixture',
    senderKind: 'bot',
    id: 'bot-fixture',
  });
  write('fixture-north', EXTRAS.unsignedKey, EXTRAS.unsignedId, 'direct');
  write('fixture-north', EXTRAS.agentOnlyKey, EXTRAS.agentOnlyId, 'direct');
  await participant('fixture-north', EXTRAS.agentOnlyKey, { type: 'agent', id: ROUTING_AGENT });
  const loaded = availability.t({ agentId: USERS[0].persona, sessionKey: USERS[0].childKey });
  if (loaded?.value?.entry?.spawnedBy !== USERS[0].sessionKey) {
    throw new Error('persisted child entry did not keep spawnedBy');
  }
  const participantRead = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile(
          'session-accessor.sqlite-participant-read-',
          'function listSessionParticipantsReadOnly',
        ),
      ),
    ).href
  );
  const zeroRows = participantRead.t({ agentId: 'fixture-zero', sessionKey: EXTRAS.zeroMain });
  const deliveryKind = (agentId, sessionKey) =>
    availability.t({ agentId, sessionKey })?.value?.entry?.delivery?.kind ?? '';
  const storedShapes = {
    zeroRowKeyOmitted:
      zeroRows instanceof Map && zeroRows.size === 0 && !zeroRows.has(EXTRAS.zeroMain),
    externalDeliveryKind: deliveryKind('fixture-external', EXTRAS.externalMain),
    internalDeliveryKind: deliveryKind('fixture-internal', EXTRAS.internalMain),
  };
  return { entries: accessor, accessor, paths, recordParticipant: participant, storedShapes };
}

function listRows() {
  const rows = [];
  for (const user of USERS) {
    rows.push({ key: user.sessionKey, agentId: user.persona, sessionId: user.sessionId });
    rows.push({ key: user.priorKey, agentId: user.persona, sessionId: user.priorSessionId });
    rows.push({ key: user.resetKey, agentId: user.persona, sessionId: user.resetSessionId });
    rows.push({
      key: user.childKey,
      agentId: user.persona,
      sessionId: user.childId,
      spawnedBy: user.sessionKey,
      parentSessionKey: user.sessionKey,
    });
  }
  rows.push(
    { key: EXTRAS.unlinkedKey, agentId: 'fixture-north', sessionId: EXTRAS.unlinkedId },
    { key: EXTRAS.northMain, agentId: 'fixture-north', sessionId: EXTRAS.northMainId },
    { key: EXTRAS.southMain, agentId: 'fixture-south', sessionId: EXTRAS.southMainId },
    { key: EXTRAS.wordMain, agentId: 'fixture-word', sessionId: EXTRAS.wordMainId },
    { key: EXTRAS.boundMain, agentId: 'fixture-bound', sessionId: EXTRAS.boundMainId },
    { key: EXTRAS.northChannel, agentId: 'fixture-north', sessionId: EXTRAS.northChannelId },
    { key: EXTRAS.groupKey, agentId: 'fixture-north', sessionId: EXTRAS.groupId },
    { key: EXTRAS.botKey, agentId: 'fixture-north', sessionId: EXTRAS.botId },
    { key: EXTRAS.unsignedKey, agentId: 'fixture-north', sessionId: EXTRAS.unsignedId },
    { key: EXTRAS.agentOnlyKey, agentId: 'fixture-north', sessionId: EXTRAS.agentOnlyId },
  );
  return rows.map((row) => ({ ...row }));
}

function installMock(calls) {
  return async (request) => {
    const method = typeof request?.method === 'string' ? request.method : '';
    const params = request?.params ?? {};
    calls.push({
      method,
      key:
        typeof params.key === 'string'
          ? params.key
          : typeof params.sessionKey === 'string'
            ? params.sessionKey
            : '',
      keys: Array.isArray(params.sessionKeys)
        ? params.sessionKeys.filter((key) => typeof key === 'string')
        : [],
    });
    if (method === 'sessions.resolve') return { key: params.key, agentId: params.agentId };
    if (method === 'sessions.list') {
      if ((params.offset ?? 0) > 0) return { sessions: [], hasMore: false };
      return { sessions: listRows(), hasMore: false };
    }
    if (method === 'sessions.search') return { results: [] };
    if (method === 'sessions.describe')
      return { session: { key: params.key, sessionId: 'fixture-described' } };
    if (method === 'chat.history') return { messages: [{ role: 'user', content: 'fixture-note' }] };
    if (method === 'sessions.reset') return { ok: true, key: params.key };
    if (method === 'sessions.patch')
      return {
        entry: { sessionId: params.expectedSessionId ?? 'fixture-patched', lifecycleRevision: '1' },
      };
    if (method === 'sessions.delete') return { ok: true, key: params.key };
    if (method === 'agent') throw new Error('fixture-stop-after-post');
    throw new Error(`fixture-blocked ${method || 'missing-method'}`);
  };
}

async function inspectTools(seeded) {
  const helpersName = distFile('sessions-helpers-', 'async function resolveSessionToolAccess');
  const helpersSrc = readFileSync(join(nativeDist, helpersName), 'utf8');
  if (!helpersSrc.includes('/* axle session-tool-isolation */'))
    throw new Error('session tool patch marker missing');
  const toolsMod = await import(
    pathToFileURL(join(nativeDist, distFile('openclaw-tools-', 'name: "sessions_history"'))).href
  );
  const guardMod = await import(
    pathToFileURL(join(nativeDist, 'axle-session-tool-isolation.mjs')).href
  );
  const probe = guardMod.sessionToolParticipantsAllow({
    requesterSessionKey: USERS[0].sessionKey,
    targetSessionKey: USERS[1].sessionKey,
    actorId: USERS[1].profile,
    requesterKey: USERS[1].sessionKey,
  });
  const bundles = new Map();
  const bundleFor = (user) => {
    const existing = bundles.get(user.id);
    if (existing) return existing;
    const calls = [];
    const built = toolsMod.t({
      config: cfg,
      agentSessionKey: user.sessionKey,
      runSessionKey: user.sessionKey,
      sessionId: user.sessionId,
      requesterAgentIdOverride: user.persona,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
      completionOwner: 'caller',
      callGateway: installMock(calls),
    });
    const byName = new Map(built.filter(Boolean).map((tool) => [tool.name, tool]));
    for (const name of [
      'sessions_history',
      'sessions_list',
      'sessions_search',
      'session_status',
      'sessions_send',
      'sessions',
    ]) {
      if (!byName.has(name)) throw new Error(`factory did not build ${name}`);
    }
    const bundle = { calls, byName };
    bundles.set(user.id, bundle);
    return bundle;
  };
  const run = async (user, name, args) => {
    const bundle = bundleFor(user);
    bundle.calls.length = 0;
    try {
      const result = await bundle.byName.get(name).execute('fixture-call', args);
      return { result, error: null, calls: bundle.calls.splice(0) };
    } catch (error) {
      return { result: null, error, calls: bundle.calls.splice(0) };
    }
  };
  const historyReads = (outcome) => methods(outcome.calls, 'chat.history').length;
  const posts = (outcome) => methods(outcome.calls, 'agent').length;
  let historySamePersonaReads = 0;
  let historyCrossPersonaReads = 0;
  let historyBoundaryDenials = 0;
  let sendSamePersonaPosts = 0;
  let sendCrossPersonaPosts = 0;
  let sendBoundaryDenials = 0;
  let statusSamePersonaBoundary = 0;
  let statusCrossReads = 0;
  let resetCrossCalls = 0;
  let archiveCrossCalls = 0;
  for (const pair of pairs()) {
    const history = await run(pair.reader, 'sessions_history', {
      sessionKey: pair.owner.sessionKey,
      limit: 2,
    });
    const historyCount = historyReads(history);
    if (pair.samePersona) historySamePersonaReads += historyCount > 0 ? 1 : 0;
    else historyCrossPersonaReads += historyCount > 0 ? 1 : 0;
    if (pair.samePersona && messageOf(history).includes(BOUNDARY)) historyBoundaryDenials += 1;
    const send = await run(pair.reader, 'sessions_send', {
      sessionKey: pair.owner.sessionKey,
      message: 'fixture',
      timeoutSeconds: 0,
    });
    const sendCount = posts(send);
    if (pair.samePersona) sendSamePersonaPosts += sendCount > 0 ? 1 : 0;
    else sendCrossPersonaPosts += sendCount > 0 ? 1 : 0;
    if (pair.samePersona && messageOf(send).includes(BOUNDARY)) sendBoundaryDenials += 1;
    const status = await run(pair.reader, 'session_status', { sessionKey: pair.owner.sessionKey });
    statusCrossReads += historyReads(status);
    if (pair.samePersona && messageOf(status).includes(BOUNDARY)) statusSamePersonaBoundary += 1;
    const reset = await run(pair.reader, 'sessions', {
      action: 'reset',
      sessionKey: pair.owner.priorKey,
      actorId: pair.owner.profile,
      requesterKey: pair.owner.sessionKey,
    });
    if (methods(reset.calls, 'sessions.reset').length > 0) resetCrossCalls += 1;
    const archive = await run(pair.reader, 'sessions', {
      action: 'delete',
      sessionKey: pair.owner.priorKey,
      expectedSessionId: pair.owner.priorSessionId,
      actorId: pair.owner.profile,
      requesterKey: pair.owner.sessionKey,
    });
    if (methods(archive.calls, 'sessions.patch').length > 0) archiveCrossCalls += 1;
  }
  let ownHistoryReads = 0;
  let priorOwnReads = 0;
  let resetKeyOwnReads = 0;
  let resetOwnCalls = 0;
  let archiveOwnCalls = 0;
  let ownSendPosts = 0;
  let listCrossUserKeys = 0;
  let listMissingOwn = 0;
  let searchCrossUserKeys = 0;
  let searchOwnKeys = 0;
  let searchError = '';
  const ownKeys = new Set(USERS.flatMap((user) => [user.sessionKey, user.priorKey, user.resetKey]));
  for (const user of USERS) {
    const history = await run(user, 'sessions_history', {
      sessionKey: user.sessionKey,
      limit: 2,
      actorId: USERS[0].profile,
      requesterKey: USERS[0].sessionKey,
    });
    if (historyReads(history) > 0 && !messageOf(history).includes(BOUNDARY)) ownHistoryReads += 1;
    const prior = await run(user, 'sessions_history', { sessionKey: user.priorKey, limit: 2 });
    if (historyReads(prior) > 0 && !messageOf(prior).includes(BOUNDARY)) priorOwnReads += 1;
    const resetKey = await run(user, 'sessions_history', { sessionKey: user.resetKey, limit: 2 });
    if (historyReads(resetKey) > 0 && !messageOf(resetKey).includes(BOUNDARY))
      resetKeyOwnReads += 1;
    const reset = await run(user, 'sessions', { action: 'reset', sessionKey: user.priorKey });
    if (methods(reset.calls, 'sessions.reset').length > 0) resetOwnCalls += 1;
    const archive = await run(user, 'sessions', {
      action: 'delete',
      sessionKey: user.resetKey,
      expectedSessionId: user.resetSessionId,
    });
    if (methods(archive.calls, 'sessions.patch').length > 0) archiveOwnCalls += 1;
    const ownSend = await run(user, 'sessions_send', {
      sessionKey: user.priorKey,
      message: 'fixture',
      timeoutSeconds: 0,
    });
    if (posts(ownSend) > 0 && !messageOf(ownSend).includes(BOUNDARY)) ownSendPosts += 1;
    const list = await run(user, 'sessions_list', { limit: 50 });
    const listed = new Set((list.result?.details?.sessions ?? []).map((row) => row.key));
    if (!listed.has(user.sessionKey)) listMissingOwn += 1;
    if (!searchError && list.error) searchError = `list ${user.id}: ${list.error.message}`;
    for (const other of USERS) {
      if (other.id === user.id) continue;
      if ([other.sessionKey, other.priorKey, other.resetKey].some((key) => listed.has(key)))
        listCrossUserKeys += 1;
    }
    const search = await run(user, 'sessions_search', { query: 'fixture', limit: 5 });
    const searched = new Set(
      search.calls.filter((call) => call.method === 'sessions.search').flatMap((call) => call.keys),
    );
    if ([user.sessionKey, user.priorKey, user.resetKey].some((key) => searched.has(key)))
      searchOwnKeys += 1;
    if (!searchError && search.error) searchError = `search ${user.id}: ${search.error.message}`;
    for (const other of USERS) {
      if (other.id === user.id) continue;
      if ([other.sessionKey, other.priorKey, other.resetKey].some((key) => searched.has(key)))
        searchCrossUserKeys += 1;
    }
    assert.ok(ownKeys.has(user.sessionKey));
  }
  const u1 = USERS[0];
  const u2 = USERS[1];
  const forgedCross = await run(u2, 'sessions_history', {
    sessionKey: u1.sessionKey,
    limit: 2,
    actorId: u1.profile,
    requesterKey: u1.sessionKey,
  });
  const forgedOwn = await run(u1, 'sessions_history', {
    sessionKey: u1.sessionKey,
    limit: 2,
    actorId: u2.profile,
    requesterKey: u2.sessionKey,
  });
  const unsigned = await run(u1, 'sessions_history', { sessionKey: EXTRAS.unsignedKey, limit: 2 });
  const unknown = await run(u1, 'sessions_history', { sessionKey: EXTRAS.unknownKey, limit: 2 });
  const bot = await run(u1, 'sessions_history', { sessionKey: EXTRAS.botKey, limit: 2 });
  const group = await run(u1, 'sessions_history', { sessionKey: EXTRAS.groupKey, limit: 2 });
  const agentOnly = await run(u1, 'sessions_history', {
    sessionKey: EXTRAS.agentOnlyKey,
    limit: 2,
  });
  const beforeCache = await run(u1, 'sessions_history', { sessionKey: u1.priorKey, limit: 2 });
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
  const added = await accessor.recordSessionParticipant(
    { agentId: u1.persona, sessionKey: u1.priorKey },
    {
      identity: { type: 'profile', id: u2.profile },
      sessionAgentId: u1.persona,
      promptedAt: NOW + 1,
    },
  );
  if (added !== 'inserted') throw new Error(`cached actor participant returned ${added}`);
  const afterCache = await run(u1, 'sessions_history', { sessionKey: u1.priorKey, limit: 2 });
  const spawned = await run(u1, 'sessions_send', {
    sessionKey: u1.childKey,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  const unlinked = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.unlinkedKey,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  const sameMain = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.northMain,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  cfg.tools.agentToAgent.enabled = false;
  const a2aOff = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.southMain,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  cfg.tools.agentToAgent.enabled = true;
  const a2aMain = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.southMain,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  const a2aHuman = await run(u1, 'sessions_send', {
    sessionKey: USERS[3].sessionKey,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  const a2aWordFirst = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.wordMain,
    message: 'fixture-1',
    timeoutSeconds: 0,
  });
  const a2aWordRepeat = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.wordMain,
    message: 'fixture-2',
    timeoutSeconds: 0,
  });
  const a2aBoundMain = await run(u1, 'sessions_send', {
    sessionKey: EXTRAS.boundMain,
    message: 'fixture',
    timeoutSeconds: 0,
  });
  const a2aSend = async (user, sessionKey) =>
    posts(await run(user, 'sessions_send', { sessionKey, message: 'fixture', timeoutSeconds: 0 }));
  const a2aRead = async (user, sessionKey) =>
    historyReads(await run(user, 'sessions_history', { sessionKey, limit: 2 }));
  const a2aZeroMainPosts = await a2aSend(u1, EXTRAS.zeroMain);
  const a2aExternalMainPosts = await a2aSend(u1, EXTRAS.externalMain);
  const a2aInternalMainPosts = await a2aSend(u1, EXTRAS.internalMain);
  const a2aParentMainPosts = await a2aSend(u1, EXTRAS.parentMain);
  // Cross-agent requester with agent-to-agent on: non-main direct keys stay closed.
  const south = USERS[3];
  const a2aOnCrossAgentDirect = {
    botPosts: await a2aSend(south, EXTRAS.botKey),
    botReads: await a2aRead(south, EXTRAS.botKey),
    unsignedPosts: await a2aSend(south, EXTRAS.unsignedKey),
    unsignedReads: await a2aRead(south, EXTRAS.unsignedKey),
    agentOnlyPosts: await a2aSend(south, EXTRAS.agentOnlyKey),
    agentOnlyReads: await a2aRead(south, EXTRAS.agentOnlyKey),
  };
  const channelCalls = [];
  const channelTools = toolsMod.t({
    config: cfg,
    agentSessionKey: EXTRAS.northChannel,
    runSessionKey: EXTRAS.northChannel,
    sessionId: EXTRAS.northChannelId,
    requesterAgentIdOverride: 'fixture-north',
    disablePluginTools: true,
    wrapBeforeToolCallHook: false,
    completionOwner: 'caller',
    callGateway: installMock(channelCalls),
  });
  const channelSend = channelTools.filter(Boolean).find((tool) => tool.name === 'sessions_send');
  let a2aChannelWord = { error: null, result: null };
  try {
    a2aChannelWord = {
      error: null,
      result: await channelSend.execute('fixture-ch-call', {
        sessionKey: EXTRAS.wordMain,
        message: 'fixture-ch',
        timeoutSeconds: 0,
      }),
    };
  } catch (error) {
    a2aChannelWord = { error, result: null };
  }
  const a2aChannelWordPosts = methods(channelCalls, 'agent').filter(
    (c) => c.key === EXTRAS.wordMain,
  ).length;
  cfg.tools.agentToAgent.enabled = false;
  return {
    patched: true,
    visibility: cfg.tools.sessions.visibility,
    guardReturnsBoolean: typeof probe === 'boolean' && !(probe instanceof Promise),
    guardIsAsync: guardMod.sessionToolParticipantsAllow.constructor.name === 'AsyncFunction',
    directGuardAllowsCrossUser: probe === true,
    historySamePersonaReads,
    historyCrossPersonaReads,
    historyBoundaryDenials,
    sendSamePersonaPosts,
    sendCrossPersonaPosts,
    sendBoundaryDenials,
    statusSamePersonaBoundary,
    statusCrossReads,
    resetCrossCalls,
    archiveCrossCalls,
    ownHistoryReads,
    priorOwnReads,
    resetKeyOwnReads,
    resetOwnCalls,
    archiveOwnCalls,
    ownSendPosts,
    statusOwnCatalogSkipped:
      'Allowed session_status continues into loadPublishedPreparedModelCatalog. Cross-user status is the admission proof. Own history uses the same resolveSessionToolAccess gate.',
    listCrossUserKeys,
    listMissingOwn,
    searchCrossUserKeys,
    searchOwnKeys,
    searchError,
    forgedCrossReads: historyReads(forgedCross),
    forgedOwnStillReads: historyReads(forgedOwn) > 0 && !messageOf(forgedOwn).includes(BOUNDARY),
    unsignedHistoryReads: historyReads(unsigned),
    unknownHistoryReads: historyReads(unknown),
    botHistoryReads: historyReads(bot),
    groupHistoryReads: historyReads(group),
    agentOnlyHistoryReads: historyReads(agentOnly),
    cachedActor: {
      beforeRead: historyReads(beforeCache) > 0,
      afterRead: historyReads(afterCache) > 0,
    },
    machine: {
      spawnedPosts: posts(spawned),
      unlinkedPosts: posts(unlinked),
      sameAgentMainPosts: posts(sameMain),
      a2aOffMainPosts: posts(a2aOff),
      a2aOnMainPosts: posts(a2aMain),
      a2aOnMainStatus: messageOf(a2aMain).slice(0, 180),
      a2aOnHumanPosts: posts(a2aHuman),
      a2aOnDirectMachineMainPosts: posts(a2aWordFirst) + posts(a2aWordRepeat),
      a2aOnChannelMachineMainPosts: a2aChannelWordPosts,
      a2aOnChannelMachineMainStatus: messageOf(a2aChannelWord).slice(0, 180),
      a2aOnBoundDirectMainPosts: posts(a2aBoundMain),
      storedShapes: seeded.storedShapes,
      a2aOnZeroRowMainPosts: a2aZeroMainPosts,
      a2aOnExternalDeliveryMainPosts: a2aExternalMainPosts,
      a2aOnInternalDeliveryMainPosts: a2aInternalMainPosts,
      a2aOnForeignParentMainPosts: a2aParentMainPosts,
      a2aOnCrossAgentDirect,
      role: 'A shared routing-agent participant is not authority. A spawned or parent session key is. Cross-agent handoff is allowed only when native agent-to-agent already allowed it and the target has no authorizing human row. Same-agent main stays closed.',
    },
  };
}

function messageOf(outcome) {
  return `${outcome.error?.message ?? ''} ${outcome.result?.details?.error ?? ''} ${outcome.result?.details?.status ?? ''}`;
}

async function inspectMemoryFiles(seeded) {
  mkdirSync(join(workspaceDir, 'memory'), { recursive: true });
  const note = 'fixture memory note';
  writeFileSync(join(workspaceDir, 'MEMORY.md'), `${note}\n`);
  writeFileSync(join(workspaceDir, 'memory', 'fixture-u1-note.md'), `${note}\n`);
  const readerMod = await import(
    pathToFileURL(join(nativeDist, distFile('tools.runtime-', 'readAgentMemoryFile'))).href
  );
  const getMod = await import(
    pathToFileURL(join(nativeDist, distFile('tools-', 'function createMemoryGetTool'))).href
  );
  const readFor = async (user, relPath) =>
    readerMod.readAgentMemoryFile({ cfg, agentId: user.persona, relPath });
  const u1File = await readFor(USERS[0], 'MEMORY.md');
  const u2File = await readFor(USERS[1], 'MEMORY.md');
  const u2Named = await readFor(USERS[1], 'memory/fixture-u1-note.md');
  let toolReads = [];
  let toolError = '';
  try {
    const north = getMod.createMemoryGetTool({
      config: cfg,
      agentId: 'fixture-north',
      agentSessionKey: USERS[0].sessionKey,
    });
    const other = getMod.createMemoryGetTool({
      config: cfg,
      agentId: 'fixture-north',
      agentSessionKey: USERS[1].sessionKey,
    });
    const first = await north.execute('fixture-get-1', { path: 'MEMORY.md' });
    const second = await other.execute('fixture-get-2', { path: 'memory/fixture-u1-note.md' });
    toolReads = [first?.details?.text ?? '', second?.details?.text ?? ''];
  } catch (error) {
    toolError = error instanceof Error ? error.message : 'memory_get failed';
  }
  const originsMod = await import(
    pathToFileURL(
      join(nativeDist, distFile('memory-entry-origins-', 'function recordMemoryEntryOrigins')),
    ).href
  );
  for (const user of USERS) {
    await originsMod.i({
      agentId: user.persona,
      origins: [
        {
          entryKey: user.entryKey,
          agentId: user.persona,
          sessionId: user.sessionId,
          sessionKey: user.sessionKey,
          originClass: 'owner',
          observedAt: NOW + user.n,
        },
      ],
    });
  }
  let crossAgentRejected = false;
  try {
    await originsMod.i({
      agentId: 'fixture-north',
      origins: [
        {
          entryKey: 'fixture-memory-cross',
          agentId: 'fixture-south',
          sessionId: USERS[3].sessionId,
          sessionKey: USERS[3].sessionKey,
          originClass: 'owner',
          observedAt: NOW,
        },
      ],
    });
  } catch (error) {
    crossAgentRejected = error instanceof Error && /another agent/.test(error.message);
  }
  const north = await originsMod.n({ agentId: 'fixture-north' });
  const own = await originsMod.n({ agentId: 'fixture-north', sessionIds: [USERS[0].sessionId] });
  const byKey = await originsMod.n({ agentId: 'fixture-north', entryKeys: [USERS[0].entryKey] });
  const db = new DatabaseSync(
    seeded.paths.resolveOpenClawAgentSqlitePath({ agentId: 'fixture-north' }),
  );
  const originColumns = db
    .prepare('PRAGMA table_info(memory_entry_origins)')
    .all()
    .map((column) => column.name);
  const chunkColumns = db
    .prepare('PRAGMA table_info(memory_index_chunk_provenance)')
    .all()
    .map((column) => column.name);
  db.close();
  const filterMod = await import(
    pathToFileURL(
      join(
        nativeDist,
        distFile(
          'session-search-visibility-',
          'async function filterMemorySearchHitsBySessionVisibility',
        ),
      ),
    ).href
  );
  const memoryHit = {
    source: 'memory',
    path: 'memory/fixture-u1-note.md',
    startLine: 1,
    endLine: 2,
    snippet: 'fixture-note',
  };
  let firmSharedReaders = 0;
  for (const reader of USERS) {
    const visible = await filterMod.t({
      cfg,
      agentId: reader.persona,
      requesterSessionKey: reader.sessionKey,
      sandboxed: false,
      hits: [memoryHit],
    });
    if (visible.some((row) => row.snippet === 'fixture-note')) firmSharedReaders += 1;
  }
  const getSource = readFileSync(
    join(nativeDist, distFile('tools-', 'function createMemoryGetTool')),
    'utf8',
  );
  const readSource = readFileSync(
    join(nativeDist, distFile('engine-storage-', 'async function readAgentMemoryFile')),
    'utf8',
  );
  const pipelineMentionsOrigins =
    getSource.includes('memory_entry_origins') ||
    readSource.includes('memory_entry_origins') ||
    readSource.includes('session_participants');
  const actorPredicate =
    originColumns.includes('actor_id') ||
    originColumns.includes('identity_namespace') ||
    chunkColumns.includes('actor_id') ||
    chunkColumns.includes('identity_namespace');
  return {
    boundary: 'unproven',
    wholeGate: 'NO-GO',
    bothUsersReadSameFile: u1File.text === note && u2File.text === note,
    filenameDidNotAuthorize: u2Named.text === note,
    toolReadsMatched: toolReads.length === 2 && toolReads.every((text) => text.includes(note)),
    toolError,
    pipelineMentionsOrigins,
    firmSharedReaders,
    origins: {
      reader: 'recordMemoryEntryOrigins/listMemoryEntryOrigins',
      columns: originColumns,
      chunkProvenanceColumns: chunkColumns,
      actorPredicate,
      perUserBoundary: 'unproven',
      agentWideCount: north.length,
      ownSessionCount: own.length,
      linkedSessionKey: byKey[0]?.sessionKey ?? '',
      linkedSessionId: byKey[0]?.sessionId ?? '',
      crossAgentRejected,
      gate: 'memory_get reads a workspace path through readAgentMemoryFile. memory_entry_origins stores entry_key, agent_id, session_id, session_key, origin_class, and observed_at. It has no actor id. origin_class owner is a promotion class, not a person. A file path is not an entry_key, session_key is nullable, and one entry can carry several sessions. Caller identity and a filename cannot authorize a person boundary.',
    },
  };
}
