import { describe, expect, it } from 'vitest';
import {
  canEnterMissing,
  canEnterValue,
  confirmSecretEntry,
  previewSecretEntry,
  SECRET_ENTRY_NAME_RE,
  scrubValue,
} from '../secret-entry';
import { type MissingSecret, toSecretRow } from '../secrets';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
const CNF = `cnf_${'a'.repeat(32)}`;
const NAME = 'int--outlook--acme--CLIENT_SECRET';
// A plain-word fixture (gitleaks runs in CI); the checks below look for it everywhere it must not be.
const VALUE = 'fixture-value-entry-41';

type Call = { method: string; url: string; bearer: string; body: Record<string, unknown> | null };

function controlApi(over: Partial<Record<string, () => Response>> = {}) {
  const calls: Call[] = [];
  const j = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push({
      method: init?.method ?? 'GET',
      url,
      bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      ),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const hit = over[u.pathname];
    if (hit) return hit();
    if (u.pathname === '/api/confirmations') {
      return j({
        id: CNF,
        expiresAt: 1_800_000_000_000,
        preview: {
          name: NAME,
          family: 'int',
          server: 'outlook',
          tenant: 'acme',
          mode: 'integration',
          exists: false,
          versionCount: 0,
          effect: 'Creates the outlook credential CLIENT_SECRET for acme.',
          auditEvent: 'secret.value.set',
          auditStream: 'acme',
          extra: 'dropped',
        },
      });
    }
    if (u.pathname === `/api/confirmations/${CNF}/accept`) return j({ id: CNF, confirmed: true });
    if (u.pathname === `/api/secrets/${NAME}/value`)
      return j({ name: NAME, version: '3', createdAt: '2026-10-09T12:00:00.000Z' }, 201);
    return j({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  return { calls, opts: { humanToken: HUMAN, baseUrl: 'http://control-api:8080', fetchImpl } };
}

describe('secret entry (lib)', () => {
  it('preview opens a confirmation for the name as the admin and keeps the allowlisted preview fields only', async () => {
    const { calls, opts } = controlApi();
    const r = await previewSecretEntry(opts, NAME);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toEqual({
      name: NAME,
      family: 'int',
      server: 'outlook',
      tenant: 'acme',
      mode: 'integration',
      exists: false,
      versionCount: 0,
      effect: 'Creates the outlook credential CLIENT_SECRET for acme.',
      auditEvent: 'secret.value.set',
      auditStream: 'acme',
      confirmationId: CNF,
      expiresAt: 1_800_000_000_000,
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://control-api:8080/api/confirmations',
        bearer: HUMAN,
        body: { action: 'secret.value.set', name: NAME },
      },
    ]);
  });

  it('confirm accepts, then sends the value once in the body (never the URL), and returns the version and time only', async () => {
    const { calls, opts } = controlApi();
    const r = await confirmSecretEntry(opts, NAME, CNF, VALUE, 'new app\nregistration');
    expect(r).toEqual({
      ok: true,
      data: { name: NAME, version: '3', createdAt: '2026-10-09T12:00:00.000Z' },
    });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      `POST /api/confirmations/${CNF}/accept`,
      `POST /api/secrets/${NAME}/value`,
    ]);
    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
    expect(calls.every((c) => !c.url.includes(VALUE) && !new URL(c.url).search)).toBe(true);
    expect(calls[1].body).toEqual({
      value: VALUE,
      confirmationId: CNF,
      note: 'new app registration',
    });
    expect(JSON.stringify(calls[0].body)).not.toContain(VALUE);
    expect(JSON.stringify(r)).not.toContain(VALUE);
  });

  it('an upstream refusal never carries the value back, even if the Control API were to echo it', async () => {
    const { opts } = controlApi({
      [`/api/secrets/${NAME}/value`]: () =>
        new Response(JSON.stringify({ error: `refused ${VALUE} here` }), { status: 409 }),
    });
    const r = await confirmSecretEntry(opts, NAME, CNF, VALUE);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(VALUE);
    expect(JSON.stringify(r)).toContain('[hidden]');
  });

  it('fails closed before any call: no human token, a bad name, a bad confirmation, an empty or oversized value', async () => {
    const { calls, opts } = controlApi();
    expect(await previewSecretEntry({ ...opts, humanToken: null }, NAME)).toMatchObject({
      ok: false,
      status: 401,
      reauth: true,
    });
    expect(await previewSecretEntry(opts, 'admin--OPENAI_API_KEY')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await previewSecretEntry(opts, '../api/tokens')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await confirmSecretEntry(opts, NAME, 'cnf_x', VALUE)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await confirmSecretEntry(opts, NAME, CNF, '   ')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await confirmSecretEntry(opts, NAME, CNF, 'x'.repeat(16 * 1024 + 1))).toMatchObject({
      ok: false,
      status: 413,
    });
    expect(await confirmSecretEntry({ ...opts, humanToken: '' }, NAME, CNF, VALUE)).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(calls).toEqual([]);
  });

  it('a preview without a confirmation id or for another name is refused', async () => {
    const bad = controlApi({
      '/api/confirmations': () => new Response(JSON.stringify({ id: 'nope' }), { status: 200 }),
    });
    expect(await previewSecretEntry(bad.opts, NAME)).toMatchObject({ ok: false, status: 502 });
    const other = controlApi({
      '/api/confirmations': () =>
        new Response(
          JSON.stringify({
            id: CNF,
            preview: { name: 'tenant--acme--OTHER', family: 'tenant', mode: 'placeholder' },
          }),
          { status: 200 },
        ),
    });
    expect(await previewSecretEntry(other.opts, NAME)).toMatchObject({ ok: false, status: 502 });
  });

  it('names: the three families with an upper-case key; nothing else', () => {
    for (const ok of [
      'tenant--acme--WEBHOOK_TOKEN',
      'platform--hub-agents--VENDOR_KEY',
      'int--ms-teams--acme--CLIENT_ID',
    ])
      expect(SECRET_ENTRY_NAME_RE.test(ok), ok).toBe(true);
    for (const bad of [
      'admin--X',
      'tenant--acme--lower',
      'int--outlook--KEY',
      'tenant--acme--KEY/value',
      'tenant--acme--KEY?x=1',
      '',
    ])
      expect(SECRET_ENTRY_NAME_RE.test(bad), bad).toBe(false);
    expect(scrubValue(`a ${VALUE} b ${VALUE}`, VALUE)).toBe('a [hidden] b [hidden]');
    expect(scrubValue('text', '')).toBe('text');
  });

  it('which rows offer Enter value: placeholders and names with no enabled version, never protected or generated ones', () => {
    const row = (labels: Record<string, string>, extra: Record<string, unknown> = {}) =>
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      toSecretRow({ name: 'tenant--acme--K', family: 'tenant', labels, ...extra })!;
    expect(canEnterValue(row({ 'axle-kind': 'placeholder' }))).toBe(true);
    expect(canEnterValue(row({}, { noEnabledVersion: true }))).toBe(true);
    expect(canEnterValue(row({}, { noEnabledVersion: false }))).toBe(false);
    expect(canEnterValue(row({ 'axle-kind': 'generate' }, { noEnabledVersion: true }))).toBe(false);
    expect(canEnterValue(row({ 'axle-kind': 'placeholder' }, { protected: true }))).toBe(false);
    const missing = (name: string, reason: MissingSecret['reason']): MissingSecret => ({
      name,
      tenant: 'acme',
      source: 'externalsecret',
      ref: 'ns/es',
      reason,
    });
    expect(canEnterMissing(missing('int--outlook--acme--CLIENT_ID', 'absent'), null)).toBe(true);
    expect(canEnterMissing(missing('tenant--acme--K', 'absent'), null)).toBe(false);
    expect(canEnterMissing(missing('tenant--acme--K', 'no-enabled-version'), null)).toBe(true);
    expect(
      canEnterMissing(
        missing('tenant--acme--K', 'no-enabled-version'),
        row({ 'axle-kind': 'generate' }, { noEnabledVersion: true }),
      ),
    ).toBe(false);
  });
});
