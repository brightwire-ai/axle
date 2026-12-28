/** Hub Secrets read model (PULSE-SECRETS): one human read, allowlisted rows, no value field ever kept. */
import { describe, expect, it } from 'vitest';
import { HUMAN_REQUIRED } from '../control-api';
import {
  loadHubSecrets,
  migrationValues,
  parseSecretFilters,
  requestDraft,
  SECRET_LABEL_KEYS,
  SECRET_ROW_KEYS,
  type SecretRow,
  secretsHref,
  secretsPath,
  toMissingSecret,
  toSecretRow,
} from '../secrets';
import { json } from './fixtures';
import { LEAK_MARKERS, SECRETS_ANSWER, SECRETS_ANSWER_NO_CLUSTER } from './secrets-fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-admin.sig';

function recorder(res: () => Response) {
  const calls: { path: string; bearer: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push({
      path: u.pathname + u.search,
      bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      ),
    });
    return res();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('parseSecretFilters / secretsPath', () => {
  it('accepts the documented shapes and names what it ignored', () => {
    expect(parseSecretFilters({ prefix: 'tenant--acme', tenant: 'acme', q: 'API_KEY' })).toEqual({
      filters: { prefix: 'tenant--acme--', tenant: 'acme', q: 'API_KEY', migration: '' },
      errors: [],
      request: '',
    });
    expect(parseSecretFilters({ prefix: 'platform' }).filters.prefix).toBe('platform--');
    const bad = parseSecretFilters({
      prefix: 'admin--',
      tenant: '../etc',
      q: 'a b',
      migration: 'a.b',
      request: 'admin--PROVIDER_KEY',
    });
    expect(bad.filters).toEqual({ prefix: '', tenant: '', q: '', migration: '' });
    expect(bad.request).toBe('');
    expect(bad.errors).toHaveLength(5);
    expect(secretsPath({ prefix: '', tenant: '', q: '', migration: '' })).toBe(
      '/api/secrets?view=metadata',
    );
    expect(secretsPath({ prefix: 'tenant--', tenant: 'acme', q: 'KEY', migration: '' })).toBe(
      '/api/secrets?view=metadata&prefix=tenant--&tenant=acme&q=KEY',
    );
    expect(secretsHref({ tenant: 'acme' })).toBe('/admin/secrets?tenant=acme');
  });
  it('carries the migration filter and the request panel name (PULSE-SECRETS.1)', () => {
    const ok = parseSecretFilters({ migration: 'Legacy-Mig', request: 'tenant--acme--API_KEY' });
    expect(ok).toEqual({
      filters: { prefix: '', tenant: '', q: '', migration: 'legacy-mig' },
      errors: [],
      request: 'tenant--acme--API_KEY',
    });
    expect(secretsPath(ok.filters)).toBe('/api/secrets?view=metadata&migration=legacy-mig');
    expect(secretsHref({ migration: 'legacy-mig' }, 'tenant--acme--API_KEY')).toBe(
      '/admin/secrets?migration=legacy-mig&request=tenant--acme--API_KEY#request',
    );
    expect(secretsHref({}, 'tenant--acme--K')).toBe(
      '/admin/secrets?request=tenant--acme--K#request',
    );
    expect(SECRET_LABEL_KEYS).toEqual(expect.arrayContaining(['migration', 'migrated-from']));
  });
});

describe('toSecretRow', () => {
  it('keeps the allowlisted fields only: no value, payload, annotations or unknown labels', () => {
    const rows = SECRETS_ANSWER.items.map(toSecretRow);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    for (const r of rows) expect(Object.keys(r!).sort()).toEqual([...SECRET_ROW_KEYS].sort());
    const text = JSON.stringify(rows);
    for (const m of LEAK_MARKERS) expect(text).not.toContain(m);
    expect(rows[0]).toMatchObject({
      scope: 'platform',
      labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'generate' },
      versionCount: 2,
      latestState: 'ENABLED',
      lastRotatedAt: '2026-10-01T00:00:00.000Z',
      nextRotationAt: '2026-12-01T00:00:00.000Z',
      replication: 'Automatic',
    });
    expect(rows[1]).toMatchObject({ scope: 'tenant', tenant: 'acme', replication: 'us-central1' });
    expect(rows[2]).toMatchObject({
      family: 'int',
      integration: 'serpapi',
      versionCount: 0,
      latestState: null,
    });
  });
  it('keeps the migration labels, the flags and the references; derives rotatable from the labels', () => {
    const rows = SECRETS_ANSWER.items.map(toSecretRow) as SecretRow[];
    expect(rows[0]).toMatchObject({
      noEnabledVersion: false,
      referenceCount: 1,
      referencedBy: [{ namespace: 'hub', name: 'pulse-secrets' }],
      rotatable: true,
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(Object.keys(rows[0].referencedBy![0]).sort()).toEqual(['name', 'namespace']);
    expect(rows[1].labels).toEqual({
      'axle-tenant': 'acme',
      migration: 'legacy-mig',
      'migrated-from': 'legacy-project',
    });
    expect(rows[1]).toMatchObject({ referenceCount: 23, rotatable: false });
    expect(rows[1].referencedBy).toHaveLength(20);
    expect(rows[2]).toMatchObject({ noEnabledVersion: true, referencedBy: [], referenceCount: 0 });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(toSecretRow({ ...SECRETS_ANSWER.items[0], protected: true })!.rotatable).toBe(false);
    expect(
      toSecretRow({
        name: 'tenant--acme--K',
        referencedBy: [{ namespace: 'Bad NS', name: 'x' }],
        noEnabledVersion: 'yes',
      }),
    ).toMatchObject({ referencedBy: [], noEnabledVersion: null, referenceCount: null });
    expect(migrationValues(rows)).toEqual(['legacy-mig', 'legacy-project']);
  });
  it('parses missing items field by field and drops malformed ones', () => {
    const missing = SECRETS_ANSWER.missing.map(toMissingSecret).filter(Boolean);
    expect(missing).toEqual([
      {
        name: 'tenant--acme--NEVER_MADE',
        tenant: 'acme',
        source: 'externalsecret',
        ref: 'spoke-acme/gateway-secrets',
        reason: 'absent',
      },
      {
        name: 'int--serpapi--acme--SERPAPI_API_KEY',
        tenant: 'acme',
        source: 'externalsecret',
        ref: 'spoke-acme/serpapi',
        reason: 'no-enabled-version',
      },
      {
        name: 'tenant--acme--ROTATE_GONE',
        tenant: 'acme',
        source: 'request',
        ref: 'req-1',
        reason: 'absent',
      },
    ]);
    expect(
      toMissingSecret({
        name: 'platform--hub-agents--K',
        source: 'request',
        ref: 'r1',
        reason: 'gone',
      }),
    ).toBeNull();
  });
  it('prepares an honest request: rotate only generated names, a person for protected and hand-made ones, provision for absent', () => {
    const rows = SECRETS_ANSWER.items.map(toSecretRow) as SecretRow[];
    const missing = SECRETS_ANSWER.missing.map(toMissingSecret).filter((m) => m !== null);
    const rotate = requestDraft(rows[0].name, rows[0], missing);
    expect(rotate.path).toBe('secret-rotate');
    expect(rotate.text).toContain(
      'secret-rotate request on the hub: payload name=platform--hub-agents--CONTROL_API_TOKEN_X, restart=true',
    );
    expect(requestDraft(rows[1].name, rows[1], missing)).toMatchObject({ path: 'person' });
    expect(requestDraft(rows[1].name, rows[1], missing).text).toContain(
      'support ticket on tenant acme',
    );
    expect(
      requestDraft(rows[0].name, { ...rows[0], protected: true, rotatable: false }, missing).text,
    ).toMatch(/^Human step/);
    const absent = requestDraft('tenant--acme--NEVER_MADE', null, missing);
    expect(absent).toMatchObject({ path: 'provision', title: 'Create tenant--acme--NEVER_MADE' });
    expect(absent.text).toContain('expected by ExternalSecret spoke-acme/gateway-secrets');
    for (const d of [rotate, absent])
      for (const m of LEAK_MARKERS) expect(JSON.stringify(d)).not.toContain(m);
  });
  it('drops rows that are not platform--, tenant-- or int-- names', () => {
    for (const name of ['admin--PROVIDER_KEY', 'legacy', '', 'tenant--acme--<script>'])
      expect(toSecretRow({ name })).toBeNull();
    expect(toSecretRow('tenant--acme--K')).toBeNull();
  });
});

describe('loadHubSecrets', () => {
  it('reads once as the signed-in admin, with the filters', async () => {
    const { calls, fetchImpl } = recorder(() => json(SECRETS_ANSWER));
    const m = await loadHubSecrets(
      { prefix: 'tenant--', tenant: '', q: '', migration: '' },
      {
        baseUrl: 'http://control-api:8080',
        token: 'axh_pulse_service',
        humanToken: HUMAN,
        fetchImpl,
      },
    );
    expect(calls).toEqual([{ path: '/api/secrets?view=metadata&prefix=tenant--', bearer: HUMAN }]);
    expect(m.result.ok && m.result.data.rows.map((r) => r.name)).toEqual(
      SECRETS_ANSWER.items.map((i) => i.name),
    );
    expect(m.result.ok && m.result.data.missing.map((x) => x.name)).toEqual([
      'tenant--acme--NEVER_MADE',
      'int--serpapi--acme--SERPAPI_API_KEY',
      'tenant--acme--ROTATE_GONE',
    ]);
    expect(m.result.ok && m.result.data.unavailable).toEqual({});
    expect(JSON.stringify(m)).not.toMatch(/fixture-leak/);
  });
  it("carries the Control API's unavailable reasons (no ExternalSecret read) and tolerates an older answer", async () => {
    const m = await loadHubSecrets(
      { prefix: '', tenant: '', q: '', migration: '' },
      {
        baseUrl: 'http://x',
        humanToken: HUMAN,
        fetchImpl: recorder(() => json(SECRETS_ANSWER_NO_CLUSTER)).fetchImpl,
      },
    );
    expect(m.result.ok && m.result.data.unavailable.externalSecrets).toMatch(/cluster role/);
    expect(m.result.ok && m.result.data.rows.every((r) => r.referencedBy === null)).toBe(true);
    const older = await loadHubSecrets(
      { prefix: '', tenant: '', q: '', migration: '' },
      {
        baseUrl: 'http://x',
        humanToken: HUMAN,
        fetchImpl: recorder(() => json({ items: SECRETS_ANSWER.items, truncated: false }))
          .fetchImpl,
      },
    );
    expect(older.result.ok && older.result.data).toMatchObject({
      missing: [],
      missingTruncated: false,
      unavailable: {},
    });
  });
  it("never falls back to the Pulse service token: without the admin's sign-in nothing is read", async () => {
    const { calls, fetchImpl } = recorder(() => json(SECRETS_ANSWER));
    for (const humanToken of [null, undefined, '', ' ']) {
      const m = await loadHubSecrets(
        { prefix: '', tenant: '', q: '', migration: '' },
        { baseUrl: 'http://x', token: 'axh_pulse_service', humanToken, fetchImpl },
      );
      expect(m.result).toEqual({ ok: false, status: 401, notice: HUMAN_REQUIRED });
    }
    expect(calls).toEqual([]);
  });
  it('turns a refusal or a malformed answer into a notice', async () => {
    const refused = await loadHubSecrets(
      { prefix: '', tenant: '', q: '', migration: '' },
      {
        baseUrl: 'http://x',
        humanToken: HUMAN,
        fetchImpl: recorder(() => json({ error: 'scope secrets:read-meta required' }, 403))
          .fetchImpl,
      },
    );
    expect(refused.result).toMatchObject({ ok: false, status: 403 });
    const odd = await loadHubSecrets(
      { prefix: '', tenant: '', q: '', migration: '' },
      {
        baseUrl: 'http://x',
        humanToken: HUMAN,
        fetchImpl: recorder(() => json([{ name: 'tenant--acme--K' }])).fetchImpl,
      },
    );
    expect(odd.result).toMatchObject({ ok: false, status: 502 });
  });
});
