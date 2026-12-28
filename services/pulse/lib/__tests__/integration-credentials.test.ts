/**
 * Spoke secret entry (2026-10-09): the credential catalog matches the Control API's, and the entry module writes each
 * declared key as the person with one confirmation per name, never echoing a value.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  credentialSecretName,
  HUB_ONLY_SERVERS,
  INTEGRATION_KEYS,
  TENANT_CREDENTIAL_SERVERS,
  tenantCredentialServer,
} from '../integrations/credential-catalog';
import {
  confirmCredentials,
  previewCredentials,
  scrubValues,
} from '../integrations/credential-entry';
import { isGatedPath } from '../modules';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.lead.SIGNATURE-HUMAN';
const SENTINEL = 'fixture-value-sentinel-spoke-41';
const OTHER = 'fixture-value-other-42';
const cnf = (n: number) => `cnf_${n.toString(16).padStart(32, '0')}`;

describe('credential catalog', () => {
  it('is a copy of the Control API catalog (services/control-api/src/integration-keys.js)', async () => {
    const url = new URL('../../../control-api/src/integration-keys.js', import.meta.url).href;
    const mod = (await import(/* @vite-ignore */ url)) as {
      INTEGRATION_KEYS: Record<string, readonly string[]>;
    };
    expect(JSON.parse(JSON.stringify(INTEGRATION_KEYS))).toEqual(
      JSON.parse(JSON.stringify(mod.INTEGRATION_KEYS)),
    );
  });

  it('puts every catalog server in exactly one list, with the declared key names', () => {
    const tenant = TENANT_CREDENTIAL_SERVERS.map((s) => s.server);
    expect([...tenant, ...HUB_ONLY_SERVERS].sort()).toEqual(Object.keys(INTEGRATION_KEYS).sort());
    expect(tenant.filter((s) => HUB_ONLY_SERVERS.includes(s))).toEqual([]);
    for (const s of TENANT_CREDENTIAL_SERVERS) expect(s.keys).toEqual(INTEGRATION_KEYS[s.server]);
    expect(tenantCredentialServer('outlook')?.keys).toEqual([
      'TENANT_ID',
      'CLIENT_ID',
      'CLIENT_SECRET',
    ]);
    expect(tenantCredentialServer('planka')).toBeNull();
    expect(tenantCredentialServer({})).toBeNull();
    expect(credentialSecretName('outlook', 'acme', 'CLIENT_SECRET')).toBe(
      'int--outlook--acme--CLIENT_SECRET',
    );
  });

  it('Microsoft 365 and Google servers are offered', () => {
    const by = (p: string) =>
      TENANT_CREDENTIAL_SERVERS.filter((s) => s.provider === p).map((s) => s.server);
    expect(by('Microsoft 365')).toEqual(['outlook', 'sharepoint', 'ms-teams']);
    expect(by('Google Workspace')).toEqual(['gmail', 'gdrive']);
  });

  it('the spoke route lives under /api/admin, which 404s in hub mode and needs FEATURE_INTEGRATIONS on a spoke', () => {
    const path = '/api/admin/integrations/credentials';
    expect(isGatedPath(path, { PULSE_MODE: 'hub', FEATURE_INTEGRATIONS: 'true' })).toBe(true);
    expect(isGatedPath(path, { PULSE_MODE: 'spoke', FEATURE_INTEGRATIONS: 'true' })).toBe(false);
    expect(isGatedPath(path, { PULSE_MODE: 'spoke' })).toBe(true);
  });
});

type Call = { url: string; bearer: string; body: Record<string, unknown> };

function controlApi(
  behave: (path: string, body: Record<string, unknown>) => Response | undefined = () => undefined,
) {
  const calls: Call[] = [];
  let n = 0;
  const versions: Record<string, number> = {};
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({
      url,
      // biome-ignore lint/correctness/noUnsafeOptionalChaining: optional chain is existing behavior
      bearer: ((init?.headers as Record<string, string>).authorization ?? '').replace(
        /^Bearer /,
        '',
      ),
      body,
    });
    const j = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    const custom = behave(path, body);
    if (custom) return custom;
    if (path === '/api/confirmations') {
      n += 1;
      return j({
        id: cnf(n),
        expiresAt: 1_800_000_000_000,
        preview: {
          name: body.name,
          family: 'int',
          mode: 'integration',
          exists: false,
          versionCount: 0,
          effect: 'Creates the credential.',
        },
      });
    }
    if (/\/accept$/.test(path)) return j({ confirmed: true });
    const m = /^\/api\/secrets\/([^/]+)\/value$/.exec(path);
    if (m) {
      const name = decodeURIComponent(m[1]);
      versions[name] = (versions[name] ?? 0) + 1;
      return j(
        { name, version: String(versions[name]), createdAt: '2026-10-09T12:00:00.000Z' },
        201,
      );
    }
    return j({ error: 'not found' }, 404);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const opts = (fetchImpl: typeof fetch, humanToken: string | null = HUMAN) => ({
  humanToken,
  slug: 'acme',
  baseUrl: 'http://control-api:8080',
  fetchImpl,
});

describe('previewCredentials', () => {
  it("asks for one confirmation per declared key, as the person, for this tenant's names", async () => {
    const api = controlApi();
    const r = await previewCredentials(opts(api.fetchImpl), 'outlook');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.items.map((i) => [i.key, i.name, i.ok])).toEqual([
      ['TENANT_ID', 'int--outlook--acme--TENANT_ID', true],
      ['CLIENT_ID', 'int--outlook--acme--CLIENT_ID', true],
      ['CLIENT_SECRET', 'int--outlook--acme--CLIENT_SECRET', true],
    ]);
    expect(api.calls.map((c) => [c.url, c.body])).toEqual(
      ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'].map((k) => [
        'http://control-api:8080/api/confirmations',
        { action: 'secret.value.set', name: `int--outlook--acme--${k}` },
      ]),
    );
    expect(api.calls.every((c) => c.bearer === HUMAN)).toBe(true);
  });

  it('refuses unknown servers and keys, and needs a token; a 401 stops the batch with reauth', async () => {
    const api = controlApi((path) =>
      path === '/api/confirmations'
        ? new Response(JSON.stringify({ error: 'invalid token: issuer not accepted' }), {
            status: 401,
          })
        : undefined,
    );
    expect(await previewCredentials(opts(api.fetchImpl), 'planka')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await previewCredentials(opts(api.fetchImpl), 'outlook', ['PASSWORD'])).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await previewCredentials(opts(api.fetchImpl, null), 'outlook')).toMatchObject({
      ok: false,
      status: 401,
      reauth: true,
    });
    expect(api.calls).toEqual([]);
    const r = await previewCredentials(opts(api.fetchImpl), 'outlook');
    expect(r).toMatchObject({ ok: false, status: 401, reauth: true });
    expect(api.calls).toHaveLength(1);
    if (!r.ok) expect(r.notice).toContain('control-api');
  });

  it('a refused name is reported for that key; the others still get confirmations', async () => {
    const api = controlApi((path, body) =>
      path === '/api/confirmations' && String(body.name).endsWith('CLIENT_ID')
        ? new Response(JSON.stringify({ error: 'name belongs to another tenant' }), { status: 403 })
        : undefined,
    );
    const r = await previewCredentials(opts(api.fetchImpl), 'outlook');
    if (!r.ok) throw new Error(r.notice);
    expect(r.data.items.map((i) => i.ok)).toEqual([true, false, true]);
    const bad = r.data.items[1];
    expect(!bad.ok && bad.notice).toContain('spoke-admins');
  });
});

describe('confirmCredentials', () => {
  const ids = { TENANT_ID: cnf(1), CLIENT_ID: cnf(2), CLIENT_SECRET: cnf(3) };

  it('accepts and writes each filled key once; results carry names, versions and times only', async () => {
    const api = controlApi();
    const r = await confirmCredentials(
      opts(api.fetchImpl),
      'outlook',
      { TENANT_ID: OTHER, CLIENT_SECRET: SENTINEL, CLIENT_ID: '' },
      ids,
    );
    if (!r.ok) throw new Error(r.notice);
    expect(r.data.results).toEqual([
      {
        key: 'TENANT_ID',
        name: 'int--outlook--acme--TENANT_ID',
        ok: true,
        version: '1',
        createdAt: '2026-10-09T12:00:00.000Z',
      },
      {
        key: 'CLIENT_SECRET',
        name: 'int--outlook--acme--CLIENT_SECRET',
        ok: true,
        version: '1',
        createdAt: '2026-10-09T12:00:00.000Z',
      },
    ]);
    expect(r.data.skipped).toEqual(['CLIENT_ID']);
    expect(api.calls.map((c) => new URL(c.url).pathname)).toEqual([
      `/api/confirmations/${cnf(1)}/accept`,
      '/api/secrets/int--outlook--acme--TENANT_ID/value',
      `/api/confirmations/${cnf(3)}/accept`,
      '/api/secrets/int--outlook--acme--CLIENT_SECRET/value',
    ]);
    expect(api.calls[3].body).toEqual({ value: SENTINEL, confirmationId: cnf(3) });
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
    expect(api.calls.every((c) => !c.url.includes(SENTINEL) && !c.url.includes('?'))).toBe(true);
  });

  it('an error that echoes a value is scrubbed; the batch goes on; a 401 stops it', async () => {
    const api = controlApi((path) =>
      path.endsWith('TENANT_ID/value')
        ? new Response(JSON.stringify({ error: `bad ${SENTINEL} and ${OTHER}` }), { status: 409 })
        : undefined,
    );
    const r = await confirmCredentials(
      opts(api.fetchImpl),
      'outlook',
      { TENANT_ID: OTHER, CLIENT_SECRET: SENTINEL },
      ids,
    );
    if (!r.ok) throw new Error(r.notice);
    expect(r.data.results.map((x) => x.ok)).toEqual([false, true]);
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
    expect(JSON.stringify(r)).not.toContain(OTHER);
    const stop = controlApi((path) =>
      /\/accept$/.test(path)
        ? new Response(JSON.stringify({ error: `expired ${SENTINEL}` }), { status: 401 })
        : undefined,
    );
    const s = await confirmCredentials(
      opts(stop.fetchImpl),
      'outlook',
      { TENANT_ID: OTHER, CLIENT_SECRET: SENTINEL },
      ids,
    );
    expect(s).toMatchObject({ ok: false, status: 401, reauth: true });
    expect(stop.calls).toHaveLength(1);
    expect(JSON.stringify(s)).not.toContain(SENTINEL);
  });

  it('refuses undeclared keys, non-text values, no values, oversize values and missing confirmations without a call or a value', async () => {
    const api = controlApi();
    const cases: [Record<string, unknown>, Record<string, unknown>, number][] = [
      [{ PASSWORD: SENTINEL }, ids, 400],
      [{ CLIENT_SECRET: 7 }, ids, 400],
      [{ CLIENT_SECRET: '  ' }, ids, 400],
      [{ CLIENT_SECRET: `${SENTINEL}${'x'.repeat(16 * 1024)}` }, ids, 413],
      [{ CLIENT_SECRET: SENTINEL }, {}, 400],
      [{ CLIENT_SECRET: SENTINEL }, { CLIENT_SECRET: 'cnf_bad' }, 400],
    ];
    for (const [values, cids, status] of cases) {
      const r = await confirmCredentials(opts(api.fetchImpl), 'outlook', values, cids);
      expect(r).toMatchObject({ ok: false, status });
      expect(JSON.stringify(r)).not.toContain(SENTINEL);
    }
    expect(
      await confirmCredentials(
        opts(api.fetchImpl, null),
        'outlook',
        { CLIENT_SECRET: SENTINEL },
        ids,
      ),
    ).toMatchObject({ ok: false, status: 401 });
    expect(api.calls).toEqual([]);
  });

  it('a Mercury save writes only MERCURY_BANK_TOKEN for this tenant', async () => {
    const api = controlApi();
    const r = await confirmCredentials(
      opts(api.fetchImpl),
      'mercury',
      { MERCURY_BANK_TOKEN: SENTINEL },
      { MERCURY_BANK_TOKEN: cnf(1) },
    );
    if (!r.ok) throw new Error(r.notice);
    expect(r.data.results).toEqual([
      {
        key: 'MERCURY_BANK_TOKEN',
        name: 'int--mercury--acme--MERCURY_BANK_TOKEN',
        ok: true,
        version: '1',
        createdAt: '2026-10-09T12:00:00.000Z',
      },
    ]);
    expect(r.data.skipped).toEqual(['MERCURY_API_TOKEN']);
    expect(api.calls.map((c) => new URL(c.url).pathname)).toEqual([
      `/api/confirmations/${cnf(1)}/accept`,
      '/api/secrets/int--mercury--acme--MERCURY_BANK_TOKEN/value',
    ]);
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it('scrubValues hides every value', () => {
    expect(scrubValues(`a ${SENTINEL} b ${OTHER}`, [SENTINEL, OTHER, ''])).toBe(
      'a [hidden] b [hidden]',
    );
  });
});
