/**
 * Planka path building refuses . and .. segments (including %2e spellings) before any network call.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertNoDotSegments, deleteCard, getBoard, getCard } from '../planka.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  apiUrl: 'https://planka.example.test/api',
  apiKey: 'key-alpha',
};

const CARD_ID = '1893127328955893449';
const BOARD_ID = '1893127328955893450';
const DOT_SEGMENTS = ['.', '..', '%2e', '%2e%2e', '.%2e', '%2E%2E'] as const;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('dot segments in Planka paths', () => {
  const calls: { url: string; method: string }[] = [];
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    calls.length = 0;
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : String((input as Request)?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (
        url.includes(`/cards/${CARD_ID}`) ||
        url.includes(`/cards/${encodeURIComponent('%2e%2e')}`)
      ) {
        return jsonResponse(200, { item: { id: CARD_ID, name: 'Card' } });
      }
      if (
        url.includes(`/boards/${BOARD_ID}`) ||
        url.includes(`/boards/${encodeURIComponent('%2e%2e')}`)
      ) {
        return jsonResponse(200, { item: { id: BOARD_ID, name: 'Board' } });
      }
      return jsonResponse(200, { item: {} });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('refuses ., .., %2e, %2e%2e, .%2e and %2E%2E as a path segment with no network call', async () => {
    for (const seg of DOT_SEGMENTS) {
      assert.throws(
        () => assertNoDotSegments(`/cards/${seg}`),
        (e: unknown) => e instanceof Error && /refusing a Planka path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('refuses getCard, getBoard and deleteCard with . and .. and makes no network call', async () => {
    for (const id of ['.', '..'] as const) {
      await assert.rejects(
        () => getCard(creds, id),
        (e: unknown) => e instanceof Error && /refusing a Planka path/.test((e as Error).message),
      );
      await assert.rejects(
        () => getBoard(creds, id),
        (e: unknown) => e instanceof Error && /refusing a Planka path/.test((e as Error).message),
      );
      await assert.rejects(
        () => deleteCard(creds, id),
        (e: unknown) => e instanceof Error && /refusing a Planka path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('ordinary ids still work, and %2e%2e as an id is encoded rather than treated as ..', async () => {
    const card = await getCard(creds, CARD_ID);
    assert.equal(card.item.id, CARD_ID);
    const board = await getBoard(creds, BOARD_ID);
    assert.equal(board.item.id, BOARD_ID);
    await getCard(creds, '%2e%2e');
    await getBoard(creds, '%2e%2e');
    assert.ok(calls.some((c) => c.url.includes(`/cards/${CARD_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/boards/${BOARD_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/cards/${encodeURIComponent('%2e%2e')}`)));
    assert.ok(calls.some((c) => c.url.includes(`/boards/${encodeURIComponent('%2e%2e')}`)));
    assert.equal(
      calls.some(
        (c) => /\/cards\/\.\.(?:\/|$|\?)/.test(c.url) || /\/boards\/\.\.(?:\/|$|\?)/.test(c.url),
      ),
      false,
    );
  });

  it('allows query strings and names that merely contain dots', () => {
    assertNoDotSegments('/cards?x=a.b');
    assertNoDotSegments('/cards/file..txt');
    assertNoDotSegments(`${creds.apiUrl}/cards/${CARD_ID}?limit=1`);
  });
});
