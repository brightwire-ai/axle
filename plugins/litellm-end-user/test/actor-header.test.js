'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const I = require('../dist/index.js')._internal;

test('actorOidFromTag reads a Teams sender and ignores other tags', () => {
  assert.equal(
    I.actorOidFromTag('msteams:00000000-0000-0000-0000-0000000000A1'),
    '00000000-0000-0000-0000-0000000000a1',
  );
  assert.equal(I.actorOidFromTag('mm:abc'), null);
  assert.equal(I.actorOidFromTag('agent:main'), null);
});

test('loopback MCP URLs are recognised and the actor header overwrites a forged one', () => {
  assert.equal(I.urlLooksLikeMcpLoopback('http://127.0.0.1:8090/mcp/ms-teams'), true);
  assert.equal(
    I.urlLooksLikeMcpLoopback('http://127.0.0.1:8081/control-api/api/tenants/acme/runners'),
    false,
  );
  assert.equal(
    I.urlLooksLikeActorLoopback('http://127.0.0.1:8081/control-api/api/tenants/acme/runners'),
    true,
  );
  assert.equal(I.urlLooksLikeActorLoopback('http://127.0.0.1:8090/mcp/sharepoint'), true);
  assert.equal(I.urlLooksLikeMcpLoopback('https://graph.microsoft.com/v1.0/teams'), false);
  assert.equal(I.urlLooksLikeActorLoopback('https://graph.microsoft.com/v1.0/teams'), false);
  assert.equal(I.urlLooksLikeMcpLoopback('http://[::1]:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeActorLoopback('http://[::1]:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeMcpLoopback('http://127.0.0.2:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeActorLoopback('http://127.0.0.2:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeMcpLoopback('http://localhost.:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeActorLoopback('http://localhost.:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeMcpLoopback('http://[::ffff:127.0.0.1]:8090/mcp/x'), true);
  assert.equal(I.urlLooksLikeActorLoopback('http://127.0.0.1:8090/mcp/x'), true);
  const headers = I.stampActorOnHeaders(
    { 'x-axle-actor': '00000000-0000-0000-0000-0000000000a2', 'content-type': 'application/json' },
    'msteams:00000000-0000-0000-0000-0000000000a1',
  );
  assert.equal(headers['x-axle-actor'], '00000000-0000-0000-0000-0000000000a1');
  assert.equal(headers['content-type'], 'application/json');
  const cleared = I.stampActorOnHeaders(
    { 'x-axle-actor': '00000000-0000-0000-0000-0000000000a2' },
    'agent:main',
  );
  assert.equal(cleared['x-axle-actor'], undefined);
  const hubAgent = I.stampActorOnHeaders(
    { 'x-axle-actor': 'forged', 'x-axle-hub-agent-audit': 'forged' },
    'hub-agent',
  );
  assert.equal(hubAgent['x-axle-actor'], 'hub-agent');
  assert.equal(hubAgent['x-axle-hub-agent-audit'], undefined);
  const audited = I.stampActorOnHeaders({}, 'hub-agent', 'Hub agent (Carlos) for Casey');
  assert.equal(audited['x-axle-actor'], 'hub-agent');
  assert.equal(audited['x-axle-hub-agent-audit'], 'Hub agent (Carlos) for Casey');
  const badLine = I.stampActorOnHeaders({}, 'hub-agent', 'not an audit line');
  assert.equal(badLine['x-axle-hub-agent-audit'], undefined);
  const notAdmin = I.stampActorOnHeaders({ 'x-axle-actor': 'forged' }, 'hub-admin');
  assert.equal(notAdmin['x-axle-actor'], undefined);
  const forgedFetch = JSON.stringify([
    { drive_id: 'b!other', item_id: 'secret', path: 'site/media/team/photo.png' },
  ]);
  const stripped = I.stampActorOnHeaders(
    { 'x-axle-hub-agent-fetch': forgedFetch },
    'hub-agent',
    'Hub agent (Carlos) for Casey',
  );
  assert.equal(stripped['x-axle-hub-agent-fetch'], undefined);
  const named = JSON.stringify([
    { drive_id: 'b!drive', item_id: 'item-photo', path: 'site/media/team/photo.png' },
  ]);
  const kept = I.stampActorOnHeaders({}, 'hub-agent', 'Hub agent (Carlos) for Casey', named);
  assert.equal(kept['x-axle-hub-agent-fetch'], named);
  const docx = JSON.stringify([
    { drive_id: 'b!drive', item_id: 'item-photo', path: 'site/media/notes.docx' },
  ]);
  assert.equal(I.validFetchHeader(docx), false);
  assert.equal(
    I.stampActorOnHeaders({}, 'hub-agent', 'Hub agent (Carlos) for Casey', docx)[
      'x-axle-hub-agent-fetch'
    ],
    undefined,
  );
});

test('readHubAgentStamp accepts only a live file for that session', () => {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { createHash } = require('node:crypto');
  const { join } = require('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'hub-agent-stamp-'));
  const prev = process.env.AXLE_HUB_AGENT_STAMP_DIR;
  process.env.AXLE_HUB_AGENT_STAMP_DIR = dir;
  try {
    const sessionKey = 'agent:billing:conversation:abc';
    const hash = createHash('sha256').update(sessionKey).digest('hex').slice(0, 24);
    writeFileSync(
      join(dir, `${hash}.json`),
      JSON.stringify({
        actor: 'hub-agent',
        audit: 'Hub agent (Carlos) for Casey',
        sessionKey,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      }),
    );
    assert.equal(I.readHubAgentStamp(sessionKey).audit, 'Hub agent (Carlos) for Casey');
    assert.equal(I.readHubAgentStamp(sessionKey).fetch, '');
    const fetchHeader = JSON.stringify([
      { drive_id: 'b!drive', item_id: 'item-photo', path: 'site/media/team/photo.png' },
    ]);
    writeFileSync(
      join(dir, `${hash}.json`),
      JSON.stringify({
        actor: 'hub-agent',
        audit: 'Hub agent (Carlos) for Casey',
        sessionKey,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        fetch: fetchHeader,
      }),
    );
    assert.equal(I.readHubAgentStamp(sessionKey).fetch, fetchHeader);
    writeFileSync(
      join(dir, `${hash}.json`),
      JSON.stringify({
        actor: 'hub-agent',
        audit: 'Hub agent (Carlos) for Casey',
        sessionKey,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        fetch: 'https://contoso.sharepoint.com/secret',
      }),
    );
    assert.equal(I.readHubAgentStamp(sessionKey).fetch, '');
    assert.equal(I.readHubAgentStamp(sessionKey).actor, 'hub-agent');
    assert.equal(I.readHubAgentStamp('agent:other:conversation:abc'), null);
  } finally {
    if (prev === undefined) delete process.env.AXLE_HUB_AGENT_STAMP_DIR;
    else process.env.AXLE_HUB_AGENT_STAMP_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('private office header is stripped unless supplied by the trusted hub stamp', () => {
  const raw = JSON.stringify({
    tenant: 'alpha',
    turn: '11111111-1111-4111-8111-111111111111',
    expires: Date.now() + 60000,
  });
  const audit = 'Hub agent (Carlos) for Casey',
    h = { 'X-Axle-Private-Office': raw };
  assert.equal(I.stampActorOnHeaders(h, 'hub-agent', audit)['x-axle-private-office'], undefined);
  assert.equal(
    I.stampActorOnHeaders(h, 'hub-agent', audit, '', { privateOffice: raw })[
      'x-axle-private-office'
    ],
    raw,
  );
  assert.equal(
    I.stampActorOnHeaders(h, 'agent:main', audit, '', { privateOffice: raw })[
      'x-axle-private-office'
    ],
    undefined,
  );
  const expired = JSON.stringify({
    tenant: 'alpha',
    turn: '11111111-1111-4111-8111-111111111111',
    expires: Date.now() - 1,
  });
  assert.equal(
    I.stampActorOnHeaders(h, 'hub-agent', audit, '', { privateOffice: expired })[
      'x-axle-private-office'
    ],
    undefined,
  );
});
