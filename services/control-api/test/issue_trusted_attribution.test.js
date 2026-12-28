// Issue #1595: repos_issue_create and repos_issue_comment must derive attribution
// strictly from the verified server-side principal/session context, never from
// caller-supplied audit strings, display names, or spoofed human identities.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, sha256Hex } from '../src/auth.js';
import { Repos } from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const HUB_TOKEN = 'h'.repeat(40);
const MCP_GITHUB_TOKEN = 'm'.repeat(40);
const SPOOF_AUDIT = 'Hub agent (Spoofed) for Victim Operator';
const VICTIM_EMAIL = 'victim@example.com';
const REAL_EMAIL = 'real-operator@example.com';

class MockGitHub {
  constructor() {
    this.calls = [];
  }
  async ensureIssueLabel(repo, label) {
    this.calls.push({ name: 'ensureIssueLabel', repo, label });
  }
  async createIssue(repo, input) {
    this.calls.push({ name: 'createIssue', repo, ...input });
    return {
      number: 1595,
      url: `https://github.com/${repo}/issues/1595`,
      state: 'open',
      labels: input.labels,
    };
  }
  async getIssue(repo, number) {
    this.calls.push({ name: 'getIssue', repo, number: Number(number) });
    return {
      number: Number(number),
      title: 'issue',
      body: 'body',
      state: 'open',
      pullRequest: false,
      labels: ['bug', 'from:hub'],
    };
  }
  async createIssueComment(repo, number, body) {
    this.calls.push({ name: 'createIssueComment', repo, number: Number(number), body });
    return { id: 42, url: `https://github.com/${repo}/issues/${number}#issuecomment-42` };
  }
}

function makeRepos(extra = {}) {
  const github = extra.github || new MockGitHub();
  const audit = extra.audit || new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'brightwire-ai',
      allowlist: ['axle'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      issueCommentCallers: ['hub'],
      ...extra.config,
    },
  });
  return { repos, github, audit };
}

async function startTestServer() {
  const { repos, github, audit } = makeRepos();
  const agent = mintHubAgentToken('ops');
  const rows = {
    [sha256Hex(agent.token)]: {
      id: 'tok-ops',
      slug: 'hub',
      kind: 'hub-agent',
      role: 'admin',
      persona: 'ops',
      scopes: scopesForRole('admin'),
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpGithubToken: MCP_GITHUB_TOKEN,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        hubSlug: 'hub',
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, agent, github, audit, repos };
}

test('hub-agent HTTP create and coordination comment ignore spoofed x-axle-hub-agent-audit and body.audit', async () => {
  const { server, base, agent, github, audit } = await startTestServer();
  try {
    // 1. repos_issue_create with spoofed header
    const createRes = await fetch(`${base}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': SPOOF_AUDIT,
      },
      body: JSON.stringify({
        title: 'Attribution test',
        body: 'Should not trust caller audit header',
        labels: ['bug'],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.audit, 'Hub agent (ops)');
    const ghIssue = github.calls.find((c) => c.name === 'createIssue');
    assert.equal(ghIssue.body.includes('Spoofed'), false);
    assert.equal(ghIssue.body.includes('Victim Operator'), false);
    assert.match(ghIssue.body, /— Hub agent \(ops\), via Axle MCP/);
    const createAudit = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
    assert.equal(createAudit.actor, 'hub-agent:ops');
    assert.equal(createAudit.data.audit, 'Hub agent (ops)');
    assert.equal(createAudit.data.for, 'hub-agent:ops');
    assert.equal(createAudit.data.attributionSource, 'principal');

    // 2. repos_issue_comment with spoofed body.audit
    const commentRes = await fetch(`${base}/api/repos/axle/issues/1595/coordination`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        body: 'Status update',
        audit: SPOOF_AUDIT,
      }),
    });
    assert.equal(commentRes.status, 201);
    const commented = await commentRes.json();
    assert.equal(commented.audit, 'Hub agent (ops)');
    const ghComment = github.calls.find((c) => c.name === 'createIssueComment');
    assert.equal(ghComment.body.includes('Spoofed'), false);
    assert.equal(ghComment.body.includes('Victim Operator'), false);
    assert.match(ghComment.body, /— Hub agent \(ops\), via Axle MCP/);
    const commentAudit = audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1);
    assert.equal(commentAudit.actor, 'hub-agent:ops');
    assert.equal(commentAudit.data.audit, 'Hub agent (ops)');
    assert.equal(commentAudit.data.for, 'hub-agent:ops');
    assert.equal(commentAudit.data.attributionSource, 'principal');
  } finally {
    server.close();
  }
});

test('mcp-github HTTP create and coordination comment ignore arbitrary caller audit header', async () => {
  const { server, base, github, audit } = await startTestServer();
  try {
    const createRes = await fetch(`${base}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_GITHUB_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'hub',
        'x-axle-persona': 'triage',
        'x-axle-hub-agent-audit': 'Forged operator <victim@example.com>',
      },
      body: JSON.stringify({ title: 'MCP test', body: 'Details' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.audit, 'mcp-github (hub/triage)');
    const ghIssue = github.calls.find((c) => c.name === 'createIssue');
    assert.equal(ghIssue.body.includes('Forged'), false);
    assert.equal(ghIssue.body.includes('victim@example.com'), false);
    assert.match(ghIssue.body, /— mcp-github \(hub\/triage\), via Axle MCP/);
    const createAudit = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
    assert.equal(createAudit.data.audit, 'mcp-github (hub/triage)');
    assert.equal(createAudit.data.for, 'hub/triage');
    assert.equal(createAudit.data.attributionSource, 'principal');

    const commentRes = await fetch(`${base}/api/repos/axle/issues/1595/coordination`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_GITHUB_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'hub',
        'x-axle-persona': 'triage',
        'x-axle-hub-agent-audit': SPOOF_AUDIT,
      },
      body: JSON.stringify({ body: 'Status update' }),
    });
    assert.equal(commentRes.status, 201);
    const commented = await commentRes.json();
    assert.equal(commented.audit, 'mcp-github (hub/triage)');
    const ghComment = github.calls.find((c) => c.name === 'createIssueComment');
    assert.equal(ghComment.body.includes('Spoofed'), false);
    assert.match(ghComment.body, /— mcp-github \(hub\/triage\), via Axle MCP/);
  } finally {
    server.close();
  }
});

test('hub token HTTP create and coordination comment ignore spoofed audit header without fabricating an operator', async () => {
  const { server, base, github, audit } = await startTestServer();
  try {
    const createRes = await fetch(`${base}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${HUB_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': SPOOF_AUDIT,
      },
      body: JSON.stringify({ title: 'Hub token test', body: 'Automated run' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.audit, 'hub');
    const ghIssue = github.calls.find((c) => c.name === 'createIssue');
    assert.equal(ghIssue.body.includes('Spoofed'), false);
    assert.equal(ghIssue.body.includes('Victim Operator'), false);
    assert.match(ghIssue.body, /— hub, via Axle MCP/);
    const createAudit = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
    assert.equal(createAudit.data.audit, 'hub');
    assert.equal(createAudit.data.for, null);
    assert.equal(createAudit.data.attributionSource, 'principal');

    const commentRes = await fetch(`${base}/api/repos/axle/issues/1595/coordination`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${HUB_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': SPOOF_AUDIT,
      },
      body: JSON.stringify({ body: 'Scheduled note' }),
    });
    assert.equal(commentRes.status, 201);
    const commented = await commentRes.json();
    assert.equal(commented.audit, 'hub');
    const ghComment = github.calls.find((c) => c.name === 'createIssueComment');
    assert.equal(ghComment.body.includes('Spoofed'), false);
    assert.match(ghComment.body, /— hub, via Axle MCP/);
  } finally {
    server.close();
  }
});

test('direct Repos.createIssue and Repos.issueComment fail closed on missing actor or human mismatch, strip spoofed fields, and keep trusted assistant origin', async () => {
  const { repos, github, audit } = makeRepos();

  // Missing actor fails closed before any GitHub call.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 'No actor',
        body: 'Should fail closed',
        actor: '',
        audit: { audit: SPOOF_AUDIT, for: 'Victim Operator' },
      }),
    (err) => err.status === 403 && /trusted originating principal/i.test(err.message),
  );
  await assert.rejects(
    () =>
      repos.issueComment({
        repo: 'axle',
        number: 1595,
        body: 'Should fail closed',
        actor: '',
        audit: { audit: SPOOF_AUDIT, for: 'Victim Operator' },
      }),
    (err) => err.status === 403 && /trusted originating principal/i.test(err.message),
  );
  assert.equal(github.calls.length, 0);

  // Human principal mismatch fails closed before any GitHub call.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 'Mismatch',
        body: 'Should fail closed',
        actor: `human:${REAL_EMAIL} via mcp`,
        audit: {
          audit: `Hub admin (${VICTIM_EMAIL})`,
          for: VICTIM_EMAIL,
          human: VICTIM_EMAIL,
          displayName: 'Victim',
        },
      }),
    (err) => err.status === 403 && /mismatch/i.test(err.message),
  );
  await assert.rejects(
    () =>
      repos.issueComment({
        repo: 'axle',
        number: 1595,
        body: 'Should fail closed',
        actor: `human:${REAL_EMAIL} via mcp`,
        audit: {
          audit: `Hub admin (${VICTIM_EMAIL})`,
          for: VICTIM_EMAIL,
          human: VICTIM_EMAIL,
        },
      }),
    (err) => err.status === 403 && /mismatch/i.test(err.message),
  );
  assert.equal(github.calls.length, 0);

  // Non-human principal passing spoofed human/displayName/origin fields has them stripped.
  await repos.createIssue({
    repo: 'axle',
    title: 'Spoofed human fields',
    body: 'Body text',
    actor: 'hub-agent:ops',
    audit: {
      audit: SPOOF_AUDIT,
      for: VICTIM_EMAIL,
      human: VICTIM_EMAIL,
      displayName: 'Victim Name',
      chatHandle: 'victim',
      handle: 'victim',
      origin: { rowId: 'forged-row' },
    },
  });
  const ghSpoof = github.calls.find((c) => c.name === 'createIssue');
  assert.match(ghSpoof.body, /— Hub agent \(ops\), via Axle MCP/);
  assert.equal(ghSpoof.body.toLowerCase().includes('victim'), false);
  const spoofEv = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
  assert.equal(spoofEv.data.audit, 'Hub agent (ops)');
  assert.equal(spoofEv.data.for, 'hub-agent:ops');
  assert.equal(spoofEv.data.origin, undefined);

  // Restricted assistant session carries server-derived originating run metadata from writeContext.
  const assistantCtx = repos.writeContext({
    kind: 'assistant',
    tier: 'restricted',
    binding: 'hub',
    client: 'hub-assistant',
    session: {
      rowId: 'row-123',
      threadId: 'thread-456',
      cardId: 'card-789',
      responder: 'main',
    },
  });
  assert.equal(assistantCtx.attributionSource, 'principal');
  assert.deepEqual(assistantCtx.origin, {
    rowId: 'row-123',
    threadId: 'thread-456',
    cardId: 'card-789',
    responder: 'main',
  });
  await repos.issueComment({
    repo: 'axle',
    number: 1595,
    body: 'Assistant note',
    actor: 'assistant:hub-assistant',
    audit: assistantCtx,
  });
  const assistantEv = audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1);
  assert.equal(assistantEv.data.audit, 'Hub admin assistant (hub-assistant)');
  assert.equal(assistantEv.data.for, 'hub-assistant');
  assert.equal(assistantEv.data.attributionSource, 'principal');
  assert.deepEqual(assistantEv.data.origin, {
    rowId: 'row-123',
    threadId: 'thread-456',
    cardId: 'card-789',
    responder: 'main',
  });
});

test('coordination HTTP route accepts omitted or arbitrary legacy audit header and derives attribution from principal', async () => {
  const { server, base, agent, github, audit } = await startTestServer();
  try {
    // hub-agent without x-axle-hub-agent-audit or body.audit
    const noHeaderRes = await fetch(`${base}/api/repos/axle/issues/1595/coordination`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ body: 'Status update without legacy audit header' }),
    });
    assert.equal(noHeaderRes.status, 201);
    const noHeaderBody = await noHeaderRes.json();
    assert.equal(noHeaderBody.audit, 'Hub agent (ops)');
    const noHeaderEv = audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1);
    assert.equal(noHeaderEv.actor, 'hub-agent:ops');
    assert.equal(noHeaderEv.data.audit, 'Hub agent (ops)');
    assert.equal(noHeaderEv.data.for, 'hub-agent:ops');
    assert.equal(noHeaderEv.data.attributionSource, 'principal');

    // hub-agent with arbitrary non-legacy body.audit
    const freeformRes = await fetch(`${base}/api/repos/axle/issues/1595/coordination`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ body: 'Status update with freeform audit', audit: 'legacy-note' }),
    });
    assert.equal(freeformRes.status, 201);
    const freeformBody = await freeformRes.json();
    assert.equal(freeformBody.audit, 'Hub agent (ops)');
    const freeformComment = github.calls.filter((c) => c.name === 'createIssueComment').at(-1);
    assert.equal(freeformComment.body.includes('legacy-note'), false);
    assert.match(freeformComment.body, /— Hub agent \(ops\), via Axle MCP/);

    // hub token with arbitrary non-legacy audit header
    const hubRes = await fetch(`${base}/api/repos/axle/issues/1595/coordination`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${HUB_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': 'legacy-note',
      },
      body: JSON.stringify({ body: 'Automated note with freeform audit' }),
    });
    assert.equal(hubRes.status, 201);
    const hubBody = await hubRes.json();
    assert.equal(hubBody.audit, 'hub');
    const hubComment = github.calls.filter((c) => c.name === 'createIssueComment').at(-1);
    assert.equal(hubComment.body.includes('legacy-note'), false);
    assert.match(hubComment.body, /— hub, via Axle MCP/);
  } finally {
    server.close();
  }
});

test('direct Repos.issueCoordination derives attribution from principal when audit is omitted and fails closed for tenant principals', async () => {
  const { repos, github, audit } = makeRepos();

  // Tenant principal fails closed before any GitHub call.
  await assert.rejects(
    () =>
      repos.issueCoordination({
        repo: 'axle',
        number: 1595,
        body: 'Blocked tenant comment',
        actor: 'hub-agent:ops',
        principal: { kind: 'tenant', slug: 'acme' },
      }),
    (err) => err.status === 403 && /spoke agents and tenant tokens/i.test(err.message),
  );
  assert.equal(github.calls.length, 0);

  // hub-agent derives attribution without legacy audit line.
  const agentOut = await repos.issueCoordination({
    repo: 'axle',
    number: 1595,
    body: 'Agent note',
    actor: 'hub-agent:ops',
    principal: { kind: 'hub-agent', persona: 'ops', binding: 'hub', slug: 'hub' },
  });
  assert.equal(agentOut.audit, 'Hub agent (ops)');
  const agentEv = audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1);
  assert.equal(agentEv.data.audit, 'Hub agent (ops)');
  assert.equal(agentEv.data.for, 'hub-agent:ops');
  assert.equal(agentEv.data.attributionSource, 'principal');

  // Restricted assistant principal preserves server-derived origin metadata.
  await repos.issueCoordination({
    repo: 'axle',
    number: 1595,
    body: 'Assistant note via principal',
    actor: 'assistant:hub-assistant',
    principal: {
      kind: 'assistant',
      tier: 'restricted',
      binding: 'hub',
      client: 'hub-assistant',
      session: {
        rowId: 'row-coord-1',
        threadId: 'thread-coord-2',
        cardId: 'card-coord-3',
        responder: 'main',
      },
    },
  });
  const assistantEv = audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1);
  assert.equal(assistantEv.data.audit, 'Hub admin assistant (hub-assistant)');
  assert.equal(assistantEv.data.for, 'hub-assistant');
  assert.equal(assistantEv.data.attributionSource, 'principal');
  assert.deepEqual(assistantEv.data.origin, {
    rowId: 'row-coord-1',
    threadId: 'thread-coord-2',
    cardId: 'card-coord-3',
    responder: 'main',
  });

  // Hub-admin human preserves safe public handle without exposing email in the GitHub footer.
  await repos.issueCoordination({
    repo: 'axle',
    number: 1595,
    body: 'Human note via principal',
    actor: `human:${REAL_EMAIL} via mcp`,
    principal: {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: REAL_EMAIL,
      displayName: 'Alex Operator',
    },
  });
  const humanComment = github.calls.filter((c) => c.name === 'createIssueComment').at(-1);
  assert.equal(humanComment.body.includes(REAL_EMAIL), false);
  assert.match(humanComment.body, /Alex Operator/);
  const humanEv = audit.events.filter((e) => e.data?.op === 'issue-comment').at(-1);
  assert.equal(humanEv.data.audit, `Hub admin (${REAL_EMAIL})`);
  assert.equal(humanEv.data.for, REAL_EMAIL);
  assert.equal(humanEv.data.attributionSource, 'principal');
});

test('createIssue HTTP route accepts omitted or arbitrary legacy audit header and derives attribution from principal', async () => {
  const { server, base, agent, github, audit } = await startTestServer();
  try {
    // hub-agent without x-axle-hub-agent-audit or body.audit
    const noHeaderRes = await fetch(`${base}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Issue without legacy audit header',
        body: 'Created without audit header',
      }),
    });
    assert.equal(noHeaderRes.status, 201);
    const noHeaderBody = await noHeaderRes.json();
    assert.equal(noHeaderBody.audit, 'Hub agent (ops)');
    const noHeaderIssue = github.calls.filter((c) => c.name === 'createIssue').at(-1);
    assert.match(noHeaderIssue.body, /— Hub agent \(ops\), via Axle MCP/);
    const noHeaderEv = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
    assert.equal(noHeaderEv.actor, 'hub-agent:ops');
    assert.equal(noHeaderEv.data.audit, 'Hub agent (ops)');
    assert.equal(noHeaderEv.data.for, 'hub-agent:ops');
    assert.equal(noHeaderEv.data.attributionSource, 'principal');

    // hub-agent with arbitrary non-legacy body.audit
    const freeformRes = await fetch(`${base}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Issue with freeform audit',
        body: 'Issue body text',
        audit: 'legacy-note',
      }),
    });
    assert.equal(freeformRes.status, 201);
    const freeformBody = await freeformRes.json();
    assert.equal(freeformBody.audit, 'Hub agent (ops)');
    const freeformIssue = github.calls.filter((c) => c.name === 'createIssue').at(-1);
    assert.equal(freeformIssue.body.includes('legacy-note'), false);
    assert.match(freeformIssue.body, /— Hub agent \(ops\), via Axle MCP/);

    // hub token with arbitrary non-legacy audit header
    const hubRes = await fetch(`${base}/api/repos/axle/issues`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${HUB_TOKEN}`,
        'content-type': 'application/json',
        'x-axle-hub-agent-audit': 'legacy-note',
      },
      body: JSON.stringify({
        title: 'Automated issue with freeform audit',
        body: 'Created by hub token',
      }),
    });
    assert.equal(hubRes.status, 201);
    const hubBody = await hubRes.json();
    assert.equal(hubBody.audit, 'hub');
    const hubIssue = github.calls.filter((c) => c.name === 'createIssue').at(-1);
    assert.equal(hubIssue.body.includes('legacy-note'), false);
    assert.match(hubIssue.body, /— hub, via Axle MCP/);
  } finally {
    server.close();
  }
});

test('direct Repos.createIssue derives attribution from principal when audit is omitted and fails closed for tenant and runner principals', async () => {
  const { repos, github, audit } = makeRepos();

  // Tenant principal fails closed before any GitHub call.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 'Blocked tenant issue',
        body: 'Should fail closed',
        actor: 'hub-agent:ops',
        principal: { kind: 'tenant', slug: 'acme' },
      }),
    (err) => err.status === 403 && /spoke agents and tenant tokens/i.test(err.message),
  );

  // Runner principal fails closed before any GitHub call.
  await assert.rejects(
    () =>
      repos.createIssue({
        repo: 'axle',
        title: 'Blocked runner issue',
        body: 'Should fail closed',
        actor: 'hub-agent:ops',
        principal: { kind: 'runner', slug: 'acme' },
      }),
    (err) => err.status === 403 && /spoke agents and tenant tokens/i.test(err.message),
  );
  assert.equal(github.calls.length, 0);

  // hub-agent derives attribution without legacy audit line.
  const agentOut = await repos.createIssue({
    repo: 'axle',
    title: 'Agent issue',
    body: 'Agent note',
    actor: 'hub-agent:ops',
    principal: { kind: 'hub-agent', persona: 'ops', binding: 'hub', slug: 'hub' },
  });
  assert.equal(agentOut.audit, 'Hub agent (ops)');
  const agentEv = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
  assert.equal(agentEv.data.audit, 'Hub agent (ops)');
  assert.equal(agentEv.data.for, 'hub-agent:ops');
  assert.equal(agentEv.data.attributionSource, 'principal');

  // Restricted assistant principal preserves server-derived origin metadata.
  await repos.createIssue({
    repo: 'axle',
    title: 'Assistant issue',
    body: 'Assistant note via principal',
    actor: 'assistant:hub-assistant',
    principal: {
      kind: 'assistant',
      tier: 'restricted',
      binding: 'hub',
      client: 'hub-assistant',
      session: {
        rowId: 'row-create-1',
        threadId: 'thread-create-2',
        cardId: 'card-create-3',
        responder: 'main',
      },
    },
  });
  const assistantEv = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
  assert.equal(assistantEv.data.audit, 'Hub admin assistant (hub-assistant)');
  assert.equal(assistantEv.data.for, 'hub-assistant');
  assert.equal(assistantEv.data.attributionSource, 'principal');
  assert.deepEqual(assistantEv.data.origin, {
    rowId: 'row-create-1',
    threadId: 'thread-create-2',
    cardId: 'card-create-3',
    responder: 'main',
  });

  // Hub-admin human preserves safe public handle without exposing email in the GitHub footer.
  await repos.createIssue({
    repo: 'axle',
    title: 'Human issue',
    body: 'Human note via principal',
    actor: `human:${REAL_EMAIL} via mcp`,
    principal: {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: REAL_EMAIL,
      displayName: 'Alex Operator',
    },
  });
  const humanIssue = github.calls.filter((c) => c.name === 'createIssue').at(-1);
  assert.equal(humanIssue.body.includes(REAL_EMAIL), false);
  assert.match(humanIssue.body, /Alex Operator/);
  const humanEv = audit.events.filter((e) => e.data?.op === 'issue-create').at(-1);
  assert.equal(humanEv.data.audit, `Hub admin (${REAL_EMAIL})`);
  assert.equal(humanEv.data.for, REAL_EMAIL);
  assert.equal(humanEv.data.attributionSource, 'principal');
});
