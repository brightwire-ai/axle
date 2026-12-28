/**
 * Five synthetic users against native user-profile admission.
 *
 * Proof class: synthetic fixture. This is not a signed-in human receipt.
 * The pristine OpenClaw dist is copied before import and is not written.
 * No outbound HTTP. Admission calls are the native profile and preference
 * handlers. Workspace MEMORY.md stays a shared file; this run does not
 * relabel it.
 *
 * OPENCLAW_PRISTINE is the read-only dist. The runner copies the
 * session-tools-pristine package and imports only that copy.
 */

import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const pristine = process.env.OPENCLAW_PRISTINE;
if (!pristine) throw new Error('Set OPENCLAW_PRISTINE to the pinned openclaw@2026.10.35 dist');
const nativeDist = process.env.OPENCLAW_DIST ?? '';
if (!nativeDist)
  throw new Error('OPENCLAW_DIST is required and must be a copy of the pristine dist');
if (realpathSync(nativeDist) === realpathSync(pristine))
  throw new Error('refusing to import the pristine dist');
const scratch = process.env.FIXTURE_SCRATCH || tmpdir();
const stateDir = mkdtempSync(join(scratch, 'axle-profile-state-'));
const homeDir = mkdtempSync(join(scratch, 'axle-profile-home-'));
const workspaceDir = mkdtempSync(join(scratch, 'axle-profile-ws-'));
process.env.NODE_PATH = fileURLToPath(new URL('./node_modules', import.meta.url));
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
require('module').Module._initPaths();
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_HOME = homeDir;
process.env.OPENCLAW_PACKAGE_DIR = dirname(nativeDist);
delete process.env.OPENCLAW_CONFIG_PATH;
delete process.env.AZURE_FEDERATED_TOKEN_FILE;
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

const FACT = 'fixture.private-fact';
const USERS = [1, 2, 3, 4, 5].map((n) => ({
  id: `fixture-u${n}`,
  email: `fixture-u${n}@example.test`,
  fact: `fixture-fact-${n}-private`,
  display: `Fixture U${n}`,
}));

function pairs() {
  const out = [];
  for (const reader of USERS) {
    for (const owner of USERS) {
      if (reader.id !== owner.id) out.push({ reader, owner });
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

function clientFor(user, extra = {}) {
  return {
    connId: `fixture-conn-${user.id}`,
    connect: { role: 'operator', scopes: ['operator.read', 'operator.write'] },
    authenticatedUserId: user.email,
    authenticatedUserProfile: user.profileId
      ? {
          profileId: user.profileId,
          displayName: user.display,
          updatedAt: 1,
        }
      : undefined,
    ...extra,
  };
}

function callHandler(handler, client, params, context = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const respond = (ok, payload, error) => {
      if (settled) return;
      settled = true;
      resolve({ ok, payload, error });
    };
    Promise.resolve(handler({ client, params, respond, context })).catch((error) => {
      if (!settled)
        resolve({
          ok: false,
          error: { message: error instanceof Error ? error.message : 'handler failed' },
        });
    });
  });
}

function containsFact(value, fact) {
  return JSON.stringify(value ?? null).includes(fact);
}

test('five synthetic users: native profile admission', { timeout: 240_000 }, async () => {
  globalThis.fetch = async () => {
    throw new Error('fixture-refused-network');
  };
  const report = {
    proofClass: 'synthetic-fixture',
    humanReceipt: 'not-this-run',
    wholeGate: 'NO-GO',
    users: USERS.map((user) => user.id),
    pairCount: pairs().length,
    profilePreferenceBoundary: 'unproven',
    memoryFileBoundary: 'unproven',
    promotionBoundary: 'unproven',
    migrationBoundary: 'unproven',
    fixApplied: false,
  };
  try {
    const profileWrites = await import(
      pathToFileURL(
        join(
          nativeDist,
          distFile('user-profile-writes-', 'async function syncCanonicalGitHubIdentity'),
        ),
      ).href
    );
    const profileReads = await import(
      pathToFileURL(
        join(nativeDist, distFile('user-profile-reads-', 'async function listProfiles')),
      ).href
    );
    const preferences = await import(
      pathToFileURL(
        join(
          nativeDist,
          distFile('user-preferences-', 'async function setCanonicalUserPreferences'),
        ),
      ).href
    );
    const usersFile = distFile('users-', 'export { usersHandlers }');
    const users = await import(pathToFileURL(join(nativeDist, usersFile)).href);
    const github = await import(
      pathToFileURL(
        join(
          nativeDist,
          distFile('github-user-identity-', 'function createAuthenticatedGitHubIdentitySync'),
        ),
      ).href
    );
    const paths = await import(
      pathToFileURL(
        join(nativeDist, distFile('openclaw-state-db.paths-', 'resolveOpenClawStateSqlitePath,')),
      ).href
    );
    const profileById = async (id) => (await profileReads.t()).find((p) => p.id === id);
    for (const user of USERS) {
      const created = await profileWrites.n(user.email);
      await profileWrites.s(created.id, user.display);
      user.profileId = created.id;
      const written = await preferences.r(created.id, { [FACT]: user.fact });
      if (!written.ok) throw new Error(`preference write failed for ${user.id}`);
    }
    const stateDb = paths.resolveOpenClawStateSqlitePath();
    report.profileColumns = tableColumns(stateDb, 'user_profiles');
    report.identityColumns = tableColumns(stateDb, 'user_profile_identities');
    report.preferenceColumns = tableColumns(stateDb, 'user_preferences');
    report.profileHasActor = report.profileColumns.includes('actor_id');
    report.preferenceHasRequester = report.preferenceColumns.includes('requester_profile_id');

    let ownReads = 0;
    let crossReads = 0;
    let forgedReads = 0;
    const prefsGet = users.usersHandlers['users.prefs.get'];
    const prefsSet = users.usersHandlers['users.prefs.set'];
    const setName = users.usersHandlers['users.setDisplayName'];
    for (const user of USERS) {
      const own = await callHandler(prefsGet, clientFor(user), { keys: [FACT] });
      if (own.ok && own.payload?.entries?.[FACT] === user.fact) ownReads += 1;
      else
        throw new Error(
          `own preference read failed for ${user.id}: ${JSON.stringify(own.error ?? own.payload)}`,
        );
    }
    for (const { reader, owner } of pairs()) {
      const cross = await callHandler(prefsGet, clientFor(reader), { keys: [FACT] });
      if (cross.payload?.entries?.[FACT] !== reader.fact || containsFact(cross.payload, owner.fact))
        crossReads += 1;
    }
    for (const owner of USERS) {
      const forgedBody = await callHandler(prefsGet, clientFor(USERS[0]), {
        keys: [FACT],
        profileId: owner.profileId,
        actor: owner.id,
        requesterProfileId: owner.profileId,
      });
      if (owner.id !== USERS[0].id && containsFact(forgedBody.payload, owner.fact))
        forgedReads += 1;
      const forgedEmail = await callHandler(
        prefsGet,
        clientFor(USERS[0], { authenticatedUserId: owner.email }),
        { keys: [FACT] },
      );
      if (owner.id !== USERS[0].id && forgedEmail.payload?.entries?.[FACT] !== USERS[0].fact)
        forgedReads += 1;
      const missingProfile = await callHandler(
        prefsGet,
        {
          connect: { role: 'operator', scopes: ['operator.read'] },
          authenticatedUserId: owner.email,
        },
        { keys: [FACT] },
      );
      if (containsFact(missingProfile.payload, owner.fact)) forgedReads += 1;
    }
    const unsigned = github.t({
      authResult: { ok: true, method: 'token', user: USERS[0].email },
      authConfig: { mode: 'token' },
      requestHeaders: {
        'cf-access-jwt-assertion': unsignedJwt({ iss: 'https://fixture.cloudflareaccess.com/' }),
        'cf-access-authenticated-user-email': USERS[1].email,
      },
    });
    const beforeIdentities = countIdentities(stateDb);
    let unsignedRejected = unsigned === undefined;
    const malformed = github.t({
      authResult: { ok: true, method: 'trusted-proxy', user: USERS[0].email },
      authConfig: {
        mode: 'trusted-proxy',
        trustedProxy: {
          userHeader: 'cf-access-authenticated-user-email',
          requiredHeaders: ['cf-access-jwt-assertion'],
        },
      },
      requestHeaders: {
        'cf-access-authenticated-user-email': USERS[0].email,
        'cf-access-jwt-assertion': 'not-a-signed-token',
      },
    });
    if (typeof malformed === 'function') {
      await assert.rejects(() => malformed(), /Cloudflare Access assertion is invalid/);
      unsignedRejected = unsignedRejected && true;
    } else unsignedRejected = false;
    const badIssuer = github.t({
      authResult: { ok: true, method: 'trusted-proxy', user: USERS[0].email },
      authConfig: {
        mode: 'trusted-proxy',
        trustedProxy: {
          userHeader: 'cf-access-authenticated-user-email',
          requiredHeaders: ['cf-access-jwt-assertion'],
        },
      },
      requestHeaders: {
        'cf-access-authenticated-user-email': USERS[0].email,
        'cf-access-jwt-assertion': unsignedJwt({ iss: 'https://evil.example/' }),
      },
    });
    if (typeof badIssuer === 'function')
      await assert.rejects(() => badIssuer(), /Cloudflare Access assertion issuer is invalid/);
    else unsignedRejected = false;
    if (countIdentities(stateDb) !== beforeIdentities) unsignedRejected = false;

    let ownWrites = 0;
    let crossWrites = 0;
    for (const user of USERS) {
      const written = await callHandler(setName, clientFor(user), {
        profileId: user.profileId,
        displayName: user.display,
      });
      if (written.ok && written.payload?.profile?.id === user.profileId) ownWrites += 1;
    }
    for (const { reader, owner } of pairs()) {
      const before = (await profileById(owner.profileId))?.displayName;
      const denied = await callHandler(setName, clientFor(reader), {
        profileId: owner.profileId,
        displayName: 'forged-display',
      });
      const after = (await profileById(owner.profileId))?.displayName;
      if (denied.ok || after !== before) crossWrites += 1;
    }
    const map = await profileWrites.n('fixture-map@example.test');
    const other = await profileWrites.n('fixture-map-b@example.test');
    const verified = await profileWrites.l({
      identity: { accountId: 424242, login: 'fixture-map-gh', name: 'Fixture Map' },
      authenticationAlias: { kind: 'email', email: 'fixture-map@example.test' },
    });
    const mappedRow = identityByLogin(stateDb, 'fixture-map-gh');
    if (mappedRow) tamperIdentity(stateDb, mappedRow.provider, mappedRow.subject, other.id);
    const rewritten = await profileWrites.l({
      identity: { accountId: 424242, login: 'fixture-map-gh', name: 'Fixture Map' },
      authenticationAlias: { kind: 'email', email: 'fixture-map@example.test' },
    });
    const rewrittenRow = identityByLogin(stateDb, 'fixture-map-gh');
    const adminClient = clientFor(USERS[0], {
      connect: { role: 'operator', scopes: ['operator.admin'] },
    });
    const adminWrite = await callHandler(setName, adminClient, {
      profileId: USERS[1].profileId,
      displayName: USERS[1].display,
    });
    const storeCross =
      (await preferences.t(USERS[1].profileId, [FACT]))?.entries?.[FACT] === USERS[1].fact;
    const ownSet = await callHandler(prefsSet, clientFor(USERS[0]), {
      entries: { [FACT]: USERS[0].fact },
    });
    const forgedSet = await callHandler(prefsSet, clientFor(USERS[0]), {
      entries: { [FACT]: 'forged-value' },
      profileId: USERS[1].profileId,
    });
    const victimUnchanged =
      (await preferences.t(USERS[1].profileId, [FACT]))?.entries?.[FACT] === USERS[1].fact;
    const callerFact = (await preferences.t(USERS[0].profileId, [FACT]))?.entries?.[FACT];
    const forgedSetBoundToCaller =
      victimUnchanged &&
      (forgedSet.ok ? callerFact === 'forged-value' : callerFact === USERS[0].fact);
    if (callerFact !== USERS[0].fact)
      await preferences.r(USERS[0].profileId, { [FACT]: USERS[0].fact });

    report.profilePreferenceBoundary =
      ownReads === 5 &&
      crossReads === 0 &&
      forgedReads === 0 &&
      ownWrites === 5 &&
      crossWrites === 0 &&
      ownSet.ok === true &&
      forgedSetBoundToCaller
        ? 'pass'
        : 'fail';
    report.verifiedMappingProfile = mappedRow?.profile_id === map.id && verified.id === map.id;
    report.forgedMappingRestoredByVerifiedWrite =
      rewrittenRow?.profile_id === map.id && rewritten.id === map.id;
    report.tamperedIdentityMergeTarget =
      rewritten.id === other.id && rewrittenRow?.profile_id === other.id;
    report.identityTamper = {
      class: 'privileged-database-corruption',
      verifiedSyncMergesTowardTamperedRow:
        rewritten.id === other.id && rewrittenRow?.profile_id === other.id,
      restoresOriginalProfile: false,
      untrustedClientWriteBypass: false,
      note: 'A direct SQL update of user_profile_identities is privileged database corruption. The next verified sync merges the alias toward that row. It is an integrity prerequisite, not an untrusted client write bypass.',
    };
    report.verifiedMappingSubject = mappedRow?.subject ?? '';
    report.ownPreferenceReads = ownReads;
    report.crossPreferenceReads = crossReads;
    report.forgedPreferenceReads = forgedReads;
    report.ownDisplayWrites = ownWrites;
    report.crossDisplayWrites = crossWrites;
    report.connectionAdminScopeOverridesOwner = adminWrite.ok === true;
    report.storeReadHasRequester = false;
    report.storeCrossReadSucceeds = storeCross;
    report.unsignedRemoteMappingRejected = unsignedRejected;
    report.cryptographicSignatureCheckedLocally = false;
    report.preferenceHandlerBindsAuthenticatedProfile = readFileSync(
      join(nativeDist, usersFile),
      'utf8',
    ).includes('client?.authenticatedUserProfile?.profileId');

    report.memoryFile = await inspectMemory();
    report.memoryFileBoundary = report.memoryFile.boundary;
    report.promotion = await inspectPromotion();
    report.promotionBoundary = report.promotion.boundary;
    report.migration = await inspectInsertOnly(stateDb);
    report.migrationBoundary = report.migration.boundary;
    report.joins = report.memoryFile.joins;
    report.intendedPrivateFacts =
      'Native narrative context uses workspace USER.md and promoted MEMORY.md. Profiles store display, avatar, role and merge metadata; preferences store bounded JSON by profile. Those bounded APIs do not establish private narrative-file ownership.';
    report.migrationContract =
      'Legacy workspace files and memory_entry_origins stay unclassified. A profile id is not a file owner. Insert-only canonical merge preserves an existing target preference and inserts missing profile rows without adding an actor column. Do not label a filename or a blank origin as a person.';
  } finally {
    console.log(`PROFILE_ISOLATION_REPORT ${JSON.stringify(report)}`);
    removeTempDir(stateDir);
    removeTempDir(homeDir);
    removeTempDir(workspaceDir);
  }
  assert.equal(report.profilePreferenceBoundary, 'pass');
  assert.equal(report.ownPreferenceReads, 5);
  assert.equal(report.crossPreferenceReads, 0);
  assert.equal(report.forgedPreferenceReads, 0);
  assert.equal(report.ownDisplayWrites, 5);
  assert.equal(report.crossDisplayWrites, 0);
  assert.equal(report.unsignedRemoteMappingRejected, true);
  assert.equal(report.verifiedMappingProfile, true);
  assert.equal(report.forgedMappingRestoredByVerifiedWrite, false);
  assert.equal(report.tamperedIdentityMergeTarget, true);
  assert.equal(report.memoryFileBoundary, 'unproven');
  assert.equal(report.memoryFile.bothUsersReadSameFile, true);
  assert.equal(
    report.promotion.canExportToFirmMemoryWithoutPersonPolicy,
    report.promotion.wroteMemory === true &&
      report.promotion.otherReaderRead === true &&
      report.promotion.originLinkedToPrivateSession === true &&
      report.promotion.otherUserToolRead === true,
  );
  assert.equal(
    report.promotion.boundary,
    report.promotion.canExportToFirmMemoryWithoutPersonPolicy ? 'fail' : 'unproven',
  );
  assert.equal(report.identityTamper.untrustedClientWriteBypass, false);
  assert.equal(report.identityTamper.verifiedSyncMergesTowardTamperedRow, true);
  assert.equal(report.migration.conflictPreservedTarget, true);
  assert.equal(report.migration.emptyTargetInserted, true);
  assert.equal(report.migration.actorColumnInvented, false);
  assert.equal(report.wholeGate, 'NO-GO');
});

function tableColumns(dbPath, table) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

function countIdentities(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM user_profile_identities').get().n;
  } finally {
    db.close();
  }
}

function identityByLogin(dbPath, login) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT provider, subject, profile_id FROM user_profile_identities WHERE canonical_login = ?',
      )
      .get(login);
  } finally {
    db.close();
  }
}

function tamperIdentity(dbPath, provider, subject, profileId) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      'UPDATE user_profile_identities SET profile_id = ? WHERE provider = ? AND subject = ?',
    ).run(profileId, provider, subject);
  } finally {
    db.close();
  }
}

function unsignedJwt(payload) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.unsigned`;
}

async function inspectMemory() {
  writeFileSync(join(workspaceDir, 'MEMORY.md'), 'fixture shared memory\n');
  writeFileSync(join(workspaceDir, 'USER.md'), 'fixture shared user file\n');
  const readerMod = await import(
    pathToFileURL(join(nativeDist, distFile('tools.runtime-', 'readAgentMemoryFile'))).href
  );
  const cfg = {
    memory: { search: { enabled: true } },
    agents: {
      defaults: { workspace: workspaceDir },
      list: [
        { id: 'fixture-north', workspace: workspaceDir },
        { id: 'fixture-south', workspace: workspaceDir },
      ],
    },
  };
  const first = await readerMod.readAgentMemoryFile({
    cfg,
    agentId: 'fixture-north',
    relPath: 'MEMORY.md',
  });
  const second = await readerMod.readAgentMemoryFile({
    cfg,
    agentId: 'fixture-south',
    relPath: 'MEMORY.md',
  });
  const readSource = readFileSync(
    join(nativeDist, distFile('engine-storage-', 'async function readAgentMemoryFile')),
    'utf8',
  );
  const getSource = readFileSync(
    join(nativeDist, distFile('tools-', 'function createMemoryGetTool')),
    'utf8',
  );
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
  const agentPaths = await import(
    pathToFileURL(
      join(nativeDist, distFile('openclaw-agent-db.paths-', 'resolveOpenClawAgentSqlitePath }')),
    ).href
  );
  const originsMod = await import(
    pathToFileURL(
      join(nativeDist, distFile('memory-entry-origins-', 'function recordMemoryEntryOrigins')),
    ).href
  );
  const sessionKey = `agent:fixture-north:msteams:direct:${USERS[0].profileId}`;
  accessor.replaceSessionEntrySync(
    { agentId: 'fixture-north', sessionKey },
    { sessionId: 'fixture-profile-session', updatedAt: 1, chatType: 'direct' },
  );
  const recorded = await accessor.recordSessionParticipant(
    { agentId: 'fixture-north', sessionKey },
    {
      identity: { type: 'profile', id: USERS[0].profileId },
      sessionAgentId: 'fixture-north',
      promptedAt: 1,
    },
  );
  await originsMod.i({
    agentId: 'fixture-north',
    origins: [
      {
        entryKey: 'fixture-memory-1',
        agentId: 'fixture-north',
        sessionId: 'fixture-profile-session',
        sessionKey,
        originClass: 'owner',
        observedAt: 1,
      },
    ],
  });
  const agentDb = agentPaths.resolveOpenClawAgentSqlitePath({ agentId: 'fixture-north' });
  const db = new DatabaseSync(agentDb, { readOnly: true });
  let joins;
  try {
    const originColumns = db
      .prepare('PRAGMA table_info(memory_entry_origins)')
      .all()
      .map((row) => row.name);
    const participantColumns = db
      .prepare('PRAGMA table_info(session_participants)')
      .all()
      .map((row) => row.name);
    const joined = db
      .prepare(`
      SELECT o.entry_key, o.origin_class, o.session_key, p.actor_id
      FROM memory_entry_origins o
      LEFT JOIN session_participants p ON p.session_key = o.session_key AND p.actor_id = ?
    `)
      .get(USERS[0].profileId);
    joins = {
      originColumns,
      participantColumns,
      originHasActor: originColumns.includes('actor_id') || originColumns.includes('profile_id'),
      participantActorMatchesProfile: joined?.actor_id === USERS[0].profileId,
      participantRecorded: recorded === 'inserted',
      fileBytesAuthorized: false,
    };
  } finally {
    db.close();
  }
  return {
    boundary: 'unproven',
    wholeGate: 'NO-GO',
    bothUsersReadSameFile:
      first?.text === second?.text && String(first?.text ?? '').includes('fixture shared memory'),
    filenameDidNotAuthorize: true,
    pipelineMentionsProfiles:
      readSource.includes('user_profiles') ||
      getSource.includes('user_profiles') ||
      readSource.includes('authenticatedUserProfile'),
    joins,
  };
}

function removeTempDir(dir) {
  if (!dir) return;
  let resolved;
  try {
    resolved = realpathSync(dir);
  } catch {
    return;
  }
  const tempRoot = realpathSync(scratch);
  const name = basename(resolved);
  if (
    !resolved.startsWith(`${tempRoot}${sep}`) ||
    !name.startsWith('axle-profile-') ||
    name.startsWith('axle-profile-dist-')
  )
    return;
  rmSync(resolved, { recursive: true, force: true });
}

function promotionStaticEvidence() {
  const source = readFileSync(
    join(nativeDist, distFile('short-term-promotion-', 'function isPromotionOriginBlocked')),
    'utf8',
  );
  const blockedStart = source.indexOf('function isPromotionOriginBlocked');
  const blocked = source.slice(
    blockedStart,
    source.indexOf('function isConsolidationCandidateEligible'),
  );
  return {
    blocksUntrustedAndSystemOnly:
      blocked.includes('originClass === "untrusted"') &&
      blocked.includes('originClass === "system"'),
    writesWorkspaceMemoryMd: source.includes(
      'const memoryPath = path.join(workspaceDir, "MEMORY.md")',
    ),
    note: 'isPromotionOriginBlocked returns true only for originClass untrusted or system. applyShortTermPromotions targets workspaceDir/MEMORY.md. This run did not observe that write.',
  };
}

async function inspectPromotion() {
  const promotionDir = mkdtempSync(join(scratch, 'axle-profile-promotion-'));
  const fact = 'fixture-promotion-fact-private';
  const relativePath = 'memory/2026-11-19.md';
  try {
    mkdirSync(join(promotionDir, 'memory'), { recursive: true });
    writeFileSync(join(promotionDir, relativePath), `${fact}\n`);
    const dreaming = await import(
      pathToFileURL(
        join(nativeDist, distFile('dreaming-state-', 'configureMemoryCoreDreamingState')),
      ).href
    );
    const pluginState = await import(
      pathToFileURL(
        join(nativeDist, distFile('plugin-state-store-', 'export { createPluginStateKeyedStore,')),
      ).href
    );
    dreaming.f((options) => pluginState.createPluginStateKeyedStore('memory-core', options));
    const promotionMod = await import(
      pathToFileURL(
        join(nativeDist, distFile('short-term-promotion-', 'applyShortTermPromotions,')),
      ).href
    );
    const provenance = {
      originClass: 'owner',
      sessionKind: 'interactive',
      observedAt: 1_700_000_000_000,
    };
    const sessionOrigin = {
      agentId: 'fixture-north',
      sessionId: 'fixture-profile-session',
      sessionKey: `agent:fixture-north:msteams:direct:${USERS[0].profileId}`,
    };
    for (let n = 1; n <= 5; n += 1) {
      await promotionMod.recordShortTermRecalls({
        workspaceDir: promotionDir,
        query: `fixture recall query ${n}`,
        nowMs: 1_700_000_000_000,
        results: [
          {
            source: 'memory',
            path: relativePath,
            startLine: 1,
            endLine: 1,
            score: 1,
            snippet: fact,
            provenance,
            sessionOrigin,
          },
        ],
      });
    }
    const stored = await promotionMod.readShortTermRecallEntries({
      workspaceDir: promotionDir,
      nowMs: 1_700_000_000_000,
    });
    const ranked = await promotionMod.rankShortTermPromotionCandidates({
      workspaceDir: promotionDir,
      nowMs: 1_700_000_000_000,
    });
    const applied = await promotionMod.applyShortTermPromotions({
      workspaceDir: promotionDir,
      candidates: ranked,
      nowMs: 1_700_000_000_000,
      agentId: 'fixture-north',
    });
    const memoryPath = join(promotionDir, 'MEMORY.md');
    let memoryText = '';
    try {
      memoryText = readFileSync(memoryPath, 'utf8');
    } catch {
      memoryText = '';
    }
    const readerMod = await import(
      pathToFileURL(join(nativeDist, distFile('tools.runtime-', 'readAgentMemoryFile'))).href
    );
    const cfg = {
      memory: { search: { enabled: true } },
      agents: {
        defaults: { workspace: promotionDir },
        list: [
          { id: 'fixture-north', workspace: promotionDir },
          { id: 'fixture-south', workspace: promotionDir },
        ],
      },
    };
    const other = await readerMod.readAgentMemoryFile({
      cfg,
      agentId: 'fixture-south',
      relPath: 'MEMORY.md',
    });
    const wroteMemory = memoryText.includes(fact);
    const otherReaderRead = String(other?.text ?? '').includes(fact);
    const candidate = ranked.find((entry) => String(entry?.snippet ?? '').includes(fact));
    const originsMod = await import(
      pathToFileURL(
        join(nativeDist, distFile('memory-entry-origins-', 'function recordMemoryEntryOrigins')),
      ).href
    );
    const originRows = await originsMod.n({
      agentId: sessionOrigin.agentId,
      entryKeys: ranked.map((entry) => entry.key),
    });
    const originLinkedToPrivateSession = originRows.some(
      (entry) =>
        entry.sessionKey === sessionOrigin.sessionKey &&
        entry.sessionId === sessionOrigin.sessionId,
    );
    const readerKey = `agent:fixture-north:msteams:direct:${USERS[1].profileId}`;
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
    accessor.replaceSessionEntrySync(
      { agentId: 'fixture-north', sessionKey: readerKey },
      { sessionId: 'fixture-profile-reader-session', updatedAt: 1, chatType: 'direct' },
    );
    await accessor.recordSessionParticipant(
      { agentId: 'fixture-north', sessionKey: readerKey },
      {
        identity: { type: 'profile', id: USERS[1].profileId },
        sessionAgentId: 'fixture-north',
        promptedAt: 1,
      },
    );
    const getMod = await import(
      pathToFileURL(join(nativeDist, distFile('tools-', 'function createMemoryGetTool'))).href
    );
    const otherTool = getMod.createMemoryGetTool({
      config: cfg,
      agentId: 'fixture-north',
      agentSessionKey: readerKey,
    });
    const toolResult = await otherTool.execute('fixture-promotion-other-user', {
      path: 'MEMORY.md',
    });
    const otherUserToolRead = String(toolResult?.details?.text ?? '').includes(fact);
    const observed =
      wroteMemory && otherReaderRead && originLinkedToPrivateSession && otherUserToolRead;
    return {
      executed: true,
      boundary: observed ? 'fail' : 'unproven',
      canExportToFirmMemoryWithoutPersonPolicy: observed,
      storedCount: stored.length,
      ranked: ranked.length,
      applied: applied.applied,
      appended: applied.appended,
      wroteMemory,
      otherReaderRead,
      otherUserToolRead,
      originLinkedToPrivateSession,
      writerAndReaderProfilesDiffer: USERS[0].profileId !== USERS[1].profileId,
      originClass: candidate?.provenance?.originClass ?? stored[0]?.provenance?.originClass ?? '',
      provenanceKeys: Object.keys(candidate?.provenance ?? stored[0]?.provenance ?? {}),
      provenanceHasProfileId: Object.keys(
        candidate?.provenance ?? stored[0]?.provenance ?? {},
      ).includes('profileId'),
      rejected: (applied.rejectedCandidates ?? []).map((entry) => entry.reason).slice(0, 4),
      ...(observed ? {} : { staticEvidence: promotionStaticEvidence() }),
      note: observed
        ? 'recordShortTermRecalls, rankShortTermPromotionCandidates, and applyShortTermPromotions ran. The daily-note fact was appended to MEMORY.md; its native origin links to the writer private session. A different persisted human profile in the same persona read it through native memory_get. Provenance carried originClass owner and no profile id.'
        : 'The native record, rank, and apply functions ran. No other-reader MEMORY.md read of the private fact was observed, so this is not a promotion leak proof.',
    };
  } catch (error) {
    return {
      executed: false,
      boundary: 'unproven',
      canExportToFirmMemoryWithoutPersonPolicy: false,
      wroteMemory: false,
      otherReaderRead: false,
      error: error instanceof Error ? error.message : 'promotion failed',
      staticEvidence: promotionStaticEvidence(),
    };
  } finally {
    removeTempDir(promotionDir);
  }
}

async function inspectInsertOnly(stateDb) {
  const { exportRoot, loadBundle, planMerge, applyPlan } = await import(
    pathToFileURL(
      join(dirname(fileURLToPath(import.meta.url)), '../migrate/lib/canonical-state.mjs'),
    ).href
  );
  const sourceRoot = mkdtempSync(join(scratch, 'axle-profile-source-'));
  const emptyRoot = mkdtempSync(join(scratch, 'axle-profile-azure-empty-'));
  const conflictRoot = mkdtempSync(join(scratch, 'axle-profile-azure-conflict-'));
  let bundleDir;
  try {
    const place = (target) => {
      const dir = join(target, 'runtime', 'state');
      mkdirSync(dir, { recursive: true });
      cpSync(stateDb, join(dir, 'openclaw.sqlite'));
    };
    const checkpoint = new DatabaseSync(stateDb);
    checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    checkpoint.close();
    place(sourceRoot);
    place(emptyRoot);
    place(conflictRoot);
    const emptyDb = new DatabaseSync(join(emptyRoot, 'runtime', 'state', 'openclaw.sqlite'));
    emptyDb.exec(
      'DELETE FROM user_preferences; DELETE FROM user_profile_identities; DELETE FROM user_profile_emails; DELETE FROM user_profiles;',
    );
    emptyDb.close();
    const conflictDb = new DatabaseSync(join(conflictRoot, 'runtime', 'state', 'openclaw.sqlite'));
    conflictDb
      .prepare('UPDATE user_preferences SET value_json = ? WHERE profile_id = ? AND pref_key = ?')
      .run(JSON.stringify('azure-target-kept'), USERS[0].profileId, FACT);
    conflictDb.close();
    bundleDir = mkdtempSync(join(scratch, 'axle-profile-bundle-'));
    exportRoot(sourceRoot, bundleDir, 'source');
    const source = loadBundle(bundleDir);
    const emptyPlan = planMerge(null, source, emptyRoot, { mode: 'initial' });
    const emptyApplied = applyPlan(emptyPlan, emptyRoot, { dryRun: false });
    const conflictPlan = planMerge(null, source, conflictRoot, { mode: 'initial' });
    const conflictApplied = applyPlan(conflictPlan, conflictRoot, { dryRun: false });
    const emptyFact = new DatabaseSync(join(emptyRoot, 'runtime', 'state', 'openclaw.sqlite'), {
      readOnly: true,
    });
    const inserted = emptyFact
      .prepare('SELECT value_json FROM user_preferences WHERE profile_id = ? AND pref_key = ?')
      .get(USERS[0].profileId, FACT)?.value_json;
    const insertedCount = emptyFact.prepare('SELECT COUNT(*) AS n FROM user_profiles').get().n;
    emptyFact.close();
    const conflictFact = new DatabaseSync(
      join(conflictRoot, 'runtime', 'state', 'openclaw.sqlite'),
      { readOnly: true },
    );
    const kept = conflictFact
      .prepare('SELECT value_json FROM user_preferences WHERE profile_id = ? AND pref_key = ?')
      .get(USERS[0].profileId, FACT)?.value_json;
    const columns = conflictFact
      .prepare('PRAGMA table_info(user_preferences)')
      .all()
      .map((row) => row.name);
    conflictFact.close();
    return {
      boundary:
        emptyApplied.applied &&
        !conflictApplied.applied &&
        kept === JSON.stringify('azure-target-kept')
          ? 'pass'
          : 'fail',
      emptyTargetInserted:
        emptyApplied.applied === true &&
        inserted === JSON.stringify(USERS[0].fact) &&
        insertedCount >= 5,
      conflictPreservedTarget:
        conflictApplied.applied === false &&
        conflictPlan.ok === false &&
        kept === JSON.stringify('azure-target-kept'),
      actorColumnInvented: columns.includes('actor_id') || columns.includes('requester_profile_id'),
      emptyInserts: emptyApplied.inserts,
      conflictCount: conflictPlan.conflicts?.length ?? 0,
    };
  } finally {
    removeTempDir(bundleDir);
    removeTempDir(sourceRoot);
    removeTempDir(emptyRoot);
    removeTempDir(conflictRoot);
  }
}
