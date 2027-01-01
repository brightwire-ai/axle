/**
 * Graph path building refuses . and .. segments (including %2e spellings) before any network call.
 * The existing chat-path check stays in place.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  assertNoChatPath,
  assertNoDotSegments,
  clearTokenCache,
  getEvent,
  getMessage,
  graphFetch,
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

const USER = 'user@example.test';
const MESSAGE_ID = 'AAMkAGMessage001';
const EVENT_ID = 'AAMkAGEventId001';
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
      if (url.includes('/mailFolders/msgfolderroot')) {
        return jsonResponse(200, { id: 'folder-root' });
      }
      if (url.includes('/mailFolders/conversationhistory')) {
        return jsonResponse(404, { error: { code: 'ErrorItemNotFound' } });
      }
      if (
        url.includes(`/messages/${MESSAGE_ID}`) ||
        url.includes(`/messages/${encodeURIComponent('%2e%2e')}`)
      ) {
        return jsonResponse(200, {
          id: MESSAGE_ID,
          subject: 'Hello',
          parentFolderId: 'folder-root',
        });
      }
      if (
        url.includes(`/events/${EVENT_ID}`) ||
        url.includes(`/events/${encodeURIComponent('%2e%2e')}`)
      ) {
        return jsonResponse(200, { id: EVENT_ID, subject: 'Standup' });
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
        () => assertNoDotSegments(`/users/${USER}/messages/${seg}`),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
      );
      await assert.rejects(
        () => graphFetch(creds, `/users/${encodeURIComponent(USER)}/messages/${seg}`),
        (e: unknown) =>
          e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('refuses getMessage and getEvent with id . and makes no network call', async () => {
    await assert.rejects(
      () => getMessage(creds, USER, '.'),
      (e: unknown) =>
        e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
    );
    await assert.rejects(
      () => getEvent(creds, USER, '.'),
      (e: unknown) =>
        e instanceof SafetyError && /refusing a Graph path/.test((e as Error).message),
    );
    assert.equal(calls.length, 0);
  });

  it('ordinary ids still work, and %2e%2e as an id is encoded rather than treated as ..', async () => {
    const message = await getMessage(creds, USER, MESSAGE_ID);
    assert.equal(message.id, MESSAGE_ID);
    const event = await getEvent(creds, USER, EVENT_ID);
    assert.equal(event.id, EVENT_ID);
    await getMessage(creds, USER, '%2e%2e');
    await getEvent(creds, USER, '%2e%2e');
    assert.ok(calls.some((c) => c.url.includes(`/messages/${MESSAGE_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/events/${EVENT_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/messages/${encodeURIComponent('%2e%2e')}`)));
    assert.ok(calls.some((c) => c.url.includes(`/events/${encodeURIComponent('%2e%2e')}`)));
  });

  it('keeps the chat-path check and allows query strings and names that merely contain dots', () => {
    assert.throws(
      () => assertNoChatPath('https://graph.microsoft.com/v1.0/chats'),
      (e: unknown) => e instanceof SafetyError && /chat path/.test((e as Error).message),
    );
    assertNoDotSegments('/users/u/messages?x=a.b');
    assertNoDotSegments('/users/u/messages/file..txt');
  });
});
