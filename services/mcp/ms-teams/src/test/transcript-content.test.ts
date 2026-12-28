/**
 * Transcript content Accept header, SpeakerAttributionNotAllowed retry, and
 * the two operator-facing Graph 403s. Graph responses are mocked; no network.
 *
 * Graph documents these codes on error.innerError.code (error.code is "Forbidden").
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { fileURLToPath } from 'node:url';
import {
  clearTokenCache,
  compactTranscript,
  formatTranscriptText,
  getTranscript,
  listTeams,
  setGraphFetchImpl,
  TRANSCRIPT_COMPACT_MAX_CHARS,
  TRANSCRIPT_TEXT_MAX_CHARS,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tid-ci',
  clientId: 'cid-ci',
  clientSecret: 'sec-ci-should-not-appear-in-errors',
};

const OWNER_GUID = '11111111-1111-1111-1111-111111111111';
const CONTENT_PATH = `https://graph.microsoft.com/v1.0/users/${OWNER_GUID}/onlineMeetings/mtg1/transcripts/tr1/content`;
const CONTENT_URL = `${CONTENT_PATH}?$format=text/vtt`;

function isContent(url: string): boolean {
  return (url.split('?')[0] ?? url).endsWith('/content');
}

const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<v Alex>Hello';
const UNATTRIBUTED = '00:00:00.000 --> 00:00:01.000\n\nHello';

type Call = { url: string; accept: string | null };

function acceptOf(init?: RequestInit): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get('accept');
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, contentType: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

/** Documented Graph shape: policy code lives on innerError.code. */
function graph403(innerCode: string, message: string): Response {
  return jsonResponse(403, {
    error: { code: 'Forbidden', message, innerError: { code: innerCode } },
  });
}

function tokenOk(): Response {
  return jsonResponse(200, {
    access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
    expires_in: 3600,
  });
}

describe('transcript content Accept and Graph 403s', () => {
  const calls: Call[] = [];
  let contentHandler: (accept: string | null, nth: number, url: string) => Response = () =>
    textResponse(VTT, 'text/vtt');

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    contentHandler = () => textResponse(VTT, 'text/vtt');
    setGraphFetchImpl(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
      const accept = acceptOf(init);
      calls.push({ url, accept });
      if (url.includes('login.microsoftonline.com') && url.includes('/token')) return tokenOk();
      if (isContent(url)) {
        const nth = calls.filter((c) => isContent(c.url)).length;
        return contentHandler(accept, nth, url);
      }
      if (url.endsWith('/v1.0/teams'))
        return jsonResponse(200, { value: [{ id: 't1', displayName: 'Alpha' }] });
      return jsonResponse(404, { error: { code: 'NotFound', message: `no stub for ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  const contentCalls = () => calls.filter((c) => isContent(c.url));

  async function fetchTranscript(maxBytes = 1_000_000) {
    return getTranscript(creds, {
      meetingId: 'mtg1',
      transcriptId: 'tr1',
      userId: OWNER_GUID,
      maxBytes,
    });
  }

  it('requests transcript content with Accept text/vtt and $format=text/vtt and returns the body as text', async () => {
    const content = await fetchTranscript();
    assert.equal(content.text, VTT);
    assert.equal(content.base64, undefined);
    assert.equal(content.truncated, false);
    assert.equal(content.compact, 'Alex: Hello');
    assert.equal(content.compactTruncated, false);
    assert.equal(content.size, Buffer.byteLength(VTT));
    assert.match(content.contentType, /text\/vtt/);
    const got = contentCalls();
    assert.equal(got.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(got[0]!.url, CONTENT_URL);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(got[0]!.accept, 'text/vtt');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(got[0]!.url.includes('$format=application/json'), false);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(got[0]!.url.includes('sec-ci-should-not-appear'), false);
    const formatted = formatTranscriptText(content);
    assert.match(formatted, /^contentType=text\/vtt /);
    assert.match(
      formatted,
      /encoding=utf-8\ntruncated=false\ncompactTruncated=false\n---\nAlex: Hello\n---\nWEBVTT/,
    );
    assert.equal(formatted.includes('"error"'), false);
  });

  it('fails the Graph call when the client would send application/json, and does not parse a text body as JSON', async () => {
    const notJson = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<v Alex>{not json';
    contentHandler = (accept, _nth, url) => {
      const format = new URL(url).searchParams.get('$format');
      if (
        accept === 'application/json' ||
        accept == null ||
        format == null ||
        format === 'application/json'
      ) {
        return jsonResponse(400, {
          error: { code: 'BadRequest', message: "Invalid format 'application/json' specified." },
        });
      }
      assert.equal(accept, 'text/vtt');
      assert.equal(format, 'text/vtt');
      return textResponse(notJson, 'text/vtt; charset=utf-8');
    };
    const content = await fetchTranscript();
    assert.equal(content.text, notJson);
    assert.equal(content.compact, 'Alex: {not json');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(contentCalls()[0]!.accept, 'text/vtt');
  });

  it('retries once with the unattributed media type when Graph returns SpeakerAttributionNotAllowed', async () => {
    contentHandler = (accept, nth) => {
      if (nth === 1) {
        assert.equal(accept, 'text/vtt');
        return graph403(
          'SpeakerAttributionNotAllowed',
          "Speaker-attributed transcript content is disabled for this tenant. Retry with Accept 'application/vnd.microsoft.graph.transcript+text'.",
        );
      }
      assert.equal(accept, 'application/vnd.microsoft.graph.transcript+text');
      return textResponse(UNATTRIBUTED, 'application/vnd.microsoft.graph.transcript+text');
    };

    const content = await fetchTranscript();
    assert.equal(content.text, UNATTRIBUTED);
    assert.equal(content.base64, undefined);
    assert.match(content.contentType, /application\/vnd\.microsoft\.graph\.transcript\+text/);
    const got = contentCalls();
    assert.equal(got.length, 2, 'retry once, not again');
    assert.deepEqual(
      got.map((c) => c.accept),
      ['text/vtt', 'application/vnd.microsoft.graph.transcript+text'],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(got[0]!.url, CONTENT_URL);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(got[1]!.url, CONTENT_PATH, 'unattributed format is Accept only, not $format');
  });

  it('does not retry a second time when the unattributed request is also SpeakerAttributionNotAllowed', async () => {
    contentHandler = () =>
      graph403(
        'SpeakerAttributionNotAllowed',
        'Speaker-attributed transcript content is disabled for this tenant.',
      );
    await assert.rejects(() => fetchTranscript(), /Graph transcript content → HTTP 403/);
    assert.equal(contentCalls().length, 2);
  });

  it('maps Graph 403 GraphAccessToTranscriptsDisabled to the tenant transcript API setting', async () => {
    contentHandler = (accept) => {
      assert.equal(accept, 'text/vtt');
      return graph403(
        'GraphAccessToTranscriptsDisabled',
        'Graph API access to transcripts is disabled for this tenant.',
      );
    };
    await assert.rejects(
      () => fetchTranscript(),
      (e: unknown) => {
        const message = (e as Error).message;
        assert.match(message, /tenant transcript API setting is off/);
        assert.match(message, /GraphAccessToTranscriptsDisabled/);
        assert.match(message, /Transcript API access/);
        assert.doesNotMatch(message, /sec-ci-should-not-appear/);
        return true;
      },
    );
    assert.equal(contentCalls().length, 1, 'this 403 is not a format retry');
  });

  it('maps a Graph 403 that says no application access policy to the missing Teams policy', async () => {
    contentHandler = () =>
      jsonResponse(403, {
        error: {
          code: 'Forbidden',
          message: 'No application access policy found for this app.',
        },
      });
    await assert.rejects(
      () => fetchTranscript(),
      (e: unknown) => {
        const message = (e as Error).message;
        assert.match(message, /Teams application access policy is missing/);
        assert.match(message, /New-CsApplicationAccessPolicy/);
        assert.match(message, /Grant-CsApplicationAccessPolicy/);
        assert.doesNotMatch(message, /sec-ci-should-not-appear/);
        return true;
      },
    );
    assert.equal(contentCalls().length, 1);
  });

  it('leaves the default Accept application/json on other Graph calls', async () => {
    const teams = await listTeams(creds);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(teams[0]!.displayName, 'Alpha');
    const teamsCall = calls.find((c) => c.url.endsWith('/v1.0/teams'));
    assert.ok(teamsCall);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(teamsCall!.accept, 'application/json');
  });

  it('truncates a long transcript and sets the flags without dropping the speaker lines under the compact cap', async () => {
    const cue = '00:00:01.000 --> 00:00:02.000\n<v Alex>Hello there friend\n\n';
    const vtt = `WEBVTT\n\n${cue.repeat(4000)}`;
    assert.ok(vtt.length > TRANSCRIPT_TEXT_MAX_CHARS);
    contentHandler = () => textResponse(vtt, 'text/vtt');
    const content = await fetchTranscript();
    assert.equal(content.truncated, true);
    assert.equal(content.text?.length, TRANSCRIPT_TEXT_MAX_CHARS);
    assert.equal(content.size, Buffer.byteLength(vtt));
    assert.match(content.compact ?? '', /^Alex: /);
    assert.ok((content.compact ?? '').length <= TRANSCRIPT_COMPACT_MAX_CHARS);
    assert.equal(content.compactTruncated, true);
    const formatted = formatTranscriptText(content);
    assert.match(formatted, /truncated=true\ncompactTruncated=true/);
  });
});

describe('transcript compact form', () => {
  it('merges adjacent cues from the same speaker and keeps a cue with no voice tag', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.000',
      '<v Alex>Hello',
      '',
      '00:00:01.000 --> 00:00:02.000',
      '<v Alex>there</v>',
      '',
      '00:00:02.000 --> 00:00:03.000',
      '<v Sam>Hi',
      '',
      '00:00:03.000 --> 00:00:04.000',
      'unattributed line',
    ].join('\n');
    const compact = compactTranscript(vtt);
    assert.equal(compact.truncated, false);
    assert.equal(compact.text, 'Alex: Hello there\nSam: Hi\nunattributed line');
  });

  it('sets truncated when the next speaker line does not fit', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.000',
      '<v Alex>one two three',
      '',
      '00:00:01.000 --> 00:00:02.000',
      '<v Sam>four five six',
    ].join('\n');
    const first = 'Alex: one two three';
    const compact = compactTranscript(vtt, first.length);
    assert.equal(compact.truncated, true);
    assert.equal(compact.text, first);
  });
});

describe('non-JSON Graph content endpoints', () => {
  it('does not fetch recording content or JSON-parse transcript content', () => {
    const src = readFileSync(new URL('../../../../src/graph.ts', import.meta.url), 'utf8');
    assert.equal(/\/recordings\//.test(src), false, 'no recording content call to fix');
    const start = src.indexOf('export async function getTranscript');
    const end = src.indexOf('export function formatTranscriptText');
    assert.ok(start > 0 && end > start);
    const fn = src.slice(start, end);
    assert.equal(fn.includes('.json('), false);
    assert.equal(/Accept:\s*['"]application\/json['"]/.test(fn), false);
    assert.match(fn, /\$format=/);
    assert.match(fn, /toString\('utf8'\)/);
  });
});
