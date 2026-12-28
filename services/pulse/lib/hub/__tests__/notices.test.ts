/** HP18 plain-language notices: one helper owns the wording; scope names, routes and env vars never reach the text. */
import { describe, expect, it } from 'vitest';
import { HUMAN_REQUIRED, hubNotice, humanNotice, NOT_CONFIGURED, NOT_ROUTED } from '../control-api';
import { PLAIN, plainNotice, scopeWords, sectionNotice, tileNotice } from '../notices';

const TECH = /`|[a-z-]+:(?:read|approve)\b|CONTROL_API|HUB_ROUTES|\/api\/|\((?:401|403|404|503)/;

describe('plainNotice', () => {
  it("turns the card's example into plain words and keeps the scope as the detail", () => {
    const raw = hubNotice(403, null, { scope: 'fleet:read' });
    expect(raw).toBe('Not available: the Pulse token lacks `fleet:read`.');
    expect(plainNotice(raw)).toEqual({
      text: 'Not available yet: Pulse needs access to fleet data (ask the hub admin).',
      detail: raw,
    });
  });

  it('has plain wording for every notice the hub client produces', () => {
    const raws = [
      ...[
        'fleet:read',
        'audit:read',
        'tenants:read',
        'requests:read',
        'diagnostics:read',
        'releases:read',
        'telemetry:read',
        'runners:read',
      ].map((scope) => hubNotice(403, null, { scope })),
      hubNotice(403, null),
      hubNotice(401, null),
      hubNotice(404, null),
      hubNotice(503, { reason: 'argo is not configured' }),
      hubNotice(503, null),
      hubNotice(500, { error: 'boom' }),
      humanNotice(401, { error: 'audience' }),
      humanNotice(403, { error: 'scope requests:read required' }),
      NOT_CONFIGURED,
      NOT_ROUTED,
      HUMAN_REQUIRED,
      'Not available: the Control API did not answer.',
      'Not available: the Control API answered without JSON.',
      'Not available: the spend answer was malformed.',
      'Not available: the Pulse token lacks `runners:read` (or `reviews:post`).',
      "Not available: break-glass windows need a hub admin's `audit:read` (sign in as a member of `hub-admins`).",
      "Not available: break-glass windows are readable with the hub token or a human operator's `audit:read`; the Pulse service token cannot read them yet.",
    ];
    for (const raw of raws) {
      const p = plainNotice(raw);
      expect(p.text, raw).not.toMatch(TECH);
      expect(p.text.length, raw).toBeGreaterThan(10);
      if (TECH.test(raw)) expect(p.detail, raw).toBe(raw);
    }
  });

  it('keeps a 503 reason only when it is plain', () => {
    expect(plainNotice('Not available: argo is not configured (503).').text).toBe(
      'Not available right now: argo is not configured.',
    );
    expect(plainNotice('Not available: missing `ARGOCD_TOKEN` (503).').text).toBe(
      'Not available right now: a data source behind the hub is not set up.',
    );
  });

  it('passes plain text through with no detail and hides any unknown technical notice', () => {
    expect(plainNotice('Model sign-ins are visible to hub admins only.')).toEqual({
      text: 'Model sign-ins are visible to hub admins only.',
      detail: null,
    });
    expect(
      plainNotice(
        'Model sign-ins are visible to hub admins only. The Control API refused this (403).',
      ),
    ).toEqual({
      text: 'Model sign-ins are visible to hub admins only.',
      detail: 'Model sign-ins are visible to hub admins only. The Control API refused this (403).',
    });
    expect(plainNotice('Something odd with `x:read`')).toEqual({
      text: 'Not available right now. Details below.',
      detail: 'Something odd with `x:read`',
    });
    expect(plainNotice('')).toEqual({ text: 'Not available right now.', detail: null });
    expect(plainNotice(undefined).text).toBe('Not available right now.');
  });

  it('prefixes a section name', () => {
    expect(sectionNotice('Audit', hubNotice(403, null, { scope: 'audit:read' })).text).toBe(
      'Audit: Not available yet: Pulse needs access to audit records (ask the hub admin).',
    );
    expect(sectionNotice(undefined, 'Plain.').text).toBe('Plain.');
  });

  it('names scopes in words', () => {
    expect(scopeWords('fleet:read')).toBe('fleet data');
    expect(scopeWords('nonsense:read')).toBe('this data');
    expect(scopeWords(null)).toBe('this data');
  });

  it('fixed hints carry no technical text, their details do', () => {
    for (const p of Object.values(PLAIN)) {
      expect(p.text).not.toMatch(TECH);
      expect(p.text).not.toMatch(/hub-admins/);
      expect(p.detail).toBeTruthy();
    }
  });

  it('tile wording (Today) lives here too', () => {
    expect(tileNotice('Spend', { status: 403, notice: 'x' }, false)).toBe(
      'Spend unavailable — sign in as a hub admin.',
    );
    expect(tileNotice('Spend', { status: 0, notice: NOT_CONFIGURED }, true)).toBe(
      'Spend unavailable — the hub Control API is not configured for Pulse.',
    );
  });
});
