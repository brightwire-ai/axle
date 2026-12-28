import { describe, expect, it } from 'vitest';
import { buildModelAuthDirective, directiveReason } from '../hub/model-auth';
import {
  AUTH_CHOICES,
  deriveState,
  directiveView,
  type ModelAuthTenant,
  modelAuthRows,
  normalizeAssistantProvider,
  providerKind,
  providerLabel,
  pulseActor,
  quotaSummary,
  SPOKE_PROVIDER_KINDS,
  spokeDirectiveReason,
  spokeSignInAgent,
  spokeTile,
} from '../model-auth';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const H = 3_600_000;

const FLEET: ModelAuthTenant[] = [
  {
    slug: 'brightwire',
    reportedAt: '2026-10-08T11:55:00Z',
    stale: false,
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai-codex',
            status: 'ok',
            expiresAt: NOW + 48 * H,
            accountEmail: 'ops@brightwire.example',
            usage: {
              plan: 'Pro',
              windows: [
                { label: '5h', usedPercent: 42.4 },
                { label: 'week', usedPercent: 10 },
              ],
            },
          },
          {
            provider: 'xai',
            status: 'ok',
            health: { cooldownUntil: NOW + 2 * H, disabledReason: 'rate_limit' },
          },
        ],
      },
      {
        agentId: 'engineering',
        providers: [
          { provider: 'openai-codex', status: 'expired', accountEmail: 'ops@brightwire.example' },
        ],
      },
    ],
  },
  {
    slug: 'tenant-a-energy',
    reportedAt: '2026-10-08T10:00:00Z',
    stale: true,
    agents: [{ agentId: 'main', providers: [{ provider: 'anthropic', status: 'static' }] }],
  },
];

describe('deriveState (contract rule)', () => {
  it('maps status and health to the five states', () => {
    expect(deriveState({ provider: 'openai', status: 'ok' }, NOW)).toBe('ok');
    expect(deriveState({ provider: 'openai', status: 'static' }, NOW)).toBe('ok');
    expect(deriveState({ provider: 'openai', status: 'expiring' }, NOW)).toBe('expiring');
    expect(deriveState({ provider: 'openai', status: 'expired' }, NOW)).toBe('signin-required');
    expect(deriveState({ provider: 'openai', status: 'missing' }, NOW)).toBe('signin-required');
    expect(
      deriveState(
        {
          provider: 'openai',
          status: 'ok',
          health: { disabledUntil: NOW + H, disabledReason: 'auth_permanent' },
        },
        NOW,
      ),
    ).toBe('signin-required');
    expect(
      deriveState(
        {
          provider: 'openai',
          status: 'ok',
          health: { cooldownUntil: NOW + H, disabledReason: 'billing' },
        },
        NOW,
      ),
    ).toBe('cooldown');
    expect(
      deriveState(
        {
          provider: 'openai',
          status: 'ok',
          health: { cooldownUntil: new Date(NOW + H).toISOString() },
        },
        NOW,
      ),
    ).toBe('cooldown');
    expect(
      deriveState(
        {
          provider: 'openai',
          status: 'ok',
          health: { cooldownUntil: NOW - H, disabledReason: 'rate_limit' },
        },
        NOW,
      ),
    ).toBe('ok');
    expect(deriveState({ provider: 'openai', status: 'weird' }, NOW)).toBe('unknown');
  });
  it("keeps the Control API's derived state when it is one of the five", () => {
    expect(deriveState({ provider: 'openai', status: 'ok', state: 'cooldown' }, NOW)).toBe(
      'cooldown',
    );
    expect(deriveState({ provider: 'openai', status: 'ok', state: 'bogus' }, NOW)).toBe('ok');
  });
});

describe('modelAuthRows', () => {
  it('groups per tenant and provider, lists agents (main first) and shows the worst state', () => {
    const rows = modelAuthRows(FLEET, { includeEmail: true, now: NOW });
    expect(rows.map((r) => [r.key, r.state, r.agents.join(','), r.kind])).toEqual([
      ['brightwire/openai-codex', 'signin-required', 'main,engineering', 'openai'],
      ['brightwire/xai', 'cooldown', 'main', 'xai'],
      ['tenant-a-energy/anthropic', 'ok', 'main', null],
    ]);
    const codex = rows[0];
    expect(codex.quota).toBe('Pro · 5h 42% · week 10%');
    expect(codex.expiresAt).toBe(new Date(NOW + 48 * H).toISOString());
    expect(codex.accountEmail).toBe('ops@brightwire.example');
    expect(codex.reportedAgeMin).toBe(5);
    expect(rows[1].cooldownUntil).toBe(new Date(NOW + 2 * H).toISOString());
    expect(rows[2]).toMatchObject({ stale: true, reportedAgeMin: 120 });
  });
  it('drops the account email for viewers', () => {
    const rows = modelAuthRows(FLEET, { includeEmail: false, now: NOW });
    expect(JSON.stringify(rows)).not.toContain('ops@brightwire.example');
  });
  it('tolerates malformed reports', () => {
    expect(
      modelAuthRows(
        [
          { slug: 'x', reportedAt: null, stale: false, agents: null as unknown as [] },
          null as unknown as ModelAuthTenant,
        ],
        { includeEmail: true },
      ),
    ).toEqual([]);
    expect(quotaSummary({ windows: [null, 5, { foo: 1 }] })).toBeNull();
    expect(quotaSummary({ windows: [{ name: 'daily', used: 3, limit: 4 }] })).toBe('daily 75%');
  });
  it('knows which providers have a browser sign-in', () => {
    expect([
      providerKind('openai'),
      providerKind('openai-codex'),
      providerKind('xai'),
      providerKind('xai-oauth'),
      providerKind('anthropic'),
      providerKind('openaix'),
    ]).toEqual(['openai', 'openai', 'xai', 'xai', null, null]);
  });
});

describe('buildModelAuthDirective (what Pulse sends)', () => {
  it('accepts only the three model-auth types and builds the contract params itself', () => {
    expect(
      buildModelAuthDirective({
        type: 'model-auth-login',
        agentId: 'main',
        provider: 'openai-codex',
      }),
    ).toEqual({
      ok: true,
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'openai/openai-device-code' },
    });
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: 'main', provider: 'xai' }),
    ).toEqual({
      ok: true,
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'xai/xai-oauth' },
    });
    expect(
      buildModelAuthDirective({
        type: 'model-auth-logout',
        agentId: 'main',
        provider: 'xai-oauth',
      }),
    ).toEqual({
      ok: true,
      type: 'model-auth-logout',
      params: { agentId: 'main', provider: 'xai' },
    });
    expect(
      buildModelAuthDirective({
        type: 'model-auth-logout',
        agentId: '*',
        provider: 'openai',
        profileIds: ['openai:casey@brightwire.example', 'openai-codex:admin@brightwire.example'],
      }),
    ).toEqual({
      ok: true,
      type: 'model-auth-logout',
      params: {
        agentId: '*',
        provider: 'openai',
        profileIds: ['openai:casey@brightwire.example', 'openai-codex:admin@brightwire.example'],
      },
    });
    expect(buildModelAuthDirective({ type: 'model-auth-refresh' })).toEqual({
      ok: true,
      type: 'model-auth-refresh',
      params: {},
    });
    for (const type of ['restart', 'run-diagnostic', 'pause', 'apply-overlay-patch', undefined, 7])
      expect(buildModelAuthDirective({ type }).ok).toBe(false);
    expect(buildModelAuthDirective(null).ok).toBe(false);
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: 'Main!', provider: 'openai' })
        .ok,
    ).toBe(false);
    expect(buildModelAuthDirective({ type: 'model-auth-login', provider: 'openai' }).ok).toBe(
      false,
    );
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: 'main', provider: 'anthropic' })
        .ok,
    ).toBe(false);
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: '*', provider: 'openai' }).ok,
    ).toBe(false);
    expect(
      buildModelAuthDirective({
        type: 'model-auth-logout',
        agentId: 'main',
        provider: 'openai',
        profileIds: ['xai:casey@brightwire.example'],
      }).ok,
    ).toBe(false);
    expect(
      buildModelAuthDirective({
        type: 'model-auth-logout',
        agentId: 'main',
        provider: 'openai',
        profileIds: [],
      }).ok,
    ).toBe(false);
  });
  it('names the admin in the reason', () => {
    expect(directiveReason('model-auth-login', 'casey@brightwire.example')).toBe(
      'Pulse sign-in by casey@brightwire.example',
    );
    expect(directiveReason('model-auth-logout', null)).toBe('Pulse sign-out by a hub admin');
  });
});

describe('directiveView', () => {
  const base = { id: 'd1', type: 'model-auth-login', status: 'dispatched' };
  it('shows the device code, an https link and the expiry while the code is live', () => {
    const v = directiveView({
      ...base,
      progress: {
        stage: 'device-code',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://auth.openai.com/codex/device',
        expiresAt: '2026-10-08T12:15:00Z',
      },
    });
    expect(v).toMatchObject({
      stage: 'device-code',
      userCode: 'ABCD-1234',
      verificationUrl: 'https://auth.openai.com/codex/device',
      codeExpiresAt: '2026-10-08T12:15:00.000Z',
      terminal: false,
    });
  });
  it('drops a non-https link, an odd code, and the code once the directive is terminal', () => {
    expect(
      directiveView({
        ...base,
        progress: {
          stage: 'device-code',
          userCode: '<b>x</b>',
          verificationUrl: 'javascript:alert(1)',
        },
      }),
    ).toMatchObject({ userCode: null, verificationUrl: null });
    expect(
      directiveView({
        ...base,
        progress: { stage: 'device-code', verificationUrl: 'http://evil.example' },
      })?.verificationUrl,
    ).toBeNull();
    // Only https on the provider sign-in hosts (openai.com, chatgpt.com, x.ai and their subdomains).
    for (const url of [
      'https://evil.example/device',
      'https://openai.com.evil.example/',
      'https://notx.ai/',
      'https://auth.openai.com:8443/',
      'https://user@auth.openai.com/',
    ]) {
      expect(
        directiveView({ ...base, progress: { stage: 'device-code', verificationUrl: url } })
          ?.verificationUrl,
        url,
      ).toBeNull();
    }
    for (const url of [
      'https://auth.openai.com/codex/device',
      'https://chatgpt.com/device',
      'https://accounts.x.ai/device',
      'https://x.ai/device',
    ]) {
      expect(
        directiveView({ ...base, progress: { stage: 'device-code', verificationUrl: url } })
          ?.verificationUrl,
        url,
      ).toBe(url);
    }
    expect(
      directiveView({
        ...base,
        status: 'done',
        progress: {
          stage: 'device-code',
          userCode: 'ABCD-1234',
          verificationUrl: 'https://x.example',
        },
        result: { provider: 'openai', status: 'ok' },
      }),
    ).toMatchObject({
      userCode: null,
      verificationUrl: null,
      terminal: true,
      result: { provider: 'openai', status: 'ok' },
    });
  });
  it('carries the safe failure message, and a cancel', () => {
    expect(
      directiveView({
        ...base,
        status: 'failed',
        result: { message: 'The provider refused the code.' },
      })?.message,
    ).toBe('The provider refused the code.');
    expect(directiveView({ ...base, status: 'timed-out' })?.message).toMatch(/timed out/);
    expect(
      directiveView({ ...base, status: 'failed', result: { error: 'cancelled', cancelled: true } }),
    ).toMatchObject({ cancelled: true, message: 'Cancelled.' });
    expect(
      directiveView({
        ...base,
        status: 'failed',
        result: { error: 'denied', code: 'access_denied' },
      }),
    ).toMatchObject({ cancelled: false, message: 'denied' });
  });
  it('is null for any other directive type', () => {
    expect(directiveView({ id: 'd2', type: 'run-diagnostic', status: 'done' })).toBeNull();
    expect(directiveView({ id: 'd3', type: 'restart', status: 'queued' })).toBeNull();
  });
});

describe('spokeTile (MS04)', () => {
  it('has one plain line per provider and never an email', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const tile = spokeTile(FLEET[0], NOW)!;
    expect(tile.lines.map((l) => [l.label, l.message])).toEqual([
      ['ChatGPT (OpenAI)', 'Sign-in needed. Ask your Pulse admin to sign in again.'],
      [
        'SuperGrok (xAI)',
        "Subscription limit reached until 2026-10-08 14:00 UTC. Your assistant uses Brightwire's pay-as-you-go models until then.",
      ],
    ]);
    expect(tile.canManage).toBe(false);
    expect(tile.lines.every((l) => l.accountEmail === null)).toBe(true);
    expect(JSON.stringify(tile)).not.toContain('@');
    expect(JSON.stringify(tile)).not.toContain('engineering');
  });
  it('says Signed in when ok, and flags stale', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const tile = spokeTile(
      {
        slug: 'x',
        reportedAt: '2026-10-08T10:00:00Z',
        stale: true,
        agents: [{ agentId: 'main', providers: [{ provider: 'openai', status: 'ok' }] }],
      },
      NOW,
    )!;
    expect(tile.lines[0].message).toBe('Signed in');
    expect(tile.stale).toBe(true);
  });
  it('is null when nothing was reported', () => {
    expect(spokeTile({ slug: 'x', reportedAt: null, stale: false, agents: [] })).toBeNull();
    expect(spokeTile(null)).toBeNull();
  });
  it("gives the spoke's pulse-admins the account email, the not-connected providers and canManage (MS04b)", () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const tile = spokeTile(
      {
        slug: 'x',
        reportedAt: '2026-10-08T11:55:00Z',
        stale: false,
        agents: [
          {
            agentId: 'main',
            providers: [
              { provider: 'openai-codex', status: 'ok', accountEmail: 'owner@x.example' },
            ],
          },
        ],
      },
      NOW,
      { admin: true },
    )!;
    expect(tile.canManage).toBe(true);
    expect(tile.lines.map((l) => [l.kind, l.connected, l.accountEmail, l.message])).toEqual([
      ['openai', true, 'owner@x.example', 'Signed in'],
      ['xai', false, null, "Not connected. Your assistant uses Brightwire's pay-as-you-go models."],
    ]);
    // Nothing reported yet: an admin can still connect both.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const empty = spokeTile({ slug: 'x', reportedAt: null, stale: false, agents: [] }, NOW, {
      admin: true,
    })!;
    expect(empty.lines.map((l) => [l.provider, l.connected])).toEqual([
      ['openai', false],
      ['xai', false],
    ]);
    // Sign-in needed reads differently for the admin who can fix it.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(spokeTile(FLEET[0], NOW, { admin: true })!.lines[0].message).toBe(
      'Sign-in needed. Sign in again to keep using your subscription.',
    );
    expect(spokeTile(null, NOW, { admin: true })).toBeNull();
  });
});

describe('spokeSignInAgent', () => {
  const t = (agents: ModelAuthTenant['agents']): ModelAuthTenant => ({
    slug: 'x',
    reportedAt: null,
    stale: false,
    agents,
  });
  it('always signs in main (shared auth store), even when a pilot agent holds its own sign-in', () => {
    expect(spokeSignInAgent(null)).toBe('main');
    expect(spokeSignInAgent(t([]))).toBe('main');
    // Brightwire 2026-10-08: only oauth-pilot had an agent-local sign-in; the seats read main's shared store.
    expect(
      spokeSignInAgent(
        t([{ agentId: 'oauth-pilot', providers: [{ provider: 'xai', status: 'ok' }] }]),
      ),
    ).toBe('main');
    expect(
      spokeSignInAgent(
        t([{ agentId: 'assistant', providers: [{ provider: 'openai-codex', status: 'missing' }] }]),
      ),
    ).toBe('main');
  });
});

describe('pulseActor and spokeDirectiveReason (MS04b)', () => {
  it("sends the session user's email and name, or nothing", () => {
    expect(pulseActor({ email: ' admin@x.example ', name: 'Ana\nAdmin' })).toEqual({
      email: 'admin@x.example',
      name: 'Ana Admin',
    });
    expect(pulseActor({ email: 'admin@x.example' })).toEqual({ email: 'admin@x.example' });
    expect(pulseActor({ email: 'not-an-email', name: 'x' })).toBeNull();
    expect(pulseActor({ email: `${'a'.repeat(200)}@x.example` })).toBeNull();
    expect(pulseActor(null)).toBeNull();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(pulseActor({ email: 'a@x.example', name: 'n'.repeat(300) })!.name).toHaveLength(200);
    expect(spokeDirectiveReason('model-auth-login', 'admin@x.example')).toBe(
      'Spoke Pulse sign-in by admin@x.example',
    );
    expect(spokeDirectiveReason('model-auth-refresh', null)).toBe(
      'Spoke Pulse status refresh by a Pulse admin',
    );
  });
});

describe('hub-assistant unified model-auth helpers', () => {
  it('recognizes cursor, claude, and codex kinds while keeping anthropic non-signable', () => {
    expect([
      providerKind('cursor'),
      providerKind('cursor-agent'),
      providerKind('claude'),
      providerKind('claude-code'),
      providerKind('codex'),
      providerKind('anthropic'),
    ]).toEqual(['cursor', 'cursor', 'claude', 'claude', 'openai', null]);
  });

  it('builds cursor, claude, codex, and clear-cooldown directives', () => {
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: 'main', provider: 'cursor' }),
    ).toEqual({
      ok: true,
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'cursor/cursor-browser-link' },
    });
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: 'main', provider: 'claude' }),
    ).toEqual({
      ok: true,
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'claude/claude-code-oauth' },
    });
    expect(
      buildModelAuthDirective({ type: 'model-auth-login', agentId: 'main', provider: 'codex' }),
    ).toEqual({
      ok: true,
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'openai/openai-device-code' },
    });
    expect(
      buildModelAuthDirective({
        type: 'model-auth-clear-cooldown',
        agentId: 'main',
        profileId: 'claude:ops@example.test',
      }),
    ).toEqual({
      ok: true,
      type: 'model-auth-clear-cooldown',
      params: { agentId: 'main', profileId: 'claude:ops@example.test' },
    });
    expect(
      buildModelAuthDirective({
        type: 'model-auth-clear-cooldown',
        agentId: 'main',
        profileId: 'anthropic:bad',
      }).ok,
    ).toBe(false);
  });

  it('preserves long PKCE verificationUrl for browser-link and awaiting-code stages on allowlisted hosts only', () => {
    const longCursorUrl = `https://cursor.com/loginDeepControl?challenge=${'a'.repeat(600)}`;
    const cursorView = directiveView({
      id: 'd-cursor',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: { stage: 'browser-link', verificationUrl: longCursorUrl },
    });
    expect(cursorView).toMatchObject({
      stage: 'browser-link',
      verificationUrl: longCursorUrl,
      userCode: null,
    });

    const claudeView = directiveView({
      id: 'd-claude',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://claude.ai/oauth/authorize?code_challenge=xyz',
      },
    });
    expect(claudeView).toMatchObject({
      stage: 'awaiting-code',
      verificationUrl: 'https://claude.ai/oauth/authorize?code_challenge=xyz',
      userCode: null,
    });

    const claudeComView = directiveView({
      id: 'd-claude-com',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://claude.com/cai/oauth/authorize?code=true&code_challenge=xyz',
      },
    });
    expect(claudeComView).toMatchObject({
      stage: 'awaiting-code',
      verificationUrl: 'https://claude.com/cai/oauth/authorize?code=true&code_challenge=xyz',
      userCode: null,
    });

    const badHost = directiveView({
      id: 'd-bad',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: { stage: 'awaiting-code', verificationUrl: 'https://claude.ai.evil.example/auth' },
    });
    expect(badHost?.verificationUrl).toBeNull();
  });

  it('supports Google Antigravity CLI on hub-assistant only and allows accounts.google.com verification links', () => {
    expect(AUTH_CHOICES.antigravity).toBe('antigravity/antigravity-oauth');
    expect(providerLabel('antigravity')).toBe('Google Antigravity');
    expect(normalizeAssistantProvider('antigravity')).toBe('antigravity');
    expect(normalizeAssistantProvider('agy')).toBe('antigravity');
    expect(normalizeAssistantProvider('google-antigravity')).toBe('antigravity');
    expect(providerKind('agy')).toBe('antigravity');
    expect(SPOKE_PROVIDER_KINDS).not.toContain('antigravity');

    const loginBuilt = buildModelAuthDirective({
      type: 'model-auth-login',
      agentId: 'main',
      provider: 'antigravity',
    });
    expect(loginBuilt).toEqual({
      ok: true,
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'antigravity/antigravity-oauth' },
    });

    const agyView = directiveView({
      id: 'd-agy',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=test',
      },
    });
    expect(agyView).toMatchObject({
      stage: 'awaiting-code',
      verificationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=test',
      userCode: null,
    });

    const badAgyHost = directiveView({
      id: 'd-agy-bad',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://accounts.google.com.evil.example/auth',
      },
    });
    expect(badAgyHost?.verificationUrl).toBeNull();
  });
});
