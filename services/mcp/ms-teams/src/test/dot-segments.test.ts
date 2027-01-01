/**
 * Graph path building refuses . and .. segments (including %2e spellings) before any network call.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  assertNoDotSegments,
  clearTokenCache,
  getTeam,
  graphFetch,
  listChannels,
  SafetyError,
  setGraphFetchImpl,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tid-ci',
  clientId: 'cid-ci',
  clientSecret: 'sec-ci-should-not-appear-in-errors',
};

const TEAM_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const DOT_SEGMENTS = ['.', '..', '%2e', '%2e%2e', '.%2e', '%2E%2E'] as const;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('dot segments in Graph paths', () => {
  const calls: { url: string; method: string }[] = [];

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    setGraphFetchImpl(async (input, init) => {
      const url = typeof input === 'string' ? input : String((input as Request)?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url.includes('login.microsoftonline.com') && url.includes('/token')) {
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }
      if (url.includes(`/teams/${TEAM_ID}/channels`)) {
        return jsonResponse(200, { value: [{ id: 'ch-1', displayName: 'General' }] });
      }
      if (
        url.includes(`/teams/${encodeURIComponent('%2e%2e')}`) ||
        url.includes(`/teams/${TEAM_ID}`)
      ) {
        return jsonResponse(200, { id: TEAM_ID, displayName: 'Team' });
      }
      return jsonResponse(200, { value: [] });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('refuses ., .., %2e, %2e%2e, .%2e and %2E%2E as a path segment with no network call', async () => {
    for (const seg of DOT_SEGMENTS) {
      assert.throws(
        () => assertNoDotSegments(`/teams/${seg}`),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
      );
      await assert.rejects(
        () => graphFetch(creds, `/teams/${seg}`),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('refuses getTeam and listChannels with id . and makes no network call', async () => {
    await assert.rejects(
      () => getTeam(creds, '.'),
      (e: unknown) =>
        e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
    );
    await assert.rejects(
      () => listChannels(creds, '.'),
      (e: unknown) =>
        e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
    );
    assert.equal(calls.length, 0);
  });

  it('ordinary ids still work, and %2e%2e as an id is encoded rather than treated as ..', async () => {
    const team = await getTeam(creds, TEAM_ID);
    assert.equal(team.id, TEAM_ID);
    const channels = await listChannels(creds, TEAM_ID);
    assert.equal(channels.length, 1);
    await getTeam(creds, '%2e%2e');
    assert.ok(calls.some((c) => c.url.includes(`/teams/${TEAM_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/teams/${encodeURIComponent('%2e%2e')}`)));
    assert.equal(
      calls.some((c) => /\/teams\/\.\.(?:\/|$|\?)/.test(c.url)),
      false,
    );
  });

  it('allows query strings and names that merely contain dots', () => {
    assertNoDotSegments('/teams?x=a.b');
    assertNoDotSegments('/teams/file..txt');
    assertNoDotSegments(`https://graph.microsoft.com/v1.0/teams/${TEAM_ID}?$select=id`);
  });
});
