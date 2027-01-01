/**
 * Drive and Meet path building refuses . and .. segments (including %2e spellings) before any
 * network call. unshareFile with permissionId . or .. must not reach /permissions or DELETE.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertNoDotSegments, googleFetch } from '../drive.js';
import { unshareFile } from '../files.js';
import { clearTokenCache } from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { meetFetch } from '../meet.js';
import { loadGdrivePolicy, SafetyError } from '../policy.js';
import type { TenantCreds } from '../tenants.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

const FILE_ID = 'fileOrdinary001';
const PERM_ID = 'permOrdinary001';
const DOT_SEGMENTS = ['.', '..', '%2e', '%2e%2e', '.%2e', '%2E%2E'] as const;

const creds: TenantCreds = {
  slug: 'alpha',
  authMode: 'service-account-key',
  clientEmail: 'alpha-docs@example-project.iam.gserviceaccount.com',
  privateKey: PEM,
  subject: null,
  folderAllowlist: [FILE_ID],
  defaultShare: null,
  meetOrganizers: ['organizer@example.test'],
  meetOrganizersError: null,
};

const opts = loadGdrivePolicy({} as NodeJS.ProcessEnv);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('dot segments in Google paths', () => {
  const calls: { url: string; method: string }[] = [];

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    setFetchImpl(async (input, init) => {
      const url = typeof input === 'string' ? input : String((input as Request)?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url.includes('oauth2.googleapis.com/token') || url.includes('/token')) {
        return jsonResponse(200, { access_token: 'ya29.fake-token', expires_in: 3600 });
      }
      if (url.includes(`/files/${FILE_ID}/permissions/${PERM_ID}`) && method === 'GET') {
        return jsonResponse(200, {
          id: PERM_ID,
          type: 'user',
          role: 'reader',
          emailAddress: 'reader@example.test',
        });
      }
      if (url.includes(`/files/${FILE_ID}/permissions/${PERM_ID}`) && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.includes(`/files/${FILE_ID}`) && !url.includes('/permissions')) {
        return jsonResponse(200, {
          id: FILE_ID,
          name: 'Notes',
          mimeType: 'text/plain',
          parents: [],
        });
      }
      if (url.includes(`/files/${encodeURIComponent('%2e%2e')}`)) {
        return jsonResponse(200, {
          id: '%2e%2e',
          name: 'Encoded',
          mimeType: 'text/plain',
          parents: [],
        });
      }
      return jsonResponse(200, {});
    });
  });

  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
  });

  it('refuses ., .., %2e, %2e%2e, .%2e and %2E%2E as a path segment with no network call', async () => {
    for (const seg of DOT_SEGMENTS) {
      assert.throws(
        () =>
          assertNoDotSegments(
            `https://www.googleapis.com/drive/v3/files/${FILE_ID}/permissions/${seg}`,
          ),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Google path/.test((e as Error).message),
      );
      await assert.rejects(
        () =>
          googleFetch(
            creds,
            'Drive GET',
            `https://www.googleapis.com/drive/v3/files/${FILE_ID}/permissions/${seg}`,
            { method: 'GET' },
            opts,
          ),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Google path/.test((e as Error).message),
      );
      await assert.rejects(
        () =>
          meetFetch(
            creds,
            'organizer@example.test',
            'Meet GET',
            `https://meet.googleapis.com/v2/conferenceRecords/${seg}`,
            'application/json',
            opts,
          ),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Google path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('refuses unshareFile with permissionId . and .. and makes no /permissions or DELETE call', async () => {
    for (const permissionId of ['.', '..'] as const) {
      calls.length = 0;
      await assert.rejects(
        () => unshareFile(creds, { fileId: FILE_ID, permissionId }, opts),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Google path/.test((e as Error).message),
      );
      assert.equal(
        calls.some((c) => c.url.includes('/permissions') || c.method === 'DELETE'),
        false,
      );
    }
  });

  it('ordinary ids still work, and %2e%2e as an id is encoded rather than treated as ..', async () => {
    const res = await googleFetch(
      creds,
      'Drive GET',
      `https://www.googleapis.com/drive/v3/files/${FILE_ID}`,
      { method: 'GET' },
      opts,
    );
    assert.equal(res.status, 200);
    const removed = await unshareFile(creds, { fileId: FILE_ID, permissionId: PERM_ID }, opts);
    assert.equal(removed.removed.id, PERM_ID);
    await googleFetch(
      creds,
      'Drive GET',
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent('%2e%2e')}`,
      { method: 'GET' },
      opts,
    );
    assert.ok(
      calls.some((c) => c.url.includes(`/files/${FILE_ID}`) && !c.url.includes('/permissions')),
    );
    assert.ok(
      calls.some((c) => c.url.includes(`/permissions/${PERM_ID}`) && c.method === 'DELETE'),
    );
    assert.ok(calls.some((c) => c.url.includes(`/files/${encodeURIComponent('%2e%2e')}`)));
  });

  it('allows query strings and names that merely contain dots', () => {
    assertNoDotSegments('https://www.googleapis.com/drive/v3/files?x=a.b');
    assertNoDotSegments('https://www.googleapis.com/drive/v3/files/file..txt');
  });
});
