/**
 * CRM REST path input validation: object names and record ids are checked
 * before any upstream call, write paths encode those values, and twentyFetch
 * refuses a request that would leave the configured /rest/ prefix.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../server.js';
import type { TenantCreds } from '../tenants.js';
import {
  createObject,
  crmRestUrl,
  deleteObject,
  getObject,
  listObjects,
  updateObject,
  validateObjectName,
  validateRecordId,
} from '../twenty.js';

const CREDS: TenantCreds = {
  slug: 'alpha',
  apiUrl: 'http://twenty-api.spoke-alpha.svc:3000',
  apiKey: 'test-key-alpha',
};

const RECORD_ID = '550e8400-e29b-41d4-a716-446655440000';

interface RecordedRequest {
  url: URL;
  method: string;
}

async function withMockCrm(
  writeMode: string,
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  run: (
    callTool: (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{ text: string; isError: boolean }>,
    requests: RecordedRequest[],
  ) => Promise<void>,
) {
  const origFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const { app } = createApp({
    CRM__ALPHA__API_KEY: 'test-key-alpha',
    CRM_URL_TEMPLATE: 'http://twenty-api.spoke-{slug}.svc:3000',
    MCP_CRM_WRITE_MODE: writeMode,
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (rawUrl.startsWith(`http://127.0.0.1:${port}`)) return origFetch(input, init);
    const rec: RecordedRequest = { url: new URL(rawUrl), method: init?.method ?? 'GET' };
    requests.push(rec);
    return await handler(rec);
  }) as typeof fetch;

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await origFetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    const dataLine = raw
      .split('\n')
      .find((l) => l.startsWith('data: '))
      ?.slice('data: '.length);
    const envelope = JSON.parse(dataLine ?? raw) as {
      result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
      error?: { message: string };
    };
    if (envelope.error) {
      return { text: envelope.error.message, isError: true };
    }
    return {
      text: envelope.result?.content?.[0]?.text ?? '',
      isError: Boolean(envelope.result?.isError),
    };
  };

  try {
    await run(callTool, requests);
  } finally {
    globalThis.fetch = origFetch;
    srv.close();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('validateObjectName accepts plural and camelCase CRM names and trims', () => {
  assert.equal(validateObjectName('people'), 'people');
  assert.equal(validateObjectName(' companies '), 'companies');
  assert.equal(validateObjectName('salesLeads'), 'salesLeads');
});

test('validateObjectName rejects empty, dotted, and path-like names', () => {
  for (const bad of ['', '  ', '.', '..', '../graphql', 'people/../../x', 'People', '1people']) {
    assert.throws(() => validateObjectName(bad), /Invalid object name/);
  }
});

test('validateRecordId accepts a UUID and rejects other ids', () => {
  assert.equal(validateRecordId(RECORD_ID), RECORD_ID);
  assert.equal(validateRecordId(RECORD_ID.toUpperCase()), RECORD_ID.toUpperCase());
  for (const bad of ['', 'co-123', '../x', 'not-a-uuid', '550e8400e29b41d4a716446655440000']) {
    assert.throws(() => validateRecordId(bad), /Invalid record id/);
  }
});

test('crm_query_records and crm_get_record refuse invalid object names and make no upstream request', async () => {
  await withMockCrm(
    'none',
    () => jsonResponse({ data: { people: [] } }),
    async (callTool, requests) => {
      const query = await callTool('crm_query_records', { object: '../graphql' });
      assert.equal(query.isError, true);
      assert.match(query.text, /Invalid object name/);

      const got = await callTool('crm_get_record', { object: '..', id: RECORD_ID });
      assert.equal(got.isError, true);
      assert.match(got.text, /Invalid object name/);
      assert.equal(requests.length, 0);
    },
  );
});

test('crm_create_record refuses invalid object names and makes no upstream request', async () => {
  await withMockCrm(
    'safe',
    () => jsonResponse({ data: { createPerson: { id: RECORD_ID } } }, 201),
    async (callTool, requests) => {
      for (const object of ['../graphql', 'people/../../x', '.', '..']) {
        const result = await callTool('crm_create_record', { object, data: { name: 'x' } });
        assert.equal(result.isError, true, object);
        assert.match(result.text, /Invalid object name/);
      }
      assert.equal(requests.length, 0);
    },
  );
});

test('crm_update_record and crm_delete_record refuse a non-UUID id', async () => {
  await withMockCrm(
    'full',
    () => jsonResponse({ data: { updatePerson: { id: RECORD_ID } } }),
    async (callTool, requests) => {
      const update = await callTool('crm_update_record', {
        object: 'people',
        id: 'not-a-uuid',
        data: { name: 'x' },
      });
      assert.equal(update.isError, true);
      assert.match(update.text, /Invalid record id/);

      const del = await callTool('crm_delete_record', { object: 'people', id: 'co-123' });
      assert.equal(del.isError, true);
      assert.match(del.text, /Invalid record id/);
      assert.equal(requests.length, 0);
    },
  );
});

test('valid object names keep the existing REST behaviour', async () => {
  await withMockCrm(
    'full',
    (req) => {
      if (req.method === 'GET' && req.url.pathname === '/rest/people') {
        return jsonResponse({ data: { people: [{ id: RECORD_ID, name: 'Ada' }] } });
      }
      if (req.method === 'GET' && req.url.pathname === `/rest/companies/${RECORD_ID}`) {
        return jsonResponse({ data: { company: { id: RECORD_ID, name: 'Acme' } } });
      }
      if (req.method === 'POST' && req.url.pathname === '/rest/salesLeads') {
        return jsonResponse({ data: { createSalesLead: { id: RECORD_ID, name: 'Lead' } } }, 201);
      }
      if (req.method === 'PATCH' && req.url.pathname === `/rest/people/${RECORD_ID}`) {
        return jsonResponse({ data: { updatePerson: { id: RECORD_ID, name: 'Ada' } } });
      }
      if (req.method === 'DELETE' && req.url.pathname === `/rest/people/${RECORD_ID}`) {
        return jsonResponse({ data: { deletePerson: { id: RECORD_ID } } });
      }
      return jsonResponse({ message: `unexpected ${req.method} ${req.url.pathname}` }, 404);
    },
    async (callTool, requests) => {
      const query = await callTool('crm_query_records', { object: 'people', limit: 1 });
      assert.equal(query.isError, false, query.text);

      const got = await callTool('crm_get_record', { object: 'companies', id: RECORD_ID });
      assert.equal(got.isError, false, got.text);

      const created = await callTool('crm_create_record', {
        object: 'salesLeads',
        data: { name: 'Lead' },
      });
      assert.equal(created.isError, false, created.text);

      const updated = await callTool('crm_update_record', {
        object: 'people',
        id: RECORD_ID,
        data: { name: 'Ada' },
      });
      assert.equal(updated.isError, false, updated.text);

      const deleted = await callTool('crm_delete_record', { object: 'people', id: RECORD_ID });
      assert.equal(deleted.isError, false, deleted.text);

      assert.deepEqual(
        requests.map((r) => `${r.method} ${r.url.pathname}`),
        [
          'GET /rest/people',
          `GET /rest/companies/${RECORD_ID}`,
          'POST /rest/salesLeads',
          `PATCH /rest/people/${RECORD_ID}`,
          `DELETE /rest/people/${RECORD_ID}`,
        ],
      );
    },
  );
});

test('twenty client refuses invalid object names and ids before fetch', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return jsonResponse({});
  }) as typeof fetch;
  try {
    await assert.rejects(() => listObjects(CREDS, '../graphql'), /Invalid object name/);
    await assert.rejects(
      () => createObject(CREDS, 'people/../../x', { name: 'x' }),
      /Invalid object name/,
    );
    await assert.rejects(() => getObject(CREDS, 'people', 'not-a-uuid'), /Invalid record id/);
    await assert.rejects(
      () => updateObject(CREDS, 'people', 'co-123', { name: 'x' }),
      /Invalid record id/,
    );
    await assert.rejects(() => deleteObject(CREDS, '.', RECORD_ID), /Invalid object name/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('crmRestUrl keeps requests under the configured /rest/ prefix', () => {
  const url = crmRestUrl(CREDS.apiUrl, '/people');
  assert.equal(url.origin, 'http://twenty-api.spoke-alpha.svc:3000');
  assert.equal(url.pathname, '/rest/people');

  const prefixed = crmRestUrl('http://twenty-api.spoke-alpha.svc:3000/crm', '/companies');
  assert.equal(prefixed.pathname, '/crm/rest/companies');

  for (const path of ['/../graphql', '/people/../../x', '/.', '/..', '/people/..']) {
    assert.throws(() => crmRestUrl(CREDS.apiUrl, path), /CRM REST path/);
  }
});

test('writes to system objects are refused', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return jsonResponse({});
  }) as typeof fetch;
  try {
    await assert.rejects(() => createObject(CREDS, 'webhooks', { name: 'x' }), /system object/);
    await assert.rejects(
      () => updateObject(CREDS, 'apiKeys', RECORD_ID, { name: 'x' }),
      /system object/,
    );
    await assert.rejects(() => deleteObject(CREDS, 'workspaceMembers', RECORD_ID), /system object/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
