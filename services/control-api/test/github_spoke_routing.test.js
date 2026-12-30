import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ConfigError, loadConfig } from '../src/config.js';
import {
  GITHUB_EVENT_RUN_TURN_RULE,
  runTurnLimits,
  validateRunTurnParams,
} from '../src/directives.js';
import { addGithubHookRoutes } from '../src/github-hook.js';
import {
  addGithubSpokeRoutingRoutes,
  buildSpokeRoutingDirective,
  evaluateTurnProof,
  GithubSpokeRouter,
  MemoryGithubSpokeRoutingStore,
  PgGithubSpokeRoutingStore,
  PgLinkedWorkOwnershipLookup,
  parseGithubSpokeRoutingConfig,
  resolveGithubEventDispatchPolicy,
  SPOKE_PERSONA_READ_ONLY_TOOLS,
} from '../src/github-spoke-routing.js';
import { buildGithubHooks, createGithubHook } from '../src/hooks/github.js';
import { HttpError, Router } from '../src/http.js';
import { FakeAudit } from './fakes.js';

const SECRET = 'whsec_test_spoke_routing_secret_0123456789abcdef';
const INSTALL_ID = 770011;
const REPO_ID = 99004422;
const REPO = 'example-org/example-platform';
const TENANT_SLUG = 'maint-spoke';
const HEAD_SHA_1 = '1111111111111111111111111111111111111111';
const HEAD_SHA_2 = '2222222222222222222222222222222222222222';

function sign(raw, secret = SECRET) {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

function baseBinding(overrides = {}) {
  return {
    id: 'binding-platform',
    installationId: INSTALL_ID,
    repositoryId: REPO_ID,
    repository: REPO,
    tenantSlug: TENANT_SLUG,
    enabled: true,
    revoked: false,
    reviewerIdentities: ['axle-reviewer[bot]'],
    engineeringLogins: ['axle-engineering[bot]'],
    selfActors: ['axle-spoke[bot]'],
    ...overrides,
  };
}

function makeFakeGithub(overrides = {}) {
  const writes = [];
  const reads = [];
  return {
    writes,
    reads,
    async botLogin() {
      return 'axle-hub[bot]';
    },
    async getIssue(repo, number) {
      reads.push({ op: 'getIssue', repo, number });
      return {
        number,
        state: 'open',
        pullRequest: false,
        author: 'human-reporter',
        labels: ['bug'],
        assignees: [],
        title: 'RAW_ISSUE_TITLE_SECRET_SENTINEL',
        body: 'RAW_ISSUE_BODY_SECRET_SENTINEL',
        updatedAt: '2026-12-20T12:00:00Z',
      };
    },
    async listIssueComments(repo, number) {
      reads.push({ op: 'listIssueComments', repo, number });
      return [
        {
          id: 501,
          author: 'human-commenter',
          body: 'RAW_COMMENT_BODY_SECRET_SENTINEL',
          createdAt: '2026-12-20T12:05:00Z',
        },
      ];
    },
    async getIssueComment(repo, id) {
      reads.push({ op: 'getIssueComment', repo, id });
      return {
        id,
        author: 'human-commenter',
        body: 'RAW_COMMENT_BODY_SECRET_SENTINEL',
        createdAt: '2026-12-20T12:05:00Z',
      };
    },
    async pullRequest(repo, number) {
      reads.push({ op: 'pullRequest', repo, number });
      return {
        number,
        state: 'open',
        draft: false,
        draftKnown: true,
        merged: false,
        author: 'contributor-human',
        headSha: HEAD_SHA_1,
        headRef: 'feat/example',
        baseRef: 'main',
        labels: [],
        labelsKnown: true,
        title: 'RAW_PR_TITLE_SECRET_SENTINEL',
        body: 'RAW_PR_BODY_SECRET_SENTINEL',
        updatedAt: '2026-12-20T12:10:00Z',
      };
    },
    async listPullRequests(repo, opts) {
      reads.push({ op: 'listPullRequests', repo, opts });
      return [];
    },
    async listPullRequestReviews(repo, number) {
      reads.push({ op: 'listPullRequestReviews', repo, number });
      return [];
    },
    async commitChecks(repo, sha) {
      reads.push({ op: 'commitChecks', repo, sha });
      return {
        pending: 0,
        failed: 1,
        total: 2,
        superseded: 0,
        names: ['lint', 'unit'],
        outcomes: [
          { name: 'lint', kind: 'check', state: 'success' },
          {
            name: 'unit',
            kind: 'check',
            state: 'failure',
            summary: 'RAW_CHECK_OUTPUT_SECRET_SENTINEL',
          },
        ],
      };
    },
    async createIssueComment(...args) {
      writes.push({ op: 'createIssueComment', args });
      throw new Error('GitHub writes must never be called by spoke routing');
    },
    async updatePullRequest(...args) {
      writes.push({ op: 'updatePullRequest', args });
      throw new Error('GitHub writes must never be called by spoke routing');
    },
    ...overrides,
  };
}

function makeFakeDirectives() {
  const created = [];
  return {
    created,
    async listByTicket() {
      return [];
    },
    async create(slug, spec, principal) {
      const row = {
        id: `dir-${created.length + 1}`,
        slug,
        status: 'queued',
        requester: principal?.requester || 'control-api',
        ...spec,
      };
      created.push(row);
      return row;
    },
  };
}

/**
 * Stateful fake PostgreSQL pool enforcing schema.sql tables for github_spoke_routing_*
 * so we verify durable dedupe, semantic dedupe, watermarks, revocations, and ack/turn-proof
 * across simulated Control API restarts (new PgGithubSpokeRoutingStore + GithubSpokeRouter).
 */
function makeStatefulPgPool() {
  const deliveries = new Map(); // delivery_id -> row
  const watermarks = new Map(); // `${repoId}:${entityKind}:${entityNumber}` -> row
  const revocations = new Map(); // binding_id -> row
  const queries = [];

  return {
    deliveries,
    watermarks,
    revocations,
    queries,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, params });

      if (
        normalized.startsWith(
          'SELECT * FROM github_spoke_routing_deliveries WHERE delivery_id = $1',
        )
      ) {
        const row = deliveries.get(String(params[0]));
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      if (
        normalized.startsWith(
          'SELECT * FROM github_spoke_routing_deliveries WHERE directive_id = $1',
        )
      ) {
        const match = [...deliveries.values()].find((r) => r.directive_id === String(params[0]));
        return { rows: match ? [{ ...match }] : [], rowCount: match ? 1 : 0 };
      }

      if (
        normalized.startsWith(
          'SELECT * FROM github_spoke_routing_deliveries WHERE binding_id = $1 AND semantic_key = $2',
        )
      ) {
        const allowDryRun = normalized.includes("'dry_run'");
        const match = [...deliveries.values()].find(
          (r) =>
            r.binding_id === String(params[0]) &&
            r.semantic_key === String(params[1]) &&
            (r.decision === 'routed' || (allowDryRun && r.decision === 'dry_run')),
        );
        return { rows: match ? [{ ...match }] : [], rowCount: match ? 1 : 0 };
      }

      if (normalized.startsWith('SELECT * FROM github_spoke_routing_deliveries')) {
        const rows = [...deliveries.values()].sort(
          (a, b) => Date.parse(b.received_at) - Date.parse(a.received_at),
        );
        return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
      }

      if (normalized.startsWith('INSERT INTO github_spoke_routing_deliveries')) {
        const deliveryId = String(params[0]);
        if (deliveries.has(deliveryId)) {
          return { rows: [], rowCount: 0 };
        }
        const bindingId = String(params[1] || '');
        const semanticKey = String(params[11] || '');
        const decision = String(params[13] || '');
        if (semanticKey && decision === 'routed') {
          const dupSem = [...deliveries.values()].find(
            (r) =>
              r.binding_id === bindingId &&
              r.semantic_key === semanticKey &&
              r.decision === 'routed',
          );
          if (dupSem) {
            throw Object.assign(
              new Error(
                'duplicate key value violates unique constraint "github_spoke_routing_deliveries_semantic_active_idx"',
              ),
              { code: '23505' },
            );
          }
        }
        const row = {
          delivery_id: deliveryId,
          binding_id: params[1],
          tenant_slug: params[2],
          installation_id: params[3],
          repository_id: params[4],
          repo: params[5],
          event: params[6],
          action: params[7],
          entity_kind: params[8],
          entity_number: params[9],
          head_sha: params[10],
          semantic_key: params[11],
          event_timestamp: params[12],
          decision: params[13],
          suppression_reason: params[14],
          target_persona: params[15],
          coverage_status: params[16],
          dry_run: params[17],
          enforced_tools: typeof params[18] === 'string' ? JSON.parse(params[18]) : params[18],
          dispatch_id: params[19],
          directive_id: params[20],
          inbox_ack_status: params[21],
          inbox_acked_at: params[22],
          turn_proof_status: params[23],
          turn_proof_tool_count: params[24],
          turn_proof_tools: typeof params[25] === 'string' ? JSON.parse(params[25]) : params[25],
          turn_proof_at: params[26],
          received_at: params[27],
          updated_at: params[27],
        };
        deliveries.set(deliveryId, row);
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (
        normalized.startsWith('DELETE FROM github_spoke_routing_deliveries WHERE delivery_id = $1')
      ) {
        const existed = deliveries.delete(String(params[0]));
        return { rows: [], rowCount: existed ? 1 : 0 };
      }

      if (normalized.startsWith('UPDATE github_spoke_routing_deliveries SET dispatch_id = $2')) {
        const row = deliveries.get(String(params[0]));
        if (!row) return { rows: [], rowCount: 0 };
        row.dispatch_id = params[1];
        row.directive_id = params[2];
        row.inbox_ack_status = params[3];
        row.turn_proof_status = params[4];
        row.updated_at = params[5];
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE github_spoke_routing_deliveries SET decision = 'failed'")) {
        const row = deliveries.get(String(params[0]));
        if (!row) return { rows: [], rowCount: 0 };
        row.decision = 'failed';
        row.suppression_reason = params[1];
        row.inbox_ack_status = 'failed';
        row.turn_proof_status = 'failed';
        row.updated_at = params[2];
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (
        normalized.startsWith('UPDATE github_spoke_routing_deliveries SET inbox_ack_status = $2')
      ) {
        const row = deliveries.get(String(params[0]));
        if (!row) return { rows: [], rowCount: 0 };
        row.inbox_ack_status = params[1];
        row.inbox_acked_at = params[2];
        row.updated_at = params[3];
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (
        normalized.startsWith('UPDATE github_spoke_routing_deliveries SET turn_proof_status = $2')
      ) {
        const row = deliveries.get(String(params[0]));
        if (!row) return { rows: [], rowCount: 0 };
        row.turn_proof_status = params[1];
        row.turn_proof_tool_count = params[2];
        row.turn_proof_tools = typeof params[3] === 'string' ? JSON.parse(params[3]) : params[3];
        row.turn_proof_at = params[4];
        row.updated_at = params[5];
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (normalized.startsWith('SELECT * FROM github_spoke_routing_watermarks')) {
        const key = `${params[0]}:${params[1]}:${params[2]}`;
        const row = watermarks.get(key);
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      if (normalized.startsWith('INSERT INTO github_spoke_routing_watermarks')) {
        const key = `${params[0]}:${params[1]}:${params[2]}`;
        const existing = watermarks.get(key);
        const row = {
          repository_id: params[0],
          entity_kind: params[1],
          entity_number: params[2],
          last_head_sha: params[3] || existing?.last_head_sha || '',
          last_comment_id: Math.max(Number(existing?.last_comment_id) || 0, Number(params[4]) || 0),
          last_event_at: params[5] || existing?.last_event_at || null,
          last_state: params[6] || existing?.last_state || '',
          updated_at: params[7],
        };
        watermarks.set(key, row);
        return { rows: [{ ...row }], rowCount: 1 };
      }

      if (
        normalized.startsWith(
          'SELECT * FROM github_spoke_routing_revocations WHERE binding_id = $1',
        )
      ) {
        const row = revocations.get(String(params[0]));
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      if (normalized.startsWith('SELECT * FROM github_spoke_routing_revocations')) {
        const rows = [...revocations.values()];
        return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
      }

      if (normalized.startsWith('INSERT INTO github_spoke_routing_revocations')) {
        const row = {
          binding_id: String(params[0]),
          revoked_by: params[1],
          reason: params[2],
          revoked_at: params[3],
        };
        revocations.set(row.binding_id, row);
        return { rows: [{ ...row }], rowCount: 1 };
      }

      throw new Error(`Unhandled fake PG query: ${normalized}`);
    },
  };
}

async function startServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('config: spoke routing defaults disabled and dryRun true; rejects malformed or colliding bindings', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db.example.test', DB_PASSWORD: 'pw' };
  const def = loadConfig(base);
  assert.equal(def.githubSpokeRouting.enabled, false);
  assert.equal(def.githubSpokeRouting.dryRun, true);
  assert.deepEqual(def.githubSpokeRouting.bindings, []);

  // Opt-in enabled still defaults dryRun: true unless explicitly set 'false'.
  const dry = loadConfig({
    ...base,
    GITHUB_SPOKE_ROUTING_ENABLED: 'true',
    GITHUB_SPOKE_ROUTING_BINDINGS: JSON.stringify([baseBinding()]),
  });
  assert.equal(dry.githubSpokeRouting.enabled, true);
  assert.equal(dry.githubSpokeRouting.dryRun, true);
  assert.equal(dry.githubSpokeRouting.bindings.length, 1);
  assert.equal(dry.githubSpokeRouting.bindings[0].dependencySignals.enabled, false);
  assert.equal(dry.githubSpokeRouting.bindings[0].dependencySignals.access, 'unknown');

  const live = loadConfig({
    ...base,
    GITHUB_SPOKE_ROUTING_ENABLED: 'true',
    GITHUB_SPOKE_ROUTING_DRY_RUN: 'false',
    GITHUB_SPOKE_ROUTING_BINDINGS: JSON.stringify([baseBinding()]),
  });
  assert.equal(live.githubSpokeRouting.dryRun, false);

  // Rejects missing immutable repositoryId or installationId or colliding bindings.
  assert.throws(
    () =>
      parseGithubSpokeRoutingConfig({
        GITHUB_SPOKE_ROUTING_BINDINGS: JSON.stringify([
          { installationId: INSTALL_ID, repository: REPO, tenantSlug: TENANT_SLUG },
        ]),
      }),
    /repositoryId/,
  );
  assert.throws(
    () =>
      parseGithubSpokeRoutingConfig({
        GITHUB_SPOKE_ROUTING_BINDINGS: JSON.stringify([
          baseBinding({ id: 'b1' }),
          baseBinding({ id: 'b2', tenantSlug: 'other-spoke' }),
        ]),
      }),
    /duplicate/i,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        GITHUB_SPOKE_ROUTING_BINDINGS: '{not-json',
      }),
    ConfigError,
  );
});

test('default-off & dry-run-first: zero dispatches, zero runner/scheduler/GitHub writes, minimal decision recorded', async () => {
  const github = makeFakeGithub();
  const directives = makeFakeDirectives();
  const audit = new FakeAudit();

  // 1. Disabled by default: returns disabled with zero GitHub reads or dispatches.
  const disabledRouter = new GithubSpokeRouter({
    config: { enabled: false, dryRun: true, bindings: [baseBinding()] },
    github,
    directives,
    audit,
  });
  const offRes = await disabledRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'deliv-off-1',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: {
        number: 101,
        title: 'RAW_ISSUE_TITLE_SECRET_SENTINEL',
        body: 'RAW_ISSUE_BODY_SECRET_SENTINEL',
      },
    },
  });
  assert.equal(offRes.handled, false);
  assert.equal(offRes.reason, 'disabled');
  assert.equal(github.reads.length, 0);
  assert.equal(directives.created.length, 0);

  // 2. Enabled + dryRun true (default): re-reads state, selects main, records dry_run, zero dispatches or writes.
  const store = new MemoryGithubSpokeRoutingStore();
  const dryRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: true, bindings: [baseBinding()] },
    store,
    github,
    directives,
    audit,
  });
  const dryRes = await dryRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'deliv-dry-1',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: {
        number: 101,
        title: 'RAW_ISSUE_TITLE_SECRET_SENTINEL',
        body: 'RAW_ISSUE_BODY_SECRET_SENTINEL',
      },
    },
  });
  assert.equal(dryRes.decision, 'dry_run');
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.targetPersona, 'main');
  assert.equal(dryRes.inboxAckStatus, 'dry_run');
  assert.equal(dryRes.turnProofStatus, 'unverified');
  assert.deepEqual(dryRes.enforcedTools, [...SPOKE_PERSONA_READ_ONLY_TOOLS.main]);
  assert.equal(directives.created.length, 0);
  assert.equal(github.writes.length, 0);
  assert.doesNotMatch(JSON.stringify(dryRes), /RAW_ISSUE_/);
  assert.doesNotMatch(JSON.stringify(audit.events), /RAW_ISSUE_/);
  assert.doesNotMatch(JSON.stringify(await store.listDeliveries()), /RAW_ISSUE_/);
});

test('fail-closed ingress: invalid signature (401), wrong installation, wrong repo ID, renamed repo, and revoked binding (403)', async () => {
  const github = makeFakeGithub();
  const directives = makeFakeDirectives();
  const audit = new FakeAudit();
  const store = new MemoryGithubSpokeRoutingStore();
  const spokeRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store,
    github,
    directives,
    audit,
  });
  const hooks = buildGithubHooks({
    secret: SECRET,
    spokeRouter,
    audit,
    hubSlug: 'hub',
  });
  const handler = createHandler({
    router: buildRouter({ audit, hubSlug: 'hub' }),
    authenticator: { authenticate: async () => null },
    readiness: async () => true,
    hooks,
  });
  const srv = await startServer(handler);
  try {
    const post = (bodyObj, { deliveryId, event = 'issues', sig } = {}) => {
      const raw = JSON.stringify(bodyObj);
      return fetch(`${srv.url}/api/github/webhooks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': deliveryId,
          ...(sig !== null ? { 'x-hub-signature-256': sig ?? sign(raw) } : {}),
        },
        body: raw,
      });
    };

    // 1. Missing & invalid signatures -> 401.
    const missingSig = await post({ action: 'opened' }, { deliveryId: 'd-nosig', sig: null });
    assert.equal(missingSig.status, 401);
    const badSig = await post(
      { action: 'opened' },
      { deliveryId: 'd-badsig', sig: `sha256=${'0'.repeat(64)}` },
    );
    assert.equal(badSig.status, 401);

    // 2. Wrong installation ID -> 403 fail closed, zero GitHub reads or dispatches.
    const wrongInstall = await post(
      {
        action: 'opened',
        installation: { id: 123456 },
        repository: { id: REPO_ID, full_name: REPO },
        sender: { login: 'human-reporter', type: 'User' },
        issue: { number: 10 },
      },
      { deliveryId: 'd-wrong-install' },
    );
    assert.equal(wrongInstall.status, 403);
    assert.equal((await wrongInstall.json()).reason, 'installation_mismatch');

    // 3. Wrong immutable repository ID -> 403 fail closed.
    const wrongRepoId = await post(
      {
        action: 'opened',
        installation: { id: INSTALL_ID },
        repository: { id: 88888888, full_name: REPO },
        sender: { login: 'human-reporter', type: 'User' },
        issue: { number: 10 },
      },
      { deliveryId: 'd-wrong-repoid' },
    );
    assert.equal(wrongRepoId.status, 403);
    assert.equal((await wrongRepoId.json()).reason, 'repository_id_mismatch');

    // 4. Renamed / mismatched repository full_name -> 403 fail closed.
    const wrongName = await post(
      {
        action: 'opened',
        installation: { id: INSTALL_ID },
        repository: { id: REPO_ID, full_name: 'example-org/renamed-repo' },
        sender: { login: 'human-reporter', type: 'User' },
        issue: { number: 10 },
      },
      { deliveryId: 'd-wrong-name' },
    );
    assert.equal(wrongName.status, 403);
    assert.equal((await wrongName.json()).reason, 'repository_name_mismatch');

    // 5. Runtime revocation -> immediate 403 binding_revoked.
    await spokeRouter.revokeBinding('binding-platform', {
      actor: 'human:admin@example.test',
      reason: 'security drill',
    });
    const revoked = await post(
      {
        action: 'opened',
        installation: { id: INSTALL_ID },
        repository: { id: REPO_ID, full_name: REPO },
        sender: { login: 'human-reporter', type: 'User' },
        issue: { number: 10 },
      },
      { deliveryId: 'd-revoked' },
    );
    assert.equal(revoked.status, 403);
    assert.equal((await revoked.json()).reason, 'binding_revoked');

    assert.equal(github.reads.length, 0);
    assert.equal(directives.created.length, 0);
  } finally {
    await srv.close();
  }
});

test('durable PG deduplication across restart & schema.sql DDL has zero raw text columns', async () => {
  const ddl = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS github_spoke_routing_deliveries\b/);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS github_spoke_routing_watermarks\b/);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS github_spoke_routing_revocations\b/);
  const tableMatch = ddl.match(
    /CREATE TABLE IF NOT EXISTS github_spoke_routing_deliveries\s*\(([\s\S]*?)\);/,
  );
  assert.ok(tableMatch, 'deliveries table DDL must exist');
  assert.doesNotMatch(
    tableMatch[1],
    /\b(title|body|comment_body|raw_payload|advisory|secret|reply)\b/i,
    'deliveries table must persist ONLY minimal identifiers and outcomes',
  );

  const pool = makeStatefulPgPool();
  const github1 = makeFakeGithub();
  const directives1 = makeFakeDirectives();
  const routerBeforeRestart = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new PgGithubSpokeRoutingStore(pool),
    github: github1,
    directives: directives1,
  });

  const payload = {
    action: 'opened',
    installation: { id: INSTALL_ID },
    repository: { id: REPO_ID, full_name: REPO },
    sender: { login: 'human-reporter', type: 'User' },
    issue: { number: 202, title: 'RAW_ISSUE_SECRET', body: 'RAW_BODY_SECRET' },
  };
  const first = await routerBeforeRestart.handleWebhook({
    event: 'issues',
    deliveryId: 'pg-deliv-restart-1',
    payload,
  });
  assert.equal(first.decision, 'routed');
  assert.equal(first.targetPersona, 'main');
  assert.equal(directives1.created.length, 1);

  // Simulated Control API restart: brand-new store & router instances over the same PG pool.
  const github2 = makeFakeGithub();
  const directives2 = makeFakeDirectives();
  const routerAfterRestart = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new PgGithubSpokeRoutingStore(pool),
    github: github2,
    directives: directives2,
  });
  const replay = await routerAfterRestart.handleWebhook({
    event: 'issues',
    deliveryId: 'pg-deliv-restart-1',
    payload,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(github2.reads.length, 0, 'replayed delivery must not even hit GitHub');
  assert.equal(directives2.created.length, 0, 'replayed delivery must not dispatch again');

  // Revocation also survives restart in PG.
  await routerAfterRestart.revokeBinding('binding-platform', {
    actor: 'hub',
    reason: 'post-restart revoke',
  });
  const routerThirdBoot = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new PgGithubSpokeRoutingStore(pool),
    github: github2,
    directives: directives2,
  });
  const afterRevoke = await routerThirdBoot.handleWebhook({
    event: 'issues',
    deliveryId: 'pg-deliv-after-revoke',
    payload,
  });
  assert.equal(afterRevoke.decision, 'rejected');
  assert.equal(afterRevoke.suppressionReason, 'binding_revoked');
  assert.equal(directives2.created.length, 0);
});

test('suppression rules: stale head, reordered events, edited drafts, closed items, actor loops, human holds, conflicting ownership, PR comments separated from plain issues', async () => {
  const directives = makeFakeDirectives();
  const store = new MemoryGithubSpokeRoutingStore();

  // 1. Stale head SHA on pull_request -> suppressed stale_head.
  let currentPr = {
    number: 300,
    state: 'open',
    draft: false,
    draftKnown: true,
    merged: false,
    author: 'contributor-human',
    headSha: HEAD_SHA_2,
    headRef: 'feat/x',
    labels: [],
    labelsKnown: true,
    updatedAt: '2026-12-20T12:20:00Z',
  };
  let currentIssue = {
    number: 400,
    state: 'open',
    pullRequest: false,
    author: 'human-reporter',
    labels: [],
    assignees: [],
    updatedAt: '2026-12-20T12:00:00Z',
  };
  let currentComments = [
    { id: 700, author: 'human-reporter', body: 'hi', createdAt: '2026-12-20T12:01:00Z' },
  ];
  const github = makeFakeGithub({
    async pullRequest() {
      return { ...currentPr };
    },
    async getIssue() {
      return { ...currentIssue };
    },
    async listIssueComments() {
      return [...currentComments];
    },
    async getIssueComment(_repo, id) {
      return currentComments.find((c) => c.id === id) || null;
    },
  });
  const router = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store,
    github,
    directives,
  });

  const stalePr = await router.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-stale-pr',
    payload: {
      action: 'synchronize',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 300, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    },
  });
  assert.equal(stalePr.decision, 'suppressed');
  assert.equal(stalePr.suppressionReason, 'stale_head');

  // 2. Edited draft PR -> suppressed draft_pr.
  currentPr = { ...currentPr, draft: true, headSha: HEAD_SHA_2 };
  const editedDraft = await router.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-edited-draft',
    payload: {
      action: 'edited',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 300, state: 'open', draft: true, head: { sha: HEAD_SHA_2 } },
    },
  });
  assert.equal(editedDraft.decision, 'suppressed');
  assert.equal(editedDraft.suppressionReason, 'draft_pr');

  // 3. Closed PR -> suppressed closed_item.
  currentPr = { ...currentPr, state: 'closed', draft: false };
  const closedPr = await router.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-closed-pr',
    payload: {
      action: 'ready_for_review',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 300, state: 'open', draft: false, head: { sha: HEAD_SHA_2 } },
    },
  });
  assert.equal(closedPr.decision, 'suppressed');
  assert.equal(closedPr.suppressionReason, 'closed_item');

  // 4. Human holds (every mandatory hold label suppresses!).
  for (const holdLabel of [
    'human-review',
    'needs-human',
    'hold',
    'on-hold',
    'do-not-close',
    'needs-casey',
  ]) {
    currentIssue = { ...currentIssue, state: 'open', labels: [holdLabel] };
    const held = await router.handleWebhook({
      event: 'issues',
      deliveryId: `d-hold-${holdLabel}`,
      payload: {
        action: 'opened',
        installation: { id: INSTALL_ID },
        repository: { id: REPO_ID, full_name: REPO },
        sender: { login: 'human-reporter', type: 'User' },
        issue: { number: 400 },
      },
    });
    assert.equal(held.decision, 'suppressed', `label ${holdLabel} must suppress`);
    assert.equal(held.suppressionReason, 'human_hold');
  }

  // 5. Actor loops: self botLogin, configured selfActors, and generic bot commenter.
  currentIssue = { ...currentIssue, labels: [] };
  const selfBot = await router.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-self-bot',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'axle-spoke[bot]', type: 'Bot' },
      issue: { number: 400 },
      comment: { id: 701, user: { login: 'axle-spoke[bot]', type: 'Bot' } },
    },
  });
  assert.equal(selfBot.decision, 'suppressed');
  assert.equal(selfBot.suppressionReason, 'actor_loop');

  const otherBot = await router.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-other-bot',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      issue: { number: 400 },
      comment: { id: 702, user: { login: 'github-actions[bot]', type: 'Bot' } },
    },
  });
  assert.equal(otherBot.decision, 'suppressed');
  assert.equal(otherBot.suppressionReason, 'actor_loop');

  // 6. Conflicting ownership: issue actively claimed by another maintainer (## Claim) -> suppressed.
  currentComments = [
    {
      id: 703,
      author: 'other-maintainer',
      body: '## Claim\nowner: other-maintainer',
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    },
  ];
  const claimedByOther = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'd-claimed-other',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 400 },
    },
  });
  assert.equal(claimedByOther.decision, 'suppressed');
  assert.equal(claimedByOther.suppressionReason, 'conflicting_ownership');

  // 7. PR issue comments separated from plain issue comments (NEVER routed to main!).
  const prComment = await router.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-pr-comment',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-commenter', type: 'User' },
      issue: {
        number: 300,
        pull_request: {
          url: 'https://api.github.com/repos/example-org/example-platform/pulls/300',
        },
      },
      comment: { id: 704, user: { login: 'human-commenter', type: 'User' } },
    },
  });
  assert.equal(prComment.decision, 'suppressed');
  assert.equal(prComment.suppressionReason, 'pr_issue_comment_separated');
  assert.notEqual(prComment.targetPersona, 'main');

  // 8. Reordered older issue comment arriving after newer comment id -> suppressed reordered_stale_event.
  currentComments = [
    {
      id: 710,
      author: 'human-commenter',
      body: 'newer comment',
      createdAt: '2026-12-20T12:15:00Z',
    },
    {
      id: 705,
      author: 'human-commenter',
      body: 'older comment',
      createdAt: '2026-12-20T12:10:00Z',
    },
  ];
  const newerComment = await router.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-comment-newer',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-commenter', type: 'User' },
      issue: { number: 400 },
      comment: {
        id: 710,
        user: { login: 'human-commenter', type: 'User' },
        created_at: '2026-12-20T12:15:00Z',
      },
    },
  });
  assert.equal(newerComment.decision, 'routed');
  assert.equal(newerComment.targetPersona, 'main');

  const olderReordered = await router.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-comment-older',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-commenter', type: 'User' },
      issue: { number: 400 },
      comment: {
        id: 705,
        user: { login: 'human-commenter', type: 'User' },
        created_at: '2026-12-20T12:10:00Z',
      },
    },
  });
  assert.equal(olderReordered.decision, 'suppressed');
  assert.equal(olderReordered.suppressionReason, 'reordered_stale_event');

  assert.equal(directives.created.length, 1);
});

test('single-owner persona mapping: reviewer (independent + current head + semantic dedupe), engineering (confirmed failure on own linked work only + duplicate check suppression), dependency-steward (opt-in only; unknown stays unknown)', async () => {
  const directives = makeFakeDirectives();
  const store = new MemoryGithubSpokeRoutingStore();

  // ---- REVIEWER ----
  const reviewerGithub = makeFakeGithub();
  const router = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store,
    github: reviewerGithub,
    directives,
    ownershipLookup: {
      async findLinkedWork({ prNumber }) {
        if (prNumber === 502) {
          return {
            linked: true,
            slug: TENANT_SLUG,
            owner: `tenant:${TENANT_SLUG}/engineering`,
            dispatchOwner: 'engineering',
          };
        }
        return { linked: false };
      },
    },
  });

  // Ready PR opened -> routes to reviewer with reviewer read-only tools.
  const rev1 = await router.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-rev-1',
    payload: {
      action: 'ready_for_review',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 501, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    },
  });
  assert.equal(rev1.decision, 'routed');
  assert.equal(rev1.targetPersona, 'reviewer');
  assert.deepEqual(rev1.enforcedTools, [...SPOKE_PERSONA_READ_ONLY_TOOLS.reviewer]);

  // Duplicate semantic PR trigger on same headSha (different deliveryId) -> suppressed duplicate_semantic_event.
  const revDup = await router.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-rev-dup',
    payload: {
      action: 'review_requested',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      requested_reviewer: { login: 'axle-reviewer[bot]' },
      pull_request: { number: 501, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    },
  });
  assert.equal(revDup.decision, 'suppressed');
  assert.equal(revDup.suppressionReason, 'duplicate_semantic_event');

  // Non-independent reviewer (PR authored by reviewer identity) -> suppressed reviewer_not_independent.
  const selfAuthorGithub = makeFakeGithub({
    async pullRequest(_repo, number) {
      return {
        number,
        state: 'open',
        draft: false,
        draftKnown: true,
        merged: false,
        author: 'axle-reviewer[bot]',
        headSha: HEAD_SHA_2,
        headRef: 'feat/self',
        labels: [],
        labelsKnown: true,
      };
    },
  });
  const selfAuthorRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: selfAuthorGithub,
    directives,
  });
  const notIndep = await selfAuthorRouter.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-rev-not-indep',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 505, state: 'open', draft: false, head: { sha: HEAD_SHA_2 } },
    },
  });
  assert.equal(notIndep.decision, 'suppressed');
  assert.equal(notIndep.suppressionReason, 'reviewer_not_independent');

  // ---- ENGINEERING ----
  // Unrelated PR (501, not owned by engineering) CI failure -> suppressed not_own_linked_work.
  const unrelatedFail = await router.handleWebhook({
    event: 'check_run',
    deliveryId: 'd-ci-unrelated',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: {
        id: 8001,
        conclusion: 'failure',
        head_sha: HEAD_SHA_1,
        pull_requests: [{ number: 501 }],
        output: { title: 'RAW_CHECK_TITLE_SECRET', summary: 'RAW_CHECK_SUMMARY_SECRET' },
      },
    },
  });
  assert.equal(unrelatedFail.decision, 'suppressed');
  assert.equal(unrelatedFail.suppressionReason, 'not_own_linked_work');

  // Engineering's OWN linked PR (502) confirmed CI failure -> routes ONCE to engineering.
  const ownFail1 = await router.handleWebhook({
    event: 'check_run',
    deliveryId: 'd-ci-own-1',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: {
        id: 8002,
        conclusion: 'failure',
        head_sha: HEAD_SHA_1,
        pull_requests: [{ number: 502 }],
        output: { summary: 'RAW_CHECK_SUMMARY_SECRET' },
      },
    },
  });
  assert.equal(ownFail1.decision, 'routed');
  assert.equal(ownFail1.targetPersona, 'engineering');
  assert.deepEqual(ownFail1.enforcedTools, [...SPOKE_PERSONA_READ_ONLY_TOOLS.engineering]);

  // Second failing check on the exact same PR + headSha -> suppressed duplicate_semantic_event.
  const ownFail2 = await router.handleWebhook({
    event: 'check_suite',
    deliveryId: 'd-ci-own-2',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_suite: {
        id: 9001,
        conclusion: 'failure',
        head_sha: HEAD_SHA_1,
        pull_requests: [{ number: 502 }],
      },
    },
  });
  assert.equal(ownFail2.decision, 'suppressed');
  assert.equal(ownFail2.suppressionReason, 'duplicate_semantic_event');

  // ---- DEPENDENCY STEWARD ----
  // Default binding (dependencySignals unknown/disabled) -> coverage stays unknown, does NOT route!
  const depUnknown = await router.handleWebhook({
    event: 'dependabot_alert',
    deliveryId: 'd-dep-unknown',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'dependabot[bot]', type: 'Bot' },
      alert: {
        number: 77,
        security_advisory: { summary: 'RAW_ADVISORY_SECRET_CVE_DETAILS' },
      },
    },
  });
  assert.equal(depUnknown.decision, 'suppressed');
  assert.equal(depUnknown.coverageStatus, 'unknown');
  assert.notEqual(depUnknown.targetPersona, 'dependency-steward');
  assert.doesNotMatch(JSON.stringify(depUnknown), /RAW_ADVISORY_SECRET/);

  // Explicit opt-in binding + live open alert confirmation -> routes to dependency-steward with zero advisory leakage!
  const depDirectives = makeFakeDirectives();
  const depGithub = makeFakeGithub({
    async getDependabotAlert(_repo, alertNumber) {
      return { number: alertNumber, state: 'open' };
    },
  });
  const depRouter = new GithubSpokeRouter({
    config: {
      enabled: true,
      dryRun: false,
      bindings: [
        baseBinding({
          dependencySignals: { enabled: true, access: 'granted' },
        }),
      ],
    },
    store: new MemoryGithubSpokeRoutingStore(),
    github: depGithub,
    directives: depDirectives,
  });
  const depRouted = await depRouter.handleWebhook({
    event: 'dependabot_alert',
    deliveryId: 'd-dep-granted',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'dependabot[bot]', type: 'Bot' },
      alert: {
        number: 77,
        security_advisory: { summary: 'RAW_ADVISORY_SECRET_CVE_DETAILS' },
      },
    },
  });
  assert.equal(depRouted.decision, 'routed');
  assert.equal(depRouted.targetPersona, 'dependency-steward');
  assert.equal(depRouted.coverageStatus, 'verified');
  assert.deepEqual(depRouted.enforcedTools, [
    ...SPOKE_PERSONA_READ_ONLY_TOOLS['dependency-steward'],
  ]);
  assert.equal(depDirectives.created.length, 1);
  assert.doesNotMatch(JSON.stringify(depDirectives.created[0]), /RAW_ADVISORY_SECRET/);
});

test('enforces role-specific read-only tools at dispatch, keeps inbox ack strictly separate from tool-backed turn proof, and fails closed on adapter errors', async () => {
  // 1. validateRunTurnParams rejects any write/destructive/peer/runner tool under GITHUB_EVENT rule.
  const limits = runTurnLimits();
  assert.throws(
    () =>
      validateRunTurnParams(
        {
          agent: 'reviewer',
          cardId: 'gh-pr-1',
          boardId: '',
          rule: GITHUB_EVENT_RUN_TURN_RULE,
          message: 'GitHub event wake',
          timeoutSeconds: 300,
          tools: ['github__github_get_pull', 'github__github_pull_merge'],
          model: limits.models[0],
          correlationId: 'ghroute:test-1',
        },
        { limits },
      ),
    (err) => err instanceof HttpError && err.status === 400,
  );

  // 2. Inbox ack stays strictly separate from verified tool-backed turn proof.
  const directives = makeFakeDirectives();
  const store = new MemoryGithubSpokeRoutingStore();
  const github = makeFakeGithub();
  const router = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store,
    github,
    directives,
  });

  const routed = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'd-proof-1',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 801 },
    },
  });
  assert.equal(routed.decision, 'routed');
  assert.equal(routed.inboxAckStatus, 'queued');
  assert.equal(routed.turnProofStatus, 'pending');

  // Inbox acknowledgement NEVER implies tool-backed turn verification.
  const acked = await router.recordInboxAck('d-proof-1', { actor: 'sidecar:maint-spoke' });
  assert.equal(acked.inboxAckStatus, 'acked');
  assert.equal(acked.turnProofStatus, 'pending');

  // Completion with ZERO tool calls -> completed_no_tool_proof (NOT verified_tool_backed!).
  const noTools = await router.onDirectiveComplete({
    id: routed.directiveId,
    slug: TENANT_SLUG,
    type: 'run-turn',
    status: 'done',
    params: { rule: GITHUB_EVENT_RUN_TURN_RULE, tools: routed.enforcedTools },
    result: { status: 'ok', toolCalls: [] },
  });
  assert.equal(noTools.turnProofStatus, 'completed_no_tool_proof');
  assert.equal(noTools.turnProofToolCount, 0);

  // Completion with verified allowed read-only tool calls -> verified_tool_backed!
  const routed2 = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'd-proof-2',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 802 },
    },
  });
  const verified = await router.onDirectiveComplete({
    id: routed2.directiveId,
    slug: TENANT_SLUG,
    type: 'run-turn',
    status: 'done',
    params: { rule: GITHUB_EVENT_RUN_TURN_RULE, tools: routed2.enforcedTools },
    result: {
      status: 'ok',
      toolCalls: [{ name: 'github__github_get_issue', count: 1, ok: 1 }],
    },
  });
  assert.equal(verified.turnProofStatus, 'verified_tool_backed');
  assert.equal(verified.turnProofToolCount, 1);
  assert.deepEqual(verified.turnProofTools, ['github__github_get_issue']);

  // 3. Adapter / GitHub read failure -> fails closed (503), zero dispatches, redelivery recovers.
  let failRead = true;
  const flakyGithub = makeFakeGithub({
    async getIssue(_repo, number) {
      if (failRead) {
        failRead = false;
        throw Object.assign(new Error('github upstream 502'), { status: 502 });
      }
      return {
        number,
        state: 'open',
        pullRequest: false,
        author: 'human-reporter',
        labels: [],
        assignees: [],
      };
    },
  });
  const flakyDirectives = makeFakeDirectives();
  const flakyRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: flakyGithub,
    directives: flakyDirectives,
  });
  const flakyHook = createGithubHook({ secret: SECRET, spokeRouter: flakyRouter });
  const reqBody = JSON.stringify({
    action: 'opened',
    installation: { id: INSTALL_ID },
    repository: { id: REPO_ID, full_name: REPO },
    sender: { login: 'human-reporter', type: 'User' },
    issue: { number: 901 },
  });
  const req = {
    rawBody: Buffer.from(reqBody),
    body: JSON.parse(reqBody),
    headers: {
      'x-github-event': 'issues',
      'x-github-delivery': 'd-flaky-1',
      'x-hub-signature-256': sign(reqBody),
    },
  };
  await assert.rejects(
    () => flakyHook(req),
    (err) => err.status === 503,
  );
  assert.equal(flakyDirectives.created.length, 0);

  // Redelivery with same X-GitHub-Delivery succeeds once adapter recovers!
  const recovered = await flakyHook(req);
  assert.equal(recovered.status, 202);
  assert.equal(flakyDirectives.created.length, 1);
});

test('hub-admin routes for status, deliveries, revoke, ack, and turn-proof refuse spoke-admin and unauthenticated callers', async () => {
  const router = new Router();
  const spokeRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: true, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub(),
    directives: makeFakeDirectives(),
  });
  addGithubSpokeRoutingRoutes(router, spokeRouter);
  addGithubHookRoutes(router, null);

  requireHumanRoute(
    { kind: 'human', role: 'hub-admin', binding: 'hub' },
    'GET',
    '/api/github/spoke-routing/status',
  );
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'spoke-admin', binding: 'tenant:example' },
        'POST',
        '/api/github/spoke-routing/bindings/binding-platform/revoke',
      ),
    (err) => err instanceof HttpError && err.status === 403,
  );

  const hubToken = 'H'.repeat(48);
  const tenantToken = 'tenant-token-spoke-routing';
  const authenticator = createAuthenticator({
    hubToken,
    lookupTenantToken: async (hash) => {
      if (hash === sha256Hex(tenantToken)) return { id: '1', slug: 'example', kind: 'tenant' };
      return null;
    },
  });
  const srv = await startServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  try {
    const anon = await fetch(`${srv.url}/api/github/spoke-routing/status`);
    assert.equal(anon.status, 401);
    const tenant = await fetch(`${srv.url}/api/github/spoke-routing/status`, {
      headers: { authorization: `Bearer ${tenantToken}` },
    });
    assert.equal(tenant.status, 403);
    const ok = await fetch(`${srv.url}/api/github/spoke-routing/status`, {
      headers: { authorization: `Bearer ${hubToken}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.enabled, true);
    assert.equal(body.dryRun, true);
    assert.equal(body.bindings.length, 1);

    // Exercise live HTTP ack, turn-proof, list deliveries, and revoke routes.
    const liveRouter = new GithubSpokeRouter({
      config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
      store: new MemoryGithubSpokeRoutingStore(),
      github: makeFakeGithub(),
      directives: makeFakeDirectives(),
    });
    const routed = await liveRouter.handleWebhook({
      event: 'issues',
      deliveryId: 'd-http-route-1',
      payload: {
        action: 'opened',
        installation: { id: INSTALL_ID },
        repository: { id: REPO_ID, full_name: REPO },
        sender: { login: 'human-reporter', type: 'User' },
        issue: { number: 910 },
      },
    });
    assert.equal(routed.decision, 'routed');

    const liveHttpRouter = new Router();
    addGithubSpokeRoutingRoutes(liveHttpRouter, liveRouter);
    const liveSrv = await startServer(
      createHandler({ router: liveHttpRouter, authenticator, readiness: async () => true }),
    );
    try {
      const ackRes = await fetch(
        `${liveSrv.url}/api/github/spoke-routing/deliveries/d-http-route-1/ack`,
        { method: 'POST', headers: { authorization: `Bearer ${hubToken}` } },
      );
      assert.equal(ackRes.status, 200);
      const ackBody = await ackRes.json();
      assert.equal(ackBody.inboxAckStatus, 'acked');
      assert.equal(ackBody.turnProofStatus, 'pending');

      const proofRes = await fetch(
        `${liveSrv.url}/api/github/spoke-routing/deliveries/d-http-route-1/turn-proof`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${hubToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            status: 'done',
            toolCalls: [
              { name: 'github__github_get_issue', phases: ['start', 'result'], ok: true },
            ],
          }),
        },
      );
      assert.equal(proofRes.status, 200);
      const proofBody = await proofRes.json();
      assert.equal(proofBody.turnProofStatus, 'verified_tool_backed');
      assert.equal(proofBody.turnProofToolCount, 1);

      const listRes = await fetch(
        `${liveSrv.url}/api/github/spoke-routing/deliveries?persona=main`,
        {
          headers: { authorization: `Bearer ${hubToken}` },
        },
      );
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      assert.equal(listBody.deliveries.length, 1);
      assert.equal(listBody.deliveries[0].deliveryId, 'd-http-route-1');

      const revokeRes = await fetch(
        `${liveSrv.url}/api/github/spoke-routing/bindings/binding-platform/revoke`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${hubToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ reason: 'operator test revoke' }),
        },
      );
      assert.equal(revokeRes.status, 200);
      const revokeBody = await revokeRes.json();
      assert.equal(revokeBody.bindingId, 'binding-platform');
    } finally {
      await liveSrv.close();
    }
  } finally {
    await srv.close();
  }
});

test('concurrent semantic & delivery races, PG 23505 conflict, sidecar aggregateToolCalls proof shapes, and additional CI/issue/ownership edge cases', async () => {
  // 1. Sidecar aggregateToolCalls turn-proof shapes: fail closed on start-only, ok: false, disallowed tool, killed.
  const mainTools = [...SPOKE_PERSONA_READ_ONLY_TOOLS.main];
  assert.equal(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: {
        toolCalls: [{ name: 'github__github_get_issue', phases: ['start', 'result'], ok: true }],
      },
    }).status,
    'verified_tool_backed',
  );
  assert.equal(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: {
        toolCalls: [{ name: 'github__github_get_issue', phases: ['start', 'result'], ok: false }],
      },
    }).status,
    'completed_no_tool_proof',
  );
  assert.equal(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', phases: ['start'] }] },
    }).status,
    'completed_no_tool_proof',
  );
  const disallowedProof = evaluateTurnProof({
    directiveStatus: 'done',
    enforcedTools: mainTools,
    result: {
      toolCalls: [{ name: 'github__github_comment_issue', phases: ['start', 'result'], ok: true }],
    },
  });
  assert.equal(disallowedProof.status, 'rejected');
  assert.deepEqual(disallowedProof.disallowedTools, ['github__github_comment_issue']);
  assert.equal(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { killed: true, toolCalls: [] },
    }).status,
    'timed_out',
  );

  // 2. Concurrent distinct delivery IDs racing for the same semantic CI failure (PG store with 23505 index!)
  //    dispatch at most ONCE and record the losing delivery as suppressed duplicate_semantic_event.
  const pool = makeStatefulPgPool();
  const directives = makeFakeDirectives();
  let releaseChecks;
  const checksGate = new Promise((r) => {
    releaseChecks = r;
  });
  let checkCalls = 0;
  const racingGithub = makeFakeGithub({
    async pullRequest(_repo, number) {
      return {
        number,
        state: 'open',
        draft: false,
        draftKnown: true,
        merged: false,
        author: 'axle-engineering[bot]',
        headSha: HEAD_SHA_1,
        headRef: 'feat/race',
        labels: [],
        labelsKnown: true,
        updatedAt: '2026-12-20T12:30:00Z',
      };
    },
    async listPullRequests() {
      return [{ number: 601, headSha: HEAD_SHA_1 }];
    },
    async commitChecks() {
      checkCalls += 1;
      await checksGate;
      return { pending: 0, failed: 1, total: 1 };
    },
  });
  const racingRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new PgGithubSpokeRoutingStore(pool),
    github: racingGithub,
    directives,
  });
  const p1 = racingRouter.handleWebhook({
    event: 'workflow_run',
    deliveryId: 'd-race-sem-1',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      workflow_run: { id: 10, conclusion: 'failure', head_sha: HEAD_SHA_1, pull_requests: [] },
    },
  });
  const p2 = racingRouter.handleWebhook({
    event: 'status',
    deliveryId: 'd-race-sem-2',
    payload: {
      state: 'failure',
      sha: HEAD_SHA_1,
      id: 11,
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
    },
  });
  // Wait until both concurrent calls have entered commitChecks, then release together.
  while (checkCalls < 2) await new Promise((r) => setTimeout(r, 1));
  releaseChecks();
  const [res1, res2] = await Promise.all([p1, p2]);
  const decisions = [res1.decision, res2.decision].sort();
  assert.deepEqual(decisions, ['routed', 'suppressed']);
  assert.equal(directives.created.length, 1, 'concurrent semantic race must dispatch only once');
  const suppressed = res1.decision === 'suppressed' ? res1 : res2;
  assert.equal(suppressed.suppressionReason, 'duplicate_semantic_event');

  // 3. Transient CI failure already passing on live commitChecks (failed: 0) -> failure_not_confirmed.
  const greenGithub = makeFakeGithub({
    async pullRequest(_repo, number) {
      return {
        number,
        state: 'open',
        draft: false,
        draftKnown: true,
        merged: false,
        author: 'axle-engineering[bot]',
        headSha: HEAD_SHA_2,
        labels: [],
        labelsKnown: true,
      };
    },
    async commitChecks() {
      return { pending: 0, failed: 0, total: 2 };
    },
  });
  const greenRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: greenGithub,
    directives: makeFakeDirectives(),
  });
  const notConfirmed = await greenRouter.handleWebhook({
    event: 'check_run',
    deliveryId: 'd-ci-green',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: {
        id: 22,
        conclusion: 'failure',
        head_sha: HEAD_SHA_2,
        pull_requests: [{ number: 602 }],
      },
    },
  });
  assert.equal(notConfirmed.decision, 'suppressed');
  assert.equal(notConfirmed.suppressionReason, 'failure_not_confirmed');

  // 4. issues.edited suppressed as non_routing_issue_action; liveIssue.pullRequest=true suppresses even when webhook omits issue.pull_request; cross-tenant issueOwnership reservation suppresses as conflicting_ownership.
  let issueOverride = {
    number: 700,
    state: 'open',
    pullRequest: false,
    author: 'human-reporter',
    labels: [],
    assignees: [],
    updatedAt: '2026-12-20T12:00:00Z',
  };
  const edgeDirectives = makeFakeDirectives();
  let reservationSlug = null;
  const edgeRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async getIssue() {
        return { ...issueOverride };
      },
      async getDependabotAlert() {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      },
    }),
    directives: edgeDirectives,
    issueOwnership: {
      pool: {},
      async activeReservationForIssue() {
        return reservationSlug ? { slug: reservationSlug } : null;
      },
      async activeRunnerForIssue() {
        return null;
      },
    },
  });

  const editedIssue = await edgeRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-issue-edited',
    payload: {
      action: 'edited',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 700 },
    },
  });
  assert.equal(editedIssue.decision, 'suppressed');
  assert.equal(editedIssue.suppressionReason, 'non_routing_issue_action');

  issueOverride = { ...issueOverride, pullRequest: true };
  const livePrComment = await edgeRouter.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-live-pr-comment',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-commenter', type: 'User' },
      issue: { number: 700 }, // intentionally omitted pull_request marker
      comment: { id: 501, user: { login: 'human-commenter', type: 'User' } },
    },
  });
  assert.equal(livePrComment.decision, 'suppressed');
  assert.equal(livePrComment.suppressionReason, 'pr_issue_comment_separated');

  issueOverride = { ...issueOverride, pullRequest: false };
  reservationSlug = 'other-spoke';
  const crossTenantConflict = await edgeRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-issue-cross-tenant',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 700 },
    },
  });
  assert.equal(crossTenantConflict.decision, 'suppressed');
  assert.equal(crossTenantConflict.suppressionReason, 'conflicting_ownership');
  assert.equal(edgeDirectives.created.length, 0);

  // 5. dependency-steward with granted binding but 403 on live GitHub alert read -> coverage stays unknown!
  const dep403Router = new GithubSpokeRouter({
    config: {
      enabled: true,
      dryRun: false,
      bindings: [baseBinding({ dependencySignals: { enabled: true, access: 'granted' } })],
    },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async getDependabotAlert() {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      },
    }),
    directives: edgeDirectives,
  });
  const dep403 = await dep403Router.handleWebhook({
    event: 'dependabot_alert',
    deliveryId: 'd-dep-403',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'dependabot[bot]', type: 'Bot' },
      alert: { number: 88 },
    },
  });
  assert.equal(dep403.decision, 'suppressed');
  assert.equal(dep403.suppressionReason, 'dependency_coverage_unknown');
  assert.equal(dep403.coverageStatus, 'unknown');
  assert.equal(edgeDirectives.created.length, 0);

  // 6. PgLinkedWorkOwnershipLookup verifies runner ownership query shape.
  const lookup = new PgLinkedWorkOwnershipLookup({
    async query(_sql, params) {
      assert.equal(params[0], REPO);
      assert.equal(params[1], '601');
      return {
        rows: [
          {
            id: 'run-1',
            slug: TENANT_SLUG,
            dispatchOwner: 'engineering',
            requester: `tenant:${TENANT_SLUG}/engineering`,
            canonicalIssue: `${REPO}#12`,
          },
        ],
      };
    },
  });
  const found = await lookup.findLinkedWork({
    tenantSlug: TENANT_SLUG,
    repo: REPO,
    prNumber: 601,
    headRef: 'feat/race',
    canonicalIssue: `${REPO}#12`,
  });
  assert.equal(found.linked, true);
  assert.equal(found.slug, TENANT_SLUG);
  assert.equal(found.dispatchOwner, 'engineering');
});

test('review #1 [CRITICAL]: coexistence with issueWatcher, onPullRequest, onPullRequestReview, and unbound repos (zero 403/lockout, redelivery preserved)', async () => {
  const UNBOUND_REPO = 'example-org/unrelated-watched-repo';
  const pool = makeStatefulPgPool();
  const store = new PgGithubSpokeRoutingStore(pool);
  const directives = makeFakeDirectives();
  const watchedCalls = [];
  const prCalls = [];
  const reviewCalls = [];
  let failUnboundOnce = true;
  let failDryRunIssueOnce = true;

  const issueWatcher = {
    async checkIssue(repo, number) {
      watchedCalls.push({ repo, number });
      if (repo === UNBOUND_REPO && failUnboundOnce) {
        failUnboundOnce = false;
        return { checked: false, woke: false, skipReason: 'read-error' };
      }
      if (repo === REPO && number === 42 && failDryRunIssueOnce) {
        failDryRunIssueOnce = false;
        return { checked: false, woke: false, skipReason: 'read-error' };
      }
      return { checked: true, woke: true, route: 'issue-watcher' };
    },
  };
  const onPullRequest = async (parsed) => {
    prCalls.push(parsed);
    return { checked: true, woke: true, route: 'delegated-followup-pr' };
  };
  const onPullRequestReview = async (parsed) => {
    reviewCalls.push(parsed);
    return { checked: true, woke: true, route: 'delegated-followup-review' };
  };

  // Dry-run spoke router on REPO coexisting with legacy handlers for both REPO and UNBOUND_REPO.
  const drySpokeRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: true, bindings: [baseBinding()] },
    store,
    github: makeFakeGithub(),
    directives,
  });
  const dryHook = createGithubHook({
    secret: SECRET,
    allowlist: [REPO, UNBOUND_REPO],
    prWakesEnabled: true,
    issueWatcher,
    onPullRequest,
    onPullRequestReview,
    spokeRouter: drySpokeRouter,
  });
  const makeReq = (event, deliveryId, bodyObj) => {
    const raw = JSON.stringify(bodyObj);
    return {
      rawBody: Buffer.from(raw),
      body: bodyObj,
      headers: {
        'x-github-event': event,
        ...(deliveryId ? { 'x-github-delivery': deliveryId } : {}),
        'x-hub-signature-256': sign(raw),
      },
    };
  };

  // 1a. Unbound repo unrecognized event (check_run / push) -> 202 ignored, NOT 403, zero DB writes!
  const unboundCheck = await dryHook(
    makeReq('check_run', 'd-unbound-check', {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: 555555, full_name: UNBOUND_REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: { id: 1, conclusion: 'failure', head_sha: HEAD_SHA_1, pull_requests: [] },
    }),
  );
  assert.equal(unboundCheck.status, 202);
  assert.equal(unboundCheck.body.ignored, true);
  assert.equal(pool.deliveries.size, 0, 'unbound repo must never write spoke routing rows');

  const unboundPush = await dryHook(
    makeReq('push', 'd-unbound-push', {
      installation: { id: INSTALL_ID },
      repository: { id: 555555, full_name: UNBOUND_REPO },
      sender: { login: 'human-dev', type: 'User' },
    }),
  );
  assert.equal(unboundPush.status, 202);
  assert.equal(unboundPush.body.ignored, true);
  assert.equal(pool.deliveries.size, 0);

  // 1b. Legacy payload without installation.id / repository.id on UNBOUND repo works normally;
  //     same missing identifiers on BOUND repo fails closed 403 missing_binding_identifiers!
  const unboundLegacyReq = makeReq('issues', 'd-unbound-legacy', {
    action: 'opened',
    repository: { full_name: UNBOUND_REPO },
    sender: { login: 'human-dev', type: 'User' },
    issue: { number: 77 },
  });
  // First attempt transiently fails in issueWatcher -> 503; redelivery with SAME deliveryId succeeds!
  await assert.rejects(
    () => dryHook(unboundLegacyReq),
    (err) => err.status === 503,
  );
  assert.equal(pool.deliveries.size, 0);
  const unboundRecovered = await dryHook(unboundLegacyReq);
  assert.equal(unboundRecovered.status, 202);
  assert.equal(unboundRecovered.body.woke, true);
  assert.equal(unboundRecovered.body.route, 'issue-watcher');
  assert.equal(pool.deliveries.size, 0);

  await assert.rejects(
    () =>
      dryHook(
        makeReq('issues', 'd-bound-missing-ids', {
          action: 'opened',
          repository: { full_name: REPO },
          sender: { login: 'human-dev', type: 'User' },
          issue: { number: 78 },
        }),
      ),
    (err) => err.status === 403 && /missing_binding_identifiers/.test(err.message),
  );

  // 1c. Bound repo in dryRun: true STILL runs issueWatcher (with 503 redelivery recovery),
  //     onPullRequest, and onPullRequestReview without starving legacy handlers!
  const dryIssueReq = makeReq('issues', 'd-dry-coexist-issue', {
    action: 'opened',
    installation: { id: INSTALL_ID },
    repository: { id: REPO_ID, full_name: REPO },
    sender: { login: 'human-dev', type: 'User' },
    issue: { number: 42 },
  });
  await assert.rejects(
    () => dryHook(dryIssueReq),
    (err) => err.status === 503,
  );
  const dryIssueOk = await dryHook(dryIssueReq);
  assert.equal(dryIssueOk.status, 202);
  assert.equal(dryIssueOk.body.woke, true);
  assert.equal(dryIssueOk.body.route, 'issue-watcher');
  assert.equal(dryIssueOk.body.spokeRouting.decision, 'dry_run');
  assert.equal(directives.created.length, 0);

  const dryPrRes = await dryHook(
    makeReq('pull_request', 'd-dry-coexist-pr', {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 88, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    }),
  );
  assert.equal(dryPrRes.status, 202);
  assert.equal(dryPrRes.body.route, 'delegated-followup-pr');
  assert.equal(dryPrRes.body.spokeRouting.decision, 'dry_run');
  assert.equal(prCalls.length, 1);

  const dryReviewRes = await dryHook(
    makeReq('pull_request_review', 'd-dry-coexist-rev', {
      action: 'submitted',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reviewer', type: 'User' },
      pull_request: { number: 88, state: 'open', head: { sha: HEAD_SHA_1 } },
      review: { id: 901, state: 'approved', commit_id: HEAD_SHA_1 },
    }),
  );
  assert.equal(dryReviewRes.status, 202);
  assert.equal(dryReviewRes.body.route, 'delegated-followup-review');
  assert.equal(reviewCalls.length, 1);

  // 1d. Live mode (dryRun: false) on bound repo: pull_request_review suppressed by spokeRouter
  //     STILL invokes onPullRequestReview, while live-routed issues.opened does NOT double-wake issueWatcher.
  const liveDirectives = makeFakeDirectives();
  const liveSpokeRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new PgGithubSpokeRoutingStore(makeStatefulPgPool()),
    github: makeFakeGithub(),
    directives: liveDirectives,
  });
  const liveHook = createGithubHook({
    secret: SECRET,
    allowlist: [REPO, UNBOUND_REPO],
    prWakesEnabled: true,
    issueWatcher,
    onPullRequest,
    onPullRequestReview,
    spokeRouter: liveSpokeRouter,
  });
  const watchedBeforeLive = watchedCalls.length;
  const liveIssueRes = await liveHook(
    makeReq('issues', 'd-live-coexist-issue', {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-dev', type: 'User' },
      issue: { number: 43 },
    }),
  );
  assert.equal(liveIssueRes.status, 202);
  assert.equal(liveIssueRes.body.spokeRouting.decision, 'routed');
  assert.equal(liveDirectives.created.length, 1);
  assert.equal(
    watchedCalls.length,
    watchedBeforeLive,
    'live routed issue must not double-wake issueWatcher',
  );

  const reviewBeforeLive = reviewCalls.length;
  const liveReviewRes = await liveHook(
    makeReq('pull_request_review', 'd-live-coexist-rev', {
      action: 'submitted',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reviewer', type: 'User' },
      pull_request: { number: 88, state: 'open', head: { sha: HEAD_SHA_1 } },
      review: { id: 902, state: 'changes_requested', commit_id: HEAD_SHA_1 },
    }),
  );
  assert.equal(liveReviewRes.status, 202);
  assert.equal(liveReviewRes.body.route, 'delegated-followup-review');
  assert.equal(reviewCalls.length, reviewBeforeLive + 1);
});

test('review #2 [HIGH]: dry_run never holds live semantic lock or advances live watermarks, and dispatch/cleanup failures never leak orphan routed locks', async () => {
  const pool = makeStatefulPgPool();
  const store = new PgGithubSpokeRoutingStore(pool);
  const github = makeFakeGithub();
  const directives = makeFakeDirectives();

  // 1. Run PR #550 in dryRun: true -> records dry_run, does NOT touch live watermarks.
  const dryRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: true, bindings: [baseBinding()] },
    store,
    github,
    directives,
  });
  const dryRes = await dryRouter.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-dry-to-live-1',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: {
        number: 550,
        state: 'open',
        draft: false,
        head: { sha: HEAD_SHA_1 },
        updated_at: '2026-12-20T12:20:00Z',
      },
    },
  });
  assert.equal(dryRes.decision, 'dry_run');
  assert.equal(pool.watermarks.size, 0, 'dry_run must not mutate live watermarks');
  assert.equal(directives.created.length, 0);

  // 2. Flip to dryRun: false over the SAME PG pool -> new delivery for the exact same PR + headSha
  //    (even with an earlier timestamp than dry-run saw) MUST route live cleanly!
  const liveRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store,
    github,
    directives,
  });
  const liveRes = await liveRouter.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-dry-to-live-2',
    payload: {
      action: 'ready_for_review',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: {
        number: 550,
        state: 'open',
        draft: false,
        head: { sha: HEAD_SHA_1 },
        updated_at: '2026-12-20T12:15:00Z',
      },
    },
  });
  assert.equal(liveRes.decision, 'routed');
  assert.equal(liveRes.targetPersona, 'reviewer');
  assert.equal(directives.created.length, 1);

  // 3. If directives.create fails AND deleteDelivery throws, markDispatchFailed moves row to
  //    decision='failed' (outside active partial unique index), so a retry routes cleanly!
  const retryPool = makeStatefulPgPool();
  const baseStore = new PgGithubSpokeRoutingStore(retryPool);
  let failCreateOnce = true;
  let failDeleteOnce = true;
  const flakyStore = Object.assign(Object.create(Object.getPrototypeOf(baseStore)), baseStore, {
    async deleteDelivery(id) {
      if (failDeleteOnce) {
        failDeleteOnce = false;
        throw new Error('simulated transient PG delete failure');
      }
      return baseStore.deleteDelivery(id);
    },
  });
  const retryDirectives = {
    created: [],
    async create(slug, spec, principal) {
      if (failCreateOnce) {
        failCreateOnce = false;
        throw new Error('simulated transient directives failure');
      }
      const row = {
        id: 'dir-recovered-1',
        slug,
        status: 'queued',
        ...spec,
        requester: principal?.requester,
      };
      this.created.push(row);
      return row;
    },
  };
  const retryRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: flakyStore,
    github,
    directives: retryDirectives,
  });
  await assert.rejects(
    () =>
      retryRouter.handleWebhook({
        event: 'issues',
        deliveryId: 'd-fail-create-1',
        payload: {
          action: 'opened',
          installation: { id: INSTALL_ID },
          repository: { id: REPO_ID, full_name: REPO },
          sender: { login: 'human-reporter', type: 'User' },
          issue: { number: 551 },
        },
      }),
    (err) => err.status === 503,
  );
  assert.equal(retryPool.deliveries.get('d-fail-create-1')?.decision, 'failed');

  // Subsequent delivery with the exact same semantic key succeeds because 'failed' does NOT hold the active lock!
  const recovered = await retryRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-fail-create-2',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 551 },
    },
  });
  assert.equal(recovered.decision, 'routed');
  assert.equal(retryDirectives.created.length, 1);

  // 4. markDispatched transient error retries once and preserves the created directive without double-dispatching.
  let failMarkOnce = true;
  const markPool = makeStatefulPgPool();
  const markBaseStore = new PgGithubSpokeRoutingStore(markPool);
  const markFlakyStore = Object.assign(
    Object.create(Object.getPrototypeOf(markBaseStore)),
    markBaseStore,
    {
      async markDispatched(id, payload, opts) {
        if (failMarkOnce) {
          failMarkOnce = false;
          throw new Error('transient PG update error');
        }
        return markBaseStore.markDispatched(id, payload, opts);
      },
    },
  );
  const markDirectives = makeFakeDirectives();
  const markRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: markFlakyStore,
    github,
    directives: markDirectives,
  });
  const markOk = await markRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-mark-retry-1',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 552 },
    },
  });
  assert.equal(markOk.decision, 'routed');
  assert.equal(markOk.directiveId, 'dir-1');
  assert.equal(markDirectives.created.length, 1);
});

test('review #3 [HIGH]: PgLinkedWorkOwnershipLookup rejects unrelated canonical_issue PRs, fork branch spoofing, and never masks cross-tenant PR conflicts', async () => {
  // In-memory simulation of the runners + issue_ownership_reservations LEFT JOIN query semantics.
  const runnerRows = [
    // Prior runner for canonical_issue REPO#12 that opened PR #500 (NOT PR #502!).
    {
      id: 'run-old-500',
      slug: TENANT_SLUG,
      repo: REPO,
      branch: 'fix/issue-12',
      pr: { number: 500 },
      status: 'succeeded',
      dispatchOwner: 'engineering',
      requester: `tenant:${TENANT_SLUG}/engineering`,
      canonicalIssue: `${REPO}#12`,
      handoffTarget: null,
    },
    // Active engineering runner on same-repo branch 'feat/in-progress' (no PR recorded yet).
    {
      id: 'run-active-branch',
      slug: TENANT_SLUG,
      repo: REPO,
      branch: 'feat/in-progress',
      pr: null,
      status: 'running',
      dispatchOwner: '',
      requester: `tenant:${TENANT_SLUG}/main`,
      canonicalIssue: `${REPO}#15`,
      handoffTarget: 'engineering',
    },
    // Foreign tenant runner owning exact PR #701.
    {
      id: 'run-foreign-701',
      slug: 'other-spoke',
      repo: REPO,
      branch: 'feat/conflict',
      pr: { number: 701 },
      status: 'succeeded',
      dispatchOwner: 'engineering',
      requester: 'tenant:other-spoke/engineering',
      canonicalIssue: `${REPO}#70`,
      handoffTarget: null,
    },
    // Local tenant active runner on branch 'feat/conflict' (no PR) — must NEVER mask exact PR #701!
    {
      id: 'run-local-secondary',
      slug: TENANT_SLUG,
      repo: REPO,
      branch: 'feat/conflict',
      pr: null,
      status: 'running',
      dispatchOwner: 'engineering',
      requester: `tenant:${TENANT_SLUG}/engineering`,
      canonicalIssue: `${REPO}#70`,
      handoffTarget: null,
    },
  ];

  const fakeRunnerPool = {
    async query(sql, [repo, prNumber, branch, sameRepoBranch]) {
      assert.doesNotMatch(
        sql,
        /canonical_issue\s*=\s*\$/i,
        'SQL must NOT match PRs by canonical_issue',
      );
      assert.match(
        sql,
        /LEFT JOIN issue_ownership_reservations/i,
        'SQL must join reservations for handoffTarget',
      );
      const matched = runnerRows
        .filter((r) => {
          if (r.repo.toLowerCase() !== repo.toLowerCase()) return false;
          if (r.pr && String(r.pr.number) === String(prNumber)) return true;
          if (
            sameRepoBranch === true &&
            branch &&
            r.branch === branch &&
            !r.pr?.number &&
            ['queued', 'running', 'partial'].includes(r.status)
          ) {
            return true;
          }
          return false;
        })
        .map((r) => ({
          ...r,
          matchPriority: r.pr && String(r.pr.number) === String(prNumber) ? 0 : 1,
        }))
        .sort((a, b) => a.matchPriority - b.matchPriority);
      return { rows: matched };
    },
  };

  const lookup = new PgLinkedWorkOwnershipLookup(fakeRunnerPool);

  // 3a. Human opens PR #502 referencing "Fixes #12" -> MUST NOT match run-old-500!
  const humanRes = await lookup.findLinkedWork({
    tenantSlug: TENANT_SLUG,
    repo: REPO,
    prNumber: 502,
    headRef: 'human/fix-12',
    headRepo: REPO,
  });
  assert.equal(humanRes.linked, false);

  // 3b. Fork PR reusing active branch name 'feat/in-progress' -> sameRepoBranch=false -> MUST NOT match!
  const forkRes = await lookup.findLinkedWork({
    tenantSlug: TENANT_SLUG,
    repo: REPO,
    prNumber: 503,
    headRef: 'feat/in-progress',
    headRepo: 'external-fork/example-platform',
  });
  assert.equal(forkRes.linked, false);

  // 3c. Same-repo PR matching active runner on 'feat/in-progress' inherits handoffTarget='engineering'!
  const sameRepoActive = await lookup.findLinkedWork({
    tenantSlug: TENANT_SLUG,
    repo: REPO,
    prNumber: 504,
    headRef: 'feat/in-progress',
    headRepo: REPO,
  });
  assert.equal(sameRepoActive.linked, true);
  assert.equal(sameRepoActive.handoffTarget, 'engineering');

  // 3d. Cross-tenant PR conflict on #701: exact PR match (other-spoke) MUST NOT be masked by local branch row!
  const conflictRes = await lookup.findLinkedWork({
    tenantSlug: TENANT_SLUG,
    repo: REPO,
    prNumber: 701,
    headRef: 'feat/conflict',
    headRepo: REPO,
  });
  assert.equal(conflictRes.linked, true);
  assert.equal(conflictRes.slug, 'other-spoke');

  // Verify end-to-end through GithubSpokeRouter: fork PR CI failure suppressed as not_own_linked_work,
  // cross-tenant #701 suppressed as conflicting_ownership, and same-repo handoffTarget routes to engineering.
  const ciDirectives = makeFakeDirectives();
  const prByNum = {
    503: {
      number: 503,
      state: 'open',
      draft: false,
      draftKnown: true,
      merged: false,
      author: 'external-human',
      headSha: HEAD_SHA_1,
      headRef: 'feat/in-progress',
      headRepo: 'external-fork/example-platform',
      labels: [],
      labelsKnown: true,
    },
    504: {
      number: 504,
      state: 'open',
      draft: false,
      draftKnown: true,
      merged: false,
      author: 'maint-runner',
      headSha: HEAD_SHA_1,
      headRef: 'feat/in-progress',
      headRepo: REPO,
      labels: [],
      labelsKnown: true,
    },
    701: {
      number: 701,
      state: 'open',
      draft: false,
      draftKnown: true,
      merged: false,
      author: 'other-bot',
      headSha: HEAD_SHA_1,
      headRef: 'feat/conflict',
      headRepo: REPO,
      labels: [],
      labelsKnown: true,
    },
  };
  const ciRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async pullRequest(_repo, number) {
        return prByNum[number];
      },
    }),
    directives: ciDirectives,
    ownershipLookup: lookup,
  });

  const forkCi = await ciRouter.handleWebhook({
    event: 'check_run',
    deliveryId: 'd-ci-fork-503',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: {
        id: 1,
        conclusion: 'failure',
        head_sha: HEAD_SHA_1,
        pull_requests: [{ number: 503 }],
      },
    },
  });
  assert.equal(forkCi.decision, 'suppressed');
  assert.equal(forkCi.suppressionReason, 'not_own_linked_work');

  const conflictCi = await ciRouter.handleWebhook({
    event: 'check_run',
    deliveryId: 'd-ci-conflict-701',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: {
        id: 2,
        conclusion: 'failure',
        head_sha: HEAD_SHA_1,
        pull_requests: [{ number: 701 }],
      },
    },
  });
  assert.equal(conflictCi.decision, 'suppressed');
  assert.equal(conflictCi.suppressionReason, 'conflicting_ownership');

  const handoffCi = await ciRouter.handleWebhook({
    event: 'check_run',
    deliveryId: 'd-ci-handoff-504',
    payload: {
      action: 'completed',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      check_run: {
        id: 3,
        conclusion: 'failure',
        head_sha: HEAD_SHA_1,
        pull_requests: [{ number: 504 }],
      },
    },
  });
  assert.equal(handoffCi.decision, 'routed');
  assert.equal(handoffCi.targetPersona, 'engineering');
  assert.equal(ciDirectives.created.length, 1);
});

test('review #4 [MEDIUM]: reviewer independence fails closed when reviewerIdentities empty & botLogin unavailable, and checks selfLogin in already_reviewed_head', async () => {
  const directives = makeFakeDirectives();

  // 4a. Empty reviewerIdentities AND botLogin fails -> fails closed reviewer_not_independent.
  const noIdRouter = new GithubSpokeRouter({
    config: {
      enabled: true,
      dryRun: false,
      bindings: [baseBinding({ reviewerIdentities: [] })],
    },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async botLogin() {
        throw new Error('github app identity unavailable');
      },
    }),
    directives,
  });
  const unverifiedRev = await noIdRouter.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-rev-no-identity',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 810, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    },
  });
  assert.equal(unverifiedRev.decision, 'suppressed');
  assert.equal(unverifiedRev.suppressionReason, 'reviewer_not_independent');
  assert.equal(directives.created.length, 0);

  // 4b. Empty reviewerIdentities with resolved selfLogin='axle-hub[bot]' suppresses already_reviewed_head
  //     when axle-hub[bot] already submitted a standing review on liveHeadSha!
  const selfRevRouter = new GithubSpokeRouter({
    config: {
      enabled: true,
      dryRun: false,
      bindings: [baseBinding({ reviewerIdentities: [] })],
    },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async botLogin() {
        return 'axle-hub[bot]';
      },
      async listPullRequestReviews() {
        return [
          {
            id: 4001,
            author: 'axle-hub[bot]',
            state: 'APPROVED',
            commitId: HEAD_SHA_1,
            submittedAt: '2026-12-20T12:12:00Z',
          },
        ];
      },
    }),
    directives,
  });
  const alreadyReviewed = await selfRevRouter.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-rev-self-already',
    payload: {
      action: 'review_requested',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 811, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    },
  });
  assert.equal(alreadyReviewed.decision, 'suppressed');
  assert.equal(alreadyReviewed.suppressionReason, 'already_reviewed_head');
  assert.equal(directives.created.length, 0);
});

test('review #5 [MEDIUM]: uses strict paginated list*All readers (fail-closed on truncation) and catches deleted comment 404 as comment_not_found', async () => {
  const directives = makeFakeDirectives();

  // 5a. Page-2 claim in listIssueCommentsAll suppresses as conflicting_ownership (never truncated at 100).
  const page2Comments = Array.from({ length: 105 }, (_, i) => ({
    id: 1000 + i,
    author: 'human-chatter',
    body: 'regular discussion',
    createdAt: '2026-12-20T12:00:00Z',
  }));
  page2Comments.push({
    id: 2000,
    author: 'other-maintainer',
    body: '## Claim\nowner: other-tenant\nstate: active\n',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const pagedIssueRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async listIssueComments() {
        throw new Error('must prefer listIssueCommentsAll over single-page listIssueComments');
      },
      async listIssueCommentsAll() {
        return { items: page2Comments, complete: true, pages: 2 };
      },
      async listPullRequestsAll() {
        return { items: [], complete: true, pages: 1 };
      },
    }),
    directives,
  });
  const page2Claim = await pagedIssueRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-page2-claim',
    payload: {
      action: 'opened',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 950 },
    },
  });
  assert.equal(page2Claim.decision, 'suppressed');
  assert.equal(page2Claim.suppressionReason, 'conflicting_ownership');

  // 5b. Incomplete pagination (complete: false) fails closed 503.
  const truncatedRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async listIssueCommentsAll() {
        return { items: [], complete: false, pages: 50, reason: 'page_cap_reached' };
      },
    }),
    directives,
  });
  await assert.rejects(
    () =>
      truncatedRouter.handleWebhook({
        event: 'issues',
        deliveryId: 'd-truncated-comments',
        payload: {
          action: 'opened',
          installation: { id: INSTALL_ID },
          repository: { id: REPO_ID, full_name: REPO },
          sender: { login: 'human-reporter', type: 'User' },
          issue: { number: 951 },
        },
      }),
    (err) => err.status === 503,
  );

  // 5c. Deleted comment 404 from getIssueComment suppresses cleanly as comment_not_found (NOT 503).
  const deletedCommentRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async listIssueCommentsAll() {
        return { items: [], complete: true, pages: 1 };
      },
      async getIssueComment() {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
    }),
    directives,
  });
  const deletedComment = await deletedCommentRouter.handleWebhook({
    event: 'issue_comment',
    deliveryId: 'd-deleted-comment-404',
    payload: {
      action: 'created',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'human-commenter', type: 'User' },
      issue: { number: 952 },
      comment: { id: 99999, user: { login: 'human-commenter', type: 'User' } },
    },
  });
  assert.equal(deletedComment.decision, 'suppressed');
  assert.equal(deletedComment.suppressionReason, 'comment_not_found');

  // 5d. Page-2 standing review in listPullRequestReviewsAll suppresses as already_reviewed_head,
  //     and page-2 open PR in listPullRequestsAll routes status CI failure to engineering!
  const pagedPrRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [baseBinding()] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async listPullRequestReviews() {
        throw new Error('must prefer listPullRequestReviewsAll');
      },
      async listPullRequestReviewsAll() {
        return {
          items: [
            {
              id: 5001,
              author: 'axle-reviewer[bot]',
              state: 'APPROVED',
              commitId: HEAD_SHA_1,
              submittedAt: '2026-12-20T12:12:00Z',
            },
          ],
          complete: true,
          pages: 2,
        };
      },
      async listPullRequests() {
        throw new Error('must prefer listPullRequestsAll');
      },
      async listPullRequestsAll() {
        return {
          items: [{ number: 960, headSha: HEAD_SHA_2 }],
          complete: true,
          pages: 2,
        };
      },
      async pullRequest(_repo, number) {
        return {
          number,
          state: 'open',
          draft: false,
          draftKnown: true,
          merged: false,
          author: number === 960 ? 'axle-engineering[bot]' : 'contributor-human',
          headSha: number === 960 ? HEAD_SHA_2 : HEAD_SHA_1,
          headRef: 'feat/paged',
          headRepo: REPO,
          labels: [],
          labelsKnown: true,
        };
      },
    }),
    directives,
  });
  const pagedReviewed = await pagedPrRouter.handleWebhook({
    event: 'pull_request',
    deliveryId: 'd-paged-reviews',
    payload: {
      action: 'synchronize',
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'contributor-human', type: 'User' },
      pull_request: { number: 959, state: 'open', draft: false, head: { sha: HEAD_SHA_1 } },
    },
  });
  assert.equal(pagedReviewed.decision, 'suppressed');
  assert.equal(pagedReviewed.suppressionReason, 'already_reviewed_head');

  const pagedCi = await pagedPrRouter.handleWebhook({
    event: 'status',
    deliveryId: 'd-paged-ci-status',
    payload: {
      state: 'failure',
      sha: HEAD_SHA_2,
      id: 777,
      installation: { id: INSTALL_ID },
      repository: { id: REPO_ID, full_name: REPO },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
    },
  });
  assert.equal(pagedCi.decision, 'routed');
  assert.equal(pagedCi.targetPersona, 'engineering');
  assert.equal(pagedCi.entityNumber, 960);
  assert.equal(directives.created.length, 1);
});

test('resolveGithubEventDispatchPolicy table tests for role, persona, and tool scope (Refs #54)', () => {
  const defaultBinding = baseBinding({
    id: 'binding-axle-policy',
    installationId: 770054,
    repositoryId: 990054,
    repository: 'example-org/axle',
    personas: {
      main: 'main',
      reviewer: 'reviewer',
      engineering: 'engineering',
      dependencySteward: 'dependency-steward',
    },
  });

  // Valid roles with default personas.
  for (const [role, expectedPersona] of [
    ['main', 'main'],
    ['reviewer', 'reviewer'],
    ['engineering', 'engineering'],
    ['dependency-steward', 'dependency-steward'],
  ]) {
    const res = resolveGithubEventDispatchPolicy({
      binding: defaultBinding,
      role,
      targetPersona: expectedPersona,
    });
    assert.deepEqual(res, {
      ok: true,
      enforcedTools: [...SPOKE_PERSONA_READ_ONLY_TOOLS[role]],
    });
  }

  // Custom personas matching binding.personas (including camelCase dependencySteward key).
  const customBinding = {
    ...defaultBinding,
    personas: {
      main: 'triage-lead',
      reviewer: 'code-reviewer',
      engineering: 'eng-owner',
      dependencySteward: 'dep-steward',
    },
  };
  assert.deepEqual(
    resolveGithubEventDispatchPolicy({
      binding: customBinding,
      role: 'main',
      targetPersona: 'triage-lead',
    }),
    { ok: true, enforcedTools: [...SPOKE_PERSONA_READ_ONLY_TOOLS.main] },
  );
  assert.deepEqual(
    resolveGithubEventDispatchPolicy({
      binding: customBinding,
      role: 'dependency-steward',
      targetPersona: 'dep-steward',
    }),
    { ok: true, enforcedTools: [...SPOKE_PERSONA_READ_ONLY_TOOLS['dependency-steward']] },
  );

  // Missing, empty, non-string, unknown, prototype, camelCase, or padded roles -> role_unresolved.
  for (const badRole of [
    undefined,
    null,
    '',
    '   ',
    42,
    'unknown-role',
    '__proto__',
    'constructor',
    'dependencySteward',
    ' main ',
  ]) {
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: defaultBinding,
        role: badRole,
        targetPersona: 'main',
      }),
      { ok: false, reason: 'role_unresolved' },
      `expected role_unresolved for ${String(badRole)}`,
    );
  }

  // Throwing resolveRoleTools is caught and returned as role_unresolved.
  assert.deepEqual(
    resolveGithubEventDispatchPolicy(
      { binding: defaultBinding, role: 'main', targetPersona: 'main' },
      {
        resolveRoleTools: () => {
          throw new Error('role lookup boom');
        },
      },
    ),
    { ok: false, reason: 'role_unresolved' },
  );

  // Empty, whitespace, null, undefined, mismatched, or padded targetPersona -> persona_unresolved.
  for (const badPersona of ['', '   ', null, undefined, 'reviewer', ' main ']) {
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: defaultBinding,
        role: 'main',
        targetPersona: badPersona,
      }),
      { ok: false, reason: 'persona_unresolved' },
      `expected persona_unresolved for ${String(badPersona)}`,
    );
  }

  // Missing binding, missing binding.personas, or empty binding.personas.main -> persona_unresolved.
  for (const badBinding of [
    undefined,
    null,
    {},
    { personas: {} },
    { personas: { main: '' } },
    { personas: { main: '   ' } },
  ]) {
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: badBinding,
        role: 'main',
        targetPersona: 'main',
      }),
      { ok: false, reason: 'persona_unresolved' },
    );
  }

  // Empty tool scope or disallowed-only tools -> empty_tool_scope.
  assert.deepEqual(
    resolveGithubEventDispatchPolicy(
      { binding: defaultBinding, role: 'main', targetPersona: 'main' },
      { resolveRoleTools: () => [] },
    ),
    { ok: false, reason: 'empty_tool_scope' },
  );
  assert.deepEqual(
    resolveGithubEventDispatchPolicy(
      { binding: defaultBinding, role: 'main', targetPersona: 'main' },
      { resolveRoleTools: () => ['github__github_pull_merge', 'exec'] },
    ),
    { ok: false, reason: 'empty_tool_scope' },
  );

  // Mixed read-only + disallowed tools filter down to read-only tools only.
  assert.deepEqual(
    resolveGithubEventDispatchPolicy(
      { binding: defaultBinding, role: 'main', targetPersona: 'main' },
      {
        resolveRoleTools: () => [
          'github__github_get_issue',
          'github__github_pull_merge',
          'github__github_get_issue',
          'exec',
          'github__github_status',
        ],
      },
    ),
    { ok: true, enforcedTools: ['github__github_get_issue', 'github__github_status'] },
  );
});

test('resolveGithubEventDispatchPolicy rejects inherited personas and non-object bindings while accepting own properties', () => {
  const roleCases = [
    ['main', 'main', 'main'],
    ['reviewer', 'reviewer', 'reviewer'],
    ['engineering', 'engineering', 'engineering'],
    ['dependency-steward', 'dependencySteward', 'dependency-steward'],
  ];

  // For each role, an inherited persona key is rejected while the same value as an own property is accepted.
  for (const [role, key, persona] of roleCases) {
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: baseBinding({ personas: Object.create({ [key]: persona }) }),
        role,
        targetPersona: persona,
      }),
      { ok: false, reason: 'persona_unresolved' },
      `expected inherited personas.${key} to fail closed for role ${role}`,
    );

    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: baseBinding({ personas: { [key]: persona } }),
        role,
        targetPersona: persona,
      }),
      { ok: true, enforcedTools: [...SPOKE_PERSONA_READ_ONLY_TOOLS[role]] },
      `expected own personas.${key} to be accepted for role ${role}`,
    );

    const nullProtoPersonas = Object.create(null);
    nullProtoPersonas[key] = persona;
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: baseBinding({ personas: nullProtoPersonas }),
        role,
        targetPersona: persona,
      }),
      { ok: true, enforcedTools: [...SPOKE_PERSONA_READ_ONLY_TOOLS[role]] },
      `expected null-prototype own personas.${key} to be accepted for role ${role}`,
    );
  }

  // A binding that inherits "personas" from its prototype is rejected for every role.
  const bindingWithInheritedPersonas = Object.assign(
    Object.create({
      personas: {
        main: 'main',
        reviewer: 'reviewer',
        engineering: 'engineering',
        dependencySteward: 'dependency-steward',
      },
    }),
    baseBinding(),
  );
  assert.equal(Object.hasOwn(bindingWithInheritedPersonas, 'personas'), false);
  for (const [role, , persona] of roleCases) {
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: bindingWithInheritedPersonas,
        role,
        targetPersona: persona,
      }),
      { ok: false, reason: 'persona_unresolved' },
      `expected inherited binding.personas to fail closed for role ${role}`,
    );
  }

  // Null, undefined, and non-object bindings (or non-object personas) fail closed without throwing.
  for (const badBinding of [
    null,
    undefined,
    42,
    'binding',
    true,
    [],
    { personas: null },
    { personas: [] },
    { personas: 'main' },
  ]) {
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: badBinding,
        role: 'main',
        targetPersona: 'main',
      }),
      { ok: false, reason: 'persona_unresolved' },
    );
  }

  // Bindings produced by parseSpokeRoutingBinding always carry own personas and own persona keys.
  const parsedBinding = parseGithubSpokeRoutingConfig({
    GITHUB_SPOKE_ROUTING_BINDINGS: [baseBinding()],
  }).bindings[0];
  assert.equal(Object.hasOwn(parsedBinding, 'personas'), true);
  for (const [role, key, persona] of roleCases) {
    assert.equal(Object.hasOwn(parsedBinding.personas, key), true);
    assert.deepEqual(
      resolveGithubEventDispatchPolicy({
        binding: parsedBinding,
        role,
        targetPersona: persona,
      }),
      { ok: true, enforcedTools: [...SPOKE_PERSONA_READ_ONLY_TOOLS[role]] },
    );
  }
});

test('router suppresses inherited persona policy_unresolved without calling directives.create', async () => {
  const parsedBinding = parseGithubSpokeRoutingConfig({
    GITHUB_SPOKE_ROUTING_BINDINGS: [baseBinding()],
  }).bindings[0];

  const inheritedPersonaKeyBinding = {
    ...parsedBinding,
    personas: Object.create({
      main: 'main',
      reviewer: 'reviewer',
      engineering: 'engineering',
      dependencySteward: 'dependency-steward',
    }),
  };

  const { personas: inheritedPersonasMap, ...parsedBindingWithoutPersonas } = parsedBinding;
  const bindingWithInheritedPersonas = Object.assign(
    Object.create({ personas: inheritedPersonasMap }),
    parsedBindingWithoutPersonas,
  );
  assert.equal(Object.hasOwn(bindingWithInheritedPersonas, 'personas'), false);

  const bindingCases = [
    { name: 'inherited persona key', binding: inheritedPersonaKeyBinding },
    { name: 'inherited personas property', binding: bindingWithInheritedPersonas },
  ];

  for (const dryRun of [true, false]) {
    for (let i = 0; i < bindingCases.length; i += 1) {
      const tc = bindingCases[i];
      let createCalls = 0;
      const directives = {
        async listByTicket() {
          return [];
        },
        async create() {
          createCalls += 1;
          throw new Error('directives.create must not be called for inherited personas');
        },
      };
      const store = new MemoryGithubSpokeRoutingStore();
      const router = new GithubSpokeRouter({
        config: { enabled: true, dryRun, bindings: [tc.binding] },
        store,
        github: makeFakeGithub(),
        directives,
      });

      const deliveryId = `d-pol-inherited-${i}-${dryRun ? 'dry' : 'live'}`;
      const res = await router.handleWebhook({
        event: 'issues',
        deliveryId,
        payload: {
          action: 'opened',
          installation: { id: INSTALL_ID },
          repository: { id: REPO_ID, full_name: REPO },
          sender: { login: 'human-reporter', type: 'User' },
          issue: { number: 800 + i },
        },
      });
      assert.equal(res.decision, 'suppressed', `${tc.name} (dryRun=${dryRun})`);
      assert.equal(
        res.suppressionReason,
        'policy_unresolved:persona_unresolved',
        `${tc.name} (dryRun=${dryRun})`,
      );
      assert.equal(res.targetPersona, '', `${tc.name} (dryRun=${dryRun})`);
      assert.deepEqual(res.enforcedTools, [], `${tc.name} (dryRun=${dryRun})`);
      assert.equal(createCalls, 0, `${tc.name} (dryRun=${dryRun})`);

      const stored = await store.getDelivery(deliveryId);
      assert.equal(stored?.decision, 'suppressed', `${tc.name} stored (dryRun=${dryRun})`);
      assert.equal(
        stored?.suppressionReason,
        'policy_unresolved:persona_unresolved',
        `${tc.name} stored reason (dryRun=${dryRun})`,
      );
    }
  }
});

test('buildSpokeRoutingDirective uses supplied enforcedTools and rejects empty or disallowed lists (Refs #54)', () => {
  const binding = {
    ...baseBinding({
      id: 'binding-axle-directive',
      installationId: 770054,
      repositoryId: 990054,
      repository: 'example-org/axle',
    }),
    repositoryLower: 'example-org/axle',
    personas: {
      main: 'main',
      reviewer: 'reviewer',
      engineering: 'engineering',
      dependencySteward: 'dependency-steward',
    },
  };
  const baseArgs = {
    binding,
    role: 'main',
    targetPersona: 'main',
    event: 'issues',
    action: 'opened',
    entityKind: 'issue',
    entityNumber: 54,
    deliveryId: 'd-directive-54',
  };

  const built = buildSpokeRoutingDirective({
    ...baseArgs,
    enforcedTools: ['github__github_get_issue'],
  });
  assert.deepEqual(built.enforcedTools, ['github__github_get_issue']);
  assert.deepEqual(built.params.tools, ['github__github_get_issue']);
  assert.match(built.params.message, /^AllowedTools: github__github_get_issue$/m);

  for (const badTools of [
    undefined,
    [],
    'github__github_get_issue',
    ['github__github_get_issue', 'github__github_pull_merge'],
    [''],
  ]) {
    assert.throws(
      () => buildSpokeRoutingDirective({ ...baseArgs, enforcedTools: badTools }),
      /enforcedTools|read-only/i,
    );
  }
});

test('router suppresses policy_unresolved:* before directive/slot in dry-run and live modes with 0 directives.create calls (Refs #54)', async () => {
  const axleRepo = 'example-org/axle';
  const axleInstallId = 770054;
  const axleRepoId = 990054;
  const axleBinding = baseBinding({
    id: 'binding-axle-54',
    installationId: axleInstallId,
    repositoryId: axleRepoId,
    repository: axleRepo,
  });

  const makePayload = (issueNumber) => ({
    action: 'opened',
    installation: { id: axleInstallId },
    repository: { id: axleRepoId, full_name: axleRepo },
    sender: { login: 'human-reporter', type: 'User' },
    issue: { number: issueNumber },
  });

  const cases = [
    {
      name: 'missing role',
      deliveryId: 'd-pol-missing-role',
      evalPatch: { decision: 'route', role: '', targetPersona: 'main' },
      expectedReason: 'policy_unresolved:role_unresolved',
    },
    {
      name: 'unknown role',
      deliveryId: 'd-pol-unknown-role',
      evalPatch: { decision: 'route', role: 'unknown-role', targetPersona: 'main' },
      expectedReason: 'policy_unresolved:role_unresolved',
    },
    {
      name: 'empty persona',
      deliveryId: 'd-pol-empty-persona',
      evalPatch: { decision: 'route', role: 'main', targetPersona: '' },
      expectedReason: 'policy_unresolved:persona_unresolved',
    },
    {
      name: 'mismatched persona',
      deliveryId: 'd-pol-mismatch-persona',
      evalPatch: { decision: 'route', role: 'main', targetPersona: 'reviewer' },
      expectedReason: 'policy_unresolved:persona_unresolved',
    },
    {
      name: 'empty tool scope',
      deliveryId: 'd-pol-empty-tools',
      resolveRoleTools: () => [],
      expectedReason: 'policy_unresolved:empty_tool_scope',
    },
    {
      name: 'disallowed-only tool scope',
      deliveryId: 'd-pol-disallowed-tools',
      resolveRoleTools: () => ['github__github_pull_merge'],
      expectedReason: 'policy_unresolved:empty_tool_scope',
    },
  ];

  for (const dryRun of [true, false]) {
    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i];
      let createCalls = 0;
      const directives = {
        async listByTicket() {
          return [];
        },
        async create() {
          createCalls += 1;
          throw new Error('directives.create must not be called for policy_unresolved');
        },
      };
      const store = new MemoryGithubSpokeRoutingStore();
      const router = new GithubSpokeRouter({
        config: { enabled: true, dryRun, bindings: [axleBinding] },
        store,
        github: makeFakeGithub(),
        directives,
      });
      if (tc.evalPatch) {
        const semKey = `main:issue:${axleRepoId}:${500 + i}:opened:t1`;
        router._evaluateIssueEvent = async () => ({ ...tc.evalPatch, semanticKey: semKey });
      }
      if (tc.resolveRoleTools) {
        router._resolveRoleTools = tc.resolveRoleTools;
      }

      const res = await router.handleWebhook({
        event: 'issues',
        deliveryId: `${tc.deliveryId}-${dryRun ? 'dry' : 'live'}`,
        payload: makePayload(500 + i),
      });
      assert.equal(res.decision, 'suppressed', `${tc.name} (dryRun=${dryRun})`);
      assert.equal(res.suppressionReason, tc.expectedReason, `${tc.name} (dryRun=${dryRun})`);
      assert.equal(res.targetPersona, '', `${tc.name} (dryRun=${dryRun})`);
      assert.deepEqual(res.enforcedTools, [], `${tc.name} (dryRun=${dryRun})`);
      assert.equal(createCalls, 0, `${tc.name} (dryRun=${dryRun})`);
    }
  }

  // Live mode: policy_unresolved suppression must not hold/persist the semantic slot,
  // so a subsequent delivery for the same semantic key with valid policy still routes.
  const sharedSemanticKey = `main:issue:${axleRepoId}:777:opened:same-ts`;
  const directives = makeFakeDirectives();
  const store = new MemoryGithubSpokeRoutingStore();
  const router = new GithubSpokeRouter({
    config: { enabled: true, dryRun: false, bindings: [axleBinding] },
    store,
    github: makeFakeGithub(),
    directives,
  });
  let firstCall = true;
  router._evaluateIssueEvent = async () => {
    if (firstCall) {
      firstCall = false;
      return {
        decision: 'route',
        role: 'main',
        targetPersona: 'reviewer',
        semanticKey: sharedSemanticKey,
      };
    }
    return {
      decision: 'route',
      role: 'main',
      targetPersona: 'main',
      semanticKey: sharedSemanticKey,
    };
  };

  const suppressed = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'd-pol-slot-1',
    payload: makePayload(777),
  });
  assert.equal(suppressed.decision, 'suppressed');
  assert.equal(suppressed.suppressionReason, 'policy_unresolved:persona_unresolved');
  assert.equal(directives.created.length, 0);

  const routed = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'd-pol-slot-2',
    payload: makePayload(777),
  });
  assert.equal(routed.decision, 'routed');
  assert.equal(routed.targetPersona, 'main');
  assert.equal(directives.created.length, 1);
});

test('defaults stay disabled/dry-run and dry-run or suppressed paths never call directives.create (Refs #54)', async () => {
  const defaultCfg = parseGithubSpokeRoutingConfig({});
  assert.equal(defaultCfg.enabled, false);
  assert.equal(defaultCfg.dryRun, true);

  const defaultRouter = new GithubSpokeRouter();
  assert.equal(defaultRouter.enabled, false);
  assert.equal(defaultRouter.dryRun, true);

  const axleRepo = 'example-org/axle';
  const axleInstallId = 770054;
  const axleRepoId = 990054;
  const axleBinding = baseBinding({
    id: 'binding-axle-safety',
    installationId: axleInstallId,
    repositoryId: axleRepoId,
    repository: axleRepo,
  });

  let createCalls = 0;
  const directives = {
    async listByTicket() {
      return [];
    },
    async create() {
      createCalls += 1;
      throw new Error('directives.create must never be called on dry-run or suppressed paths');
    },
  };

  const dryRouter = new GithubSpokeRouter({
    config: { enabled: true, dryRun: true, bindings: [axleBinding] },
    store: new MemoryGithubSpokeRoutingStore(),
    github: makeFakeGithub({
      async getIssue(_repo, number) {
        return {
          number,
          state: number === 902 ? 'closed' : 'open',
          pullRequest: false,
          author: 'human-reporter',
          labels: [],
          assignees: [],
          updatedAt: '2026-12-20T12:00:00Z',
        };
      },
    }),
    directives,
  });

  const dryRouted = await dryRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-safe-dry-1',
    payload: {
      action: 'opened',
      installation: { id: axleInstallId },
      repository: { id: axleRepoId, full_name: axleRepo },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 901 },
    },
  });
  assert.equal(dryRouted.decision, 'dry_run');

  const closedSuppressed = await dryRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-safe-suppressed-closed',
    payload: {
      action: 'opened',
      installation: { id: axleInstallId },
      repository: { id: axleRepoId, full_name: axleRepo },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 902 },
    },
  });
  assert.equal(closedSuppressed.decision, 'suppressed');
  assert.equal(closedSuppressed.suppressionReason, 'closed_item');

  const botSuppressed = await dryRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-safe-suppressed-bot',
    payload: {
      action: 'opened',
      installation: { id: axleInstallId },
      repository: { id: axleRepoId, full_name: axleRepo },
      sender: { login: 'axle-spoke[bot]', type: 'Bot' },
      issue: { number: 903 },
    },
  });
  assert.equal(botSuppressed.decision, 'suppressed');
  assert.equal(botSuppressed.suppressionReason, 'actor_loop');

  dryRouter._resolveRoleTools = () => [];
  const policySuppressed = await dryRouter.handleWebhook({
    event: 'issues',
    deliveryId: 'd-safe-suppressed-policy',
    payload: {
      action: 'opened',
      installation: { id: axleInstallId },
      repository: { id: axleRepoId, full_name: axleRepo },
      sender: { login: 'human-reporter', type: 'User' },
      issue: { number: 904 },
    },
  });
  assert.equal(policySuppressed.decision, 'suppressed');
  assert.equal(policySuppressed.suppressionReason, 'policy_unresolved:empty_tool_scope');

  assert.equal(createCalls, 0);
});

test('evaluateTurnProof rejects bare strings and unconfirmed objects while keeping confirmed results verified (Refs #54)', () => {
  const mainTools = [...SPOKE_PERSONA_READ_ONLY_TOOLS.main];

  // Bare string allowed tool in toolCalls and toolsUsed -> completed_no_tool_proof.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: ['github__github_get_issue'] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolsUsed: ['github__github_get_issue'] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );

  // Bare string disallowed tool -> still rejected and surfaced in disallowedTools.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: ['github__github_pull_merge'] },
    }),
    {
      status: 'rejected',
      toolCount: 0,
      tools: [],
      disallowedTools: ['github__github_pull_merge'],
    },
  );

  // Object without ok, failed, or phases -> completed_no_tool_proof.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue' }] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', count: 2 }] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );

  // Disallowed object without ok, failed, or phases -> rejected.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_pull_merge' }] },
    }),
    {
      status: 'rejected',
      toolCount: 0,
      tools: [],
      disallowedTools: ['github__github_pull_merge'],
    },
  );

  // Confirmed ok: true -> verified_tool_backed.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', ok: true }] },
    }),
    { status: 'verified_tool_backed', toolCount: 1, tools: ['github__github_get_issue'] },
  );

  // Confirmed phases with ok: true -> verified_tool_backed.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: {
        toolCalls: [{ name: 'github__github_get_issue', phases: ['start', 'result'], ok: true }],
      },
    }),
    { status: 'verified_tool_backed', toolCount: 1, tools: ['github__github_get_issue'] },
  );

  // Unconfirmed phases without ok -> completed_no_tool_proof.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', phases: ['start'] }] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', phases: ['start', 'result'] }] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );

  // failed field handling unchanged.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', count: 2, failed: 1 }] },
    }),
    { status: 'verified_tool_backed', toolCount: 1, tools: ['github__github_get_issue'] },
  );
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', count: 1, failed: 1 }] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );

  // ok: false -> completed_no_tool_proof.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: { toolCalls: [{ name: 'github__github_get_issue', ok: false }] },
    }),
    { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
  );

  // Mixed bare string + confirmed entry -> only confirmed entry counts.
  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: {
        toolCalls: ['github__github_status', { name: 'github__github_get_issue', ok: true }],
      },
    }),
    { status: 'verified_tool_backed', toolCount: 1, tools: ['github__github_get_issue'] },
  );
});

test('evaluateTurnProof fails closed on malformed counters while rejecting disallowed tools and keeping valid controls verified', () => {
  const mainTools = [...SPOKE_PERSONA_READ_ONLY_TOOLS.main];
  const allowed = 'github__github_get_issue';
  const disallowed = 'github__github_pull_merge';

  const malformedCases = [
    ['negative failed (-1)', { name: allowed, count: 1, failed: -1 }],
    ['negative fractional failed (-0.5)', { name: allowed, count: 1, failed: -0.5 }],
    ['fractional failed', { name: allowed, count: 2, failed: 0.5 }],
    ['failed > count', { name: allowed, count: 2, failed: 3 }],
    ['failed > implicit count', { name: allowed, failed: 2 }],
    ['NaN failed', { name: allowed, count: 2, failed: Number.NaN }],
    ['Infinity failed', { name: allowed, count: 2, failed: Number.POSITIVE_INFINITY }],
    ['-Infinity failed', { name: allowed, count: 2, failed: Number.NEGATIVE_INFINITY }],
    ['negative failed alongside ok: true', { name: allowed, count: 1, failed: -1, ok: true }],
    ['null failed alongside ok: true', { name: allowed, count: 1, failed: null, ok: true }],
    ['numeric ok > count', { name: allowed, count: 1, ok: 2 }],
    ['numeric ok > implicit count', { name: allowed, ok: 2 }],
    ['negative numeric ok', { name: allowed, count: 2, ok: -1 }],
    ['fractional ok', { name: allowed, count: 2, ok: 1.5 }],
    ['NaN ok', { name: allowed, count: 2, ok: Number.NaN }],
    ['count 0', { name: allowed, count: 0, ok: true }],
    ['count -1', { name: allowed, count: -1, ok: true }],
    ['count 1.5', { name: allowed, count: 1.5, ok: true }],
    ['string count', { name: allowed, count: '2', ok: true }],
    ['null count', { name: allowed, count: null, ok: true }],
    ['null ok with failed: 0', { name: allowed, count: 2, ok: null, failed: 0 }],
    ['string ok with failed: 0', { name: allowed, count: 2, ok: 'true', failed: 0 }],
    ['contradictory ok: true with failed: 2', { name: allowed, count: 2, failed: 2, ok: true }],
    ['contradictory ok + failed > count', { name: allowed, count: 2, failed: 1, ok: 2 }],
    ['count above int4 max', { name: allowed, count: 2147483648, ok: true }],
  ];
  for (const [label, entry] of malformedCases) {
    assert.deepEqual(
      evaluateTurnProof({
        directiveStatus: 'done',
        enforcedTools: mainTools,
        result: { toolCalls: [entry] },
      }),
      { status: 'completed_no_tool_proof', toolCount: 0, tools: [] },
      label,
    );
  }

  for (const [label, entry] of [
    ['disallowed with negative failed', { name: disallowed, count: 1, failed: -1 }],
    ['disallowed with malformed count', { name: disallowed, count: 0, ok: true }],
    [
      'disallowed with non-boolean/non-number ok',
      { name: disallowed, count: '2', ok: null, failed: 0 },
    ],
  ]) {
    assert.deepEqual(
      evaluateTurnProof({
        directiveStatus: 'done',
        enforcedTools: mainTools,
        result: { toolCalls: [entry] },
      }),
      {
        status: 'rejected',
        toolCount: 0,
        tools: [],
        disallowedTools: [disallowed],
      },
      label,
    );
  }

  const validControls = [
    ['count: 2, failed: 0', { name: allowed, count: 2, failed: 0 }, 2],
    ['count: 2, failed: 1', { name: allowed, count: 2, failed: 1 }, 1],
    ['count: 2, ok: 2', { name: allowed, count: 2, ok: 2 }, 2],
    ['count: 2, failed: 0, ok: true', { name: allowed, count: 2, failed: 0, ok: true }, 2],
    ['count: 2, failed: 1, ok: 1', { name: allowed, count: 2, failed: 1, ok: 1 }, 1],
    ['ok: true', { name: allowed, ok: true }, 1],
    [
      'sidecar shape with phases and reply',
      { name: allowed, phases: ['start', 'result'], ok: true, reply: 'checked' },
      1,
    ],
  ];
  for (const [label, entry, expectedToolCount] of validControls) {
    assert.deepEqual(
      evaluateTurnProof({
        directiveStatus: 'done',
        enforcedTools: mainTools,
        result: { toolCalls: [entry] },
      }),
      { status: 'verified_tool_backed', toolCount: expectedToolCount, tools: [allowed] },
      label,
    );
  }

  assert.deepEqual(
    evaluateTurnProof({
      directiveStatus: 'done',
      enforcedTools: mainTools,
      result: {
        toolCalls: [
          { name: allowed, count: 2147483647, ok: true },
          { name: 'github__github_status', count: 2147483647, ok: true },
        ],
      },
    }),
    {
      status: 'verified_tool_backed',
      toolCount: 2147483647,
      tools: [allowed, 'github__github_status'],
    },
    'accumulated verifiedToolCount saturates at int4 max',
  );
});
