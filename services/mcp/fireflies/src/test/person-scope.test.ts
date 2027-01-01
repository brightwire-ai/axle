/**
 * Opt-in personScope for Fireflies transcripts. Default off keeps tenant-wide reach.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createApp } from '../server.js';
import { parseTenantPolicy } from '../tenant-policy.js';

const OWN = {
  id: 'tr-own',
  title: 'Alex standup',
  date: Date.parse('2026-09-01T15:00:00Z'),
  duration: 30,
  host_email: 'alex@example.test',
  organizer_email: 'alex@example.test',
  participants: ['alex@example.test', 'blair@example.test'],
  meeting_attendees: [{ email: 'alex@example.test' }, { email: 'blair@example.test' }],
  summary: {
    overview: 'Own meeting overview',
    action_items: [],
    keywords: [],
    topics_discussed: [],
  },
  sentences: [{ speaker_name: 'Alex', text: 'Own meeting sentence', start_time: 1, end_time: 2 }],
};
const OTHER = {
  id: 'tr-other',
  title: 'Blair only',
  date: Date.parse('2026-09-02T15:00:00Z'),
  duration: 20,
  host_email: 'blair@example.test',
  organizer_email: 'blair@example.test',
  participants: ['blair@example.test'],
  meeting_attendees: [{ email: 'blair@example.test' }],
  summary: {
    overview: 'Other meeting secret overview',
    action_items: [],
    keywords: [],
    topics_discussed: [],
  },
  sentences: [
    { speaker_name: 'Blair', text: 'Other meeting secret sentence', start_time: 1, end_time: 2 },
  ],
};

let policyDir: string;
let fetchCalls: { query: string; variables: Record<string, unknown> }[] = [];
const originalFetch = globalThis.fetch;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fireflies personScope', () => {
  beforeEach(() => {
    policyDir = mkdtempSync(join(tmpdir(), 'fireflies-person-policy-'));
    fetchCalls = [];
    globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes('127.0.0.1')) return originalFetch(input as string, init as RequestInit);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        variables?: Record<string, unknown>;
      };
      fetchCalls.push({ query: body.query ?? '', variables: body.variables ?? {} });
      if ((body.query ?? '').includes('transcripts(')) {
        return json({ data: { transcripts: [OWN, OTHER] } });
      }
      const id = body.variables?.id;
      const row = id === OTHER.id ? OTHER : id === OWN.id ? OWN : null;
      return json({ data: { transcript: row } });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    rmSync(policyDir, { recursive: true, force: true });
  });

  async function withApp(
    headers: Record<string, string>,
    fn: (call: (name: string, args: unknown) => Promise<string>) => Promise<void>,
    env: Record<string, string> = {},
  ) {
    const { app } = createApp({
      FIREFLIES__ALPHA__FIREFLIES_API_KEY: 'key-alpha',
      ...env,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (name: string, args: unknown) => {
      const res = await originalFetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': 'alpha',
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      return res.text();
    };
    try {
      await fn(call);
    } finally {
      srv.close();
    }
  }

  const human = {
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'sub-alex',
    'x-axle-human-email': 'alex@example.test',
  };

  it('parses personScope and rejects unknown keys', () => {
    assert.deepEqual(parseTenantPolicy({}), {});
    assert.deepEqual(
      parseTenantPolicy({ personScope: 'enforce', personScopeServiceIdentities: ['ingest'] }),
      {
        personScope: 'enforce',
        personScopeServiceIdentities: ['ingest'],
      },
    );
    assert.throws(() => parseTenantPolicy({ personScope: 'on' }), /off or enforce/);
    assert.throws(() => parseTenantPolicy({ nope: true }), /unknown key/);
  });

  it('off is unchanged with or without a verified human actor', async () => {
    let without = '';
    await withApp({}, async (call) => {
      without = await call('fireflies_list_transcripts', {});
    });
    let withHuman = '';
    await withApp(human, async (call) => {
      withHuman = await call('fireflies_list_transcripts', {});
    });
    assert.equal(withHuman, without);
    assert.match(without, /Alex standup/);
    assert.match(without, /Blair only/);
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ personScope: 'off' }));
    let explicitOff = '';
    await withApp(
      human,
      async (call) => {
        explicitOff = await call('fireflies_list_transcripts', {});
      },
      { MCP_TENANT_POLICY_DIR: policyDir },
    );
    assert.equal(explicitOff, without);
  });

  it('enforce lists and returns only meetings the actor organized or attended', async () => {
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ personScope: 'enforce' }));
    await withApp(
      human,
      async (call) => {
        const listed = await call('fireflies_list_transcripts', {});
        assert.match(listed, /Alex standup/);
        assert.doesNotMatch(listed, /Blair only/);
        const own = await call('fireflies_get_transcript', { id: OWN.id });
        assert.match(own, /Own meeting/);
        fetchCalls = [];
        const denied = await call('fireflies_get_transcript', { id: OTHER.id });
        assert.match(denied, /outside this person's meeting scope/);
        assert.match(denied, /"isError":\s*true/);
        assert.doesNotMatch(denied, /Other meeting secret/);
        assert.ok(
          fetchCalls.every((c) => !c.query.includes('sentences')),
          'denied get does not download sentences',
        );
      },
      { MCP_TENANT_POLICY_DIR: policyDir },
    );
  });

  it('enforce lets an allowlisted service identity keep tenant-wide transcripts', async () => {
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ personScope: 'enforce', personScopeServiceIdentities: ['ingest'] }),
    );
    await withApp(
      { 'x-axle-persona': 'ingest' },
      async (call) => {
        const listed = await call('fireflies_list_transcripts', {});
        assert.match(listed, /Alex standup/);
        assert.match(listed, /Blair only/);
      },
      { MCP_TENANT_POLICY_DIR: policyDir },
    );
  });

  it('enforce refuses a persona turn with no verified human actor', async () => {
    writeFileSync(join(policyDir, 'alpha.json'), JSON.stringify({ personScope: 'enforce' }));
    await withApp(
      { 'x-axle-persona': 'main', 'x-axle-actor-kind': 'autonomous' },
      async (call) => {
        fetchCalls = [];
        const out = await call('fireflies_get_transcript', { id: OWN.id });
        assert.match(out, /no verified human actor/);
        assert.match(out, /"isError":\s*true/);
        assert.doesNotMatch(out, /Own meeting/);
        assert.equal(fetchCalls.length, 0);
      },
      { MCP_TENANT_POLICY_DIR: policyDir },
    );
  });
});
