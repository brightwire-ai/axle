import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listObjectMetadata } from '../twenty.js';

const MOCK_OPENAPI = {
  paths: {
    '/companies': {
      post: {
        requestBody: {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Company' },
            },
          },
        },
      },
    },
    '/people': {
      post: {
        requestBody: {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Person' },
            },
          },
        },
      },
    },
    '/restore/companies': { post: {} },
    '/companies/restore': { post: {} },
    '/people/restore': { post: {} },
    '/batch/companies': { post: {} },
    '/companies/duplicates': { post: {} },
    '/companies/merge': { patch: {} },
    '/companies/groupBy': { get: {} },
    '/open-api/core': { get: {} },
    '/companies/{id}': { get: {} },
  },
  components: {
    schemas: {
      Company: {
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
        },
      },
      Person: {
        properties: {
          id: { type: 'string' },
          email: { type: 'string' },
        },
      },
    },
  },
};

test('listObjectMetadata excludes both legacy prefix and v2.34+ suffix restore helper paths', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(MOCK_OPENAPI), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  try {
    const metadata = await listObjectMetadata({
      slug: 'alpha',
      apiUrl: 'http://127.0.0.1:3000',
      apiKey: 'test-key',
    });
    assert.deepEqual(
      metadata.map((m) => m.namePlural),
      ['companies', 'people'],
    );
    assert.deepEqual(metadata[0], {
      namePlural: 'companies',
      nameSingular: 'Company',
      fields: [
        { name: 'id', type: 'string' },
        { name: 'name', type: 'string' },
      ],
    });
    assert.deepEqual(metadata[1], {
      namePlural: 'people',
      nameSingular: 'Person',
      fields: [
        { name: 'id', type: 'string' },
        { name: 'email', type: 'string' },
      ],
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
