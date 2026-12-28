/** HP18 Run diagnostic: the directive is sent as the human only, narrowed to run-diagnostic, and only safe fields come back. */
import { describe, expect, it } from 'vitest';
import {
  diagnosticSummary,
  previewDiagnostic,
  readDiagnostic,
  sendDiagnostic,
  shortError,
  statusView,
} from '../diagnostic';
import {
  DIAGNOSTIC_REAUTH_HINT,
  DIAGNOSTIC_RETRY_HINT,
  DIAGNOSTIC_VIEWER_HINT,
  diagnosticGate,
} from '../diagnostic-gate';
import { json } from './fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-admin.sig';

/** The sidecar's run-diagnostic result (services/sidecar/src/handlers.js `diagnostic`), with things that must not leak. */
const RESULT = {
  pod: 'gateway-0',
  gateway: { health: 'ok', live: 200, ready: 200, pid: 7 },
  packVersion: '0.3.2',
  openclawVersion: '2026.9.5',
  layers: {
    hashes: { base: 'SECRET_HASH_VALUE' },
    files: { base: ['/state/overlay/private.json'] },
    baselineMismatch: [],
    expectedMismatch: [],
  },
  surface: {
    agents: [{ id: 'main', name: 'Main' }, { id: 'elena' }],
    plugins: ['policy-engine', 'msteams'],
    channels: [{ channel: 'msteams', account: 'default', connected: true }],
    cron: [{ id: 'daily-digest', consecutiveErrors: 0 }],
  },
  state: { overlay: 1234, workspace: 99 },
  backup: {
    lastSuccessAt: '2026-10-08T06:00:00.000Z',
    lastObject: 'gs://tenant-bucket/SECRET_OBJECT',
    lastError: null,
  },
  paused: false,
  restartMode: 'signal',
  mcpJwt: { token: 'eyJLEAKED' },
};
const LEAKS = ['SECRET_HASH_VALUE', 'private.json', 'SECRET_OBJECT', 'eyJLEAKED', 'gs://'];

function stub(routes: Record<string, () => Response>) {
  const calls: { method: string; path: string; bearer: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push({
      method: init?.method ?? 'GET',
      path: u.pathname,
      bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      ),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const hit = routes[`${init?.method ?? 'GET'} ${u.pathname}`];
    return hit ? hit() : json({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  return { calls, opts: { baseUrl: 'http://control-api:8080', humanToken: HUMAN, fetchImpl } };
}

describe('diagnosticSummary', () => {
  it('keeps the safe fields and judges a clean probe healthy', () => {
    const s = diagnosticSummary(RESULT, 'done');
    expect(s).toMatchObject({
      gatewayHealth: 'ok',
      gatewayReady: '200',
      paused: false,
      packVersion: '0.3.2',
      openclawVersion: '2026.9.5',
      expectedMismatch: [],
      plugins: { count: 2, policyEngine: true },
      channels: { total: 1, notConnected: [] },
      cron: { total: 1, failing: [] },
      agents: ['main', 'elena'],
      backup: { lastSuccessAt: '2026-10-08T06:00:00.000Z', failing: false },
      surfaceMissing: false,
      error: null,
      verdict: 'healthy',
      reasons: [],
    });
    const text = JSON.stringify(s);
    for (const leak of LEAKS) expect(text).not.toContain(leak);
  });

  it('names what needs attention', () => {
    const s = diagnosticSummary(
      {
        ...RESULT,
        gateway: { health: 'down' },
        paused: true,
        layers: { expectedMismatch: ['overlay'] },
        surface: {
          agents: [],
          plugins: ['msteams'],
          channels: [{ channel: 'msteams', account: 'ec', connected: false }],
          cron: [{ id: 'crm-sync', consecutiveErrors: 4 }],
        },
        backup: { lastError: { error: 'denied' } },
      },
      'done',
    );
    expect(s.verdict).toBe('attention');
    expect(s.reasons).toEqual([
      'Gateway health is down.',
      'The tenant is paused.',
      'Layers differ from what was deployed (overlay): do not restart; report it.',
      'The policy engine plugin is not loaded.',
      'Not connected: msteams/ec.',
      'Scheduled jobs failing: crm-sync.',
      'The last backup failed.',
    ]);
  });

  it('reports a surface error as not reported, and a failure as one short line', () => {
    const s = diagnosticSummary(
      {
        gateway: { health: 'ok' },
        surface: { agents: [], plugins: [], channels: [], cron: [], error: 'gateway rpc disabled' },
      },
      'done',
    );
    expect(s).toMatchObject({
      surfaceMissing: true,
      plugins: null,
      channels: null,
      cron: null,
      agents: [],
    });
    const f = diagnosticSummary(
      { error: 'ENOENT: no such file /state/x\n    at stack (file.js:1)' },
      'failed',
    );
    expect(f.error).toBe('ENOENT: no such file /state/x');
    expect(f.verdict).toBe('attention');
    expect(diagnosticSummary(null, 'timed-out').error).toBe(
      "The tenant's sidecar did not answer in time.",
    );
    expect(shortError('token axh_abcdef here')).toBe('[redacted]');
    expect(shortError('x'.repeat(400))).toHaveLength(160);
  });

  it('drops odd values instead of rendering them', () => {
    const s = diagnosticSummary(
      {
        gateway: { health: '<script>alert(1)</script>' },
        packVersion: { nested: true },
        surface: { agents: [{ id: 'a\nb' }], plugins: [], channels: [], cron: [] },
      },
      'done',
    );
    expect(s.gatewayHealth).toBeNull();
    expect(s.packVersion).toBeNull();
    expect(s.agents).toEqual([]);
  });

  it('flags a failed webScrape check as attention even when the directive completes', () => {
    const failed = diagnosticSummary(
      {
        ...RESULT,
        webScrape: {
          ok: false,
          status: 502,
          pages: 0,
          markdownBytes: 0,
          error:
            'Firecrawl API prefix /v1 is deprecated upstream (HTTP 410); set hubFirecrawl.apiPrefix or FIRECRAWL_API_PREFIX to /v2',
        },
      },
      'done',
    );
    expect(failed.verdict).toBe('attention');
    expect(failed.webScrape).toMatchObject({
      ok: false,
      status: 502,
      pages: 0,
      markdownBytes: 0,
    });
    expect(failed.reasons.some((r) => /web scrape/i.test(r) && /502/.test(r))).toBe(true);

    const ok = diagnosticSummary(
      {
        ...RESULT,
        webScrape: {
          ok: true,
          status: 200,
          pages: 1,
          markdownBytes: 128,
          error: null,
        },
      },
      'done',
    );
    expect(ok.verdict).toBe('healthy');
    expect(ok.webScrape).toEqual({
      ok: true,
      status: 200,
      pages: 1,
      markdownBytes: 128,
      error: null,
    });
  });

  it('distinguishes observed vs chart OpenClaw version and flags unsupported or unknown runtimes (#2583)', () => {
    const pinned = diagnosticSummary(
      {
        ...RESULT,
        openclawVersion: '2026.10.35',
        observedOpenclawVersion: '2026.10.35',
        chartOpenclawVersion: '2026.9.5',
        openclawRuntime: {
          observedVersion: '2026.10.35',
          chartVersion: '2026.9.5',
          supported: true,
          reason: null,
        },
      },
      'done',
    );
    expect(pinned.openclawVersion).toBe('2026.10.35');
    expect(pinned.observedOpenclawVersion).toBe('2026.10.35');
    expect(pinned.chartOpenclawVersion).toBe('2026.9.5');
    expect(pinned.openclawRuntimeSupported).toBe(true);
    expect(pinned.verdict).toBe('healthy');

    const unsupported = diagnosticSummary(
      {
        ...RESULT,
        openclawVersion: '2026.8.0',
        observedOpenclawVersion: '2026.8.0',
        chartOpenclawVersion: '2026.9.5',
        openclawRuntime: {
          observedVersion: '2026.8.0',
          chartVersion: '2026.9.5',
          supported: false,
          reason:
            'observed OpenClaw runtime 2026.8.0 is outside supported range >=2026.9.5 <2027.0.0 (chart declares 2026.9.5)',
        },
      },
      'done',
    );
    expect(unsupported.verdict).toBe('attention');
    expect(unsupported.openclawVersion).toBe('2026.8.0');
    expect(unsupported.chartOpenclawVersion).toBe('2026.9.5');
    expect(unsupported.openclawRuntimeSupported).toBe(false);
    expect(unsupported.reasons.some((r) => /2026\.8\.0/.test(r))).toBe(true);

    const unknown = diagnosticSummary(
      {
        ...RESULT,
        openclawVersion: 'unknown',
        observedOpenclawVersion: 'unknown',
        chartOpenclawVersion: '2026.9.5',
        openclawRuntime: {
          observedVersion: 'unknown',
          chartVersion: '2026.9.5',
          supported: false,
          reason: 'observed OpenClaw runtime version is unknown (chart declares 2026.9.5)',
        },
      },
      'done',
    );
    expect(unknown.verdict).toBe('attention');
    expect(unknown.openclawVersion).toBe('unknown');
    expect(unknown.observedOpenclawVersion).toBe('unknown');
    expect(unknown.chartOpenclawVersion).toBe('2026.9.5');
  });
});

describe('statusView', () => {
  it('is run-diagnostic only, with a summary once terminal', () => {
    expect(statusView('acme', { id: 'd1', type: 'model-auth-login', status: 'done' })).toBeNull();
    expect(statusView('acme', { id: '../x', type: 'run-diagnostic', status: 'done' })).toBeNull();
    expect(
      statusView('acme', {
        id: 'd1',
        type: 'run-diagnostic',
        status: 'dispatched',
        createdAt: '2026-10-08T12:00:00.000Z',
      }),
    ).toEqual({
      id: 'd1',
      slug: 'acme',
      status: 'dispatched',
      terminal: false,
      createdAt: '2026-10-08T12:00:00.000Z',
      completedAt: null,
      summary: null,
    });
    expect(
      statusView('acme', { id: 'd1', type: 'run-diagnostic', status: 'done', result: RESULT })
        ?.summary?.verdict,
    ).toBe('healthy');
  });
});

describe('preview, send and read as the hub admin', () => {
  it('preview reads the tenant as the admin and sends nothing', async () => {
    const { calls, opts } = stub({
      'GET /api/tenants/acme': () => json({ slug: 'acme', displayName: 'Acme' }),
    });
    const r = await previewDiagnostic(opts, 'acme');
    expect(r).toMatchObject({
      ok: true,
      data: {
        slug: 'acme',
        displayName: 'Acme',
        auditEvent: 'directive.created',
        auditStream: 'acme',
      },
    });
    expect(r.ok && r.data.effect).toMatch(
      /read-only health check.*Nothing is restarted or changed/,
    );
    expect(calls).toEqual([
      { method: 'GET', path: '/api/tenants/acme', bearer: HUMAN, body: null },
    ]);
  });

  it('sends exactly {type: run-diagnostic, reason, ticket} with the human token', async () => {
    const { calls, opts } = stub({
      'POST /api/tenants/acme/directives': () =>
        json(
          {
            id: 'd1',
            type: 'run-diagnostic',
            status: 'queued',
            createdAt: '2026-10-08T12:00:00.000Z',
          },
          201,
        ),
    });
    const r = await sendDiagnostic(opts, 'acme', { reason: '  agent   silent ', ticket: 'T-1' });
    expect(r).toMatchObject({ ok: true, data: { id: 'd1', status: 'queued', terminal: false } });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/tenants/acme/directives',
        bearer: HUMAN,
        body: { type: 'run-diagnostic', reason: 'agent silent', ticket: 'T-1' },
      },
    ]);
  });

  it('validates before sending and fails closed without a human token', async () => {
    const { calls, opts } = stub({});
    expect(await sendDiagnostic(opts, 'acme', { reason: 'x' })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(
      await sendDiagnostic(opts, 'acme', { reason: 'ok reason', ticket: 't'.repeat(121) }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(await sendDiagnostic(opts, '../evil', { reason: 'ok reason' })).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(
      await sendDiagnostic({ ...opts, humanToken: null }, 'acme', { reason: 'ok reason' }),
    ).toMatchObject({ ok: false, status: 401, reauth: true });
    expect(await previewDiagnostic({ ...opts, humanToken: '' }, 'acme')).toMatchObject({
      ok: false,
      status: 401,
      reauth: true,
    });
    expect(await readDiagnostic(opts, 'acme', 'bad/id')).toMatchObject({ ok: false, status: 404 });
    expect(calls).toEqual([]);
  });

  it('reads the status back and refuses another directive type', async () => {
    const { calls, opts } = stub({
      'GET /api/tenants/acme/directives/d1': () =>
        json({
          id: 'd1',
          type: 'run-diagnostic',
          status: 'done',
          result: RESULT,
          completedAt: '2026-10-08T12:00:20.000Z',
        }),
      'GET /api/tenants/acme/directives/m1': () =>
        json({ id: 'm1', type: 'model-auth-login', status: 'done' }),
    });
    const r = await readDiagnostic(opts, 'acme', 'd1');
    expect(r).toMatchObject({
      ok: true,
      data: { status: 'done', terminal: true, summary: { verdict: 'healthy' } },
    });
    for (const leak of LEAKS) expect(JSON.stringify(r)).not.toContain(leak);
    expect(await readDiagnostic(opts, 'acme', 'm1')).toMatchObject({ ok: false, status: 404 });
    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
  });

  it('explains a Control API refusal in plain words, keeping the detail', async () => {
    const { opts } = stub({
      'POST /api/tenants/acme/directives': () =>
        json({ error: 'a hub admin may only send run-diagnostic or model-auth directives' }, 403),
    });
    const r = await sendDiagnostic(opts, 'acme', { reason: 'agent silent' });
    expect(r).toMatchObject({
      ok: false,
      status: 403,
      notice:
        'The hub refused this for your account. Hub admin actions need hub admin membership (ask a hub admin).',
    });
    expect(!r.ok && r.detail).toMatch(/403: a hub admin may only send run-diagnostic/);
  });
});

describe('diagnosticGate', () => {
  it('viewers get no action; admins need a live sign-in', () => {
    expect(diagnosticGate({ admin: false, humanState: 'active' })).toEqual({
      actions: 'none',
      reason: DIAGNOSTIC_VIEWER_HINT,
    });
    expect(diagnosticGate({ admin: true, humanState: 'retry' })).toEqual({
      actions: 'disabled',
      reason: DIAGNOSTIC_RETRY_HINT,
    });
    expect(diagnosticGate({ admin: true, humanState: 'reauth' }, '/fleet/acme')).toEqual({
      actions: 'disabled',
      reason: DIAGNOSTIC_REAUTH_HINT,
      signIn: '/auth/signin?callbackUrl=%2Ffleet%2Facme',
    });
    expect(diagnosticGate({ admin: true, humanState: 'active' })).toEqual({ actions: 'enabled' });
  });
});
