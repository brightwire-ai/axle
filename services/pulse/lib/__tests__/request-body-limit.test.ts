import { describe, expect, it } from 'vitest';
import {
  BODY_LIMITS,
  isRequestBodyTooLarge,
  readJsonLimited,
  readRequestTextLimited,
} from '../request-body-limit';

function req(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://pulse.test/body', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

describe('request body size limit', () => {
  it('reads a body within the cap', async () => {
    const text = await readRequestTextLimited(req('{"ok":true}'), 64);
    expect(text).toBe('{"ok":true}');
    expect(await readJsonLimited(req('{"select":[1]}'), BODY_LIMITS.datasetQuery)).toEqual({
      select: [1],
    });
  });

  it('refuses a declared Content-Length over the cap with 413', async () => {
    await expect(
      readRequestTextLimited(req('{}', { 'content-length': '1000' }), 16),
    ).rejects.toSatisfy(isRequestBodyTooLarge);
  });

  it('refuses a buffered body over the cap even when Content-Length is omitted', async () => {
    await expect(readRequestTextLimited(req('x'.repeat(32)), 16)).rejects.toMatchObject({
      status: 413,
    });
  });
});
