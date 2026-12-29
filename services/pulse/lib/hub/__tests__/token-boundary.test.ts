/**
 * HP02: the hub admin's access and refresh tokens never reach the browser. Client modules may not import the
 * token modules (only types), the token accessor is `server-only`, and what the Queue hands to the client (the
 * read model and the decision gate) holds no token.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApprovalActionCard } from '@/components/hub/approval-action-card';
import { AutoModeToggle } from '@/components/hub/auto-mode-toggle';
import { decisionGate, QueueView } from '@/components/hub/queue-view';
import { SupportView } from '@/components/hub/support-view';
import { loadQueue } from '../queue';
import { loadSupportOverview } from '../support';
import { json, REQUESTS } from './fixtures';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TOKEN_MODULES =
  /from\s+["'](?:@\/lib\/hub\/(?:human-token|human-session|control-api|decision|approvals)|@\/lib\/human\/(?:token|session)|@\/lib\/integrations\/credential-(?:entry|gate)|@\/lib\/auth|\.\.?\/[^"']*(?:human-token|human-session|human\/token|human\/session|credential-entry|credential-gate))["']/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (['node_modules', '.next', '__tests__'].includes(name)) return [];
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe('token boundary', () => {
  it('no client module imports a token module except for types', () => {
    const offenders: string[] = [];
    for (const f of ['app', 'components', 'lib'].flatMap((d) => files(join(ROOT, d)))) {
      const text = readFileSync(f, 'utf8');
      if (!/^\s*["']use client["']/.test(text)) continue;
      for (const line of text.split('\n')) {
        if (TOKEN_MODULES.test(line) && !/^\s*import\s+type\s/.test(line))
          offenders.push(`${relative(ROOT, f)}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the token accessors and approval executor are server-only (hub and spoke)', () => {
    for (const f of [
      'lib/hub/human-token.ts',
      'lib/hub/approvals.ts',
      'lib/human/token.ts',
      'lib/integrations/credential-gate.ts',
    ]) {
      expect(readFileSync(join(ROOT, f), 'utf8'), f).toMatch(/^import ['"]server-only['"];/);
    }
  });

  it('the Queue model and markup carry no token', async () => {
    const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/requests') return json(REQUESTS);
      if (path === '/api/tenants') return json([{ slug: 'brightwire' }]);
      return json([]);
    }) as unknown as typeof fetch;
    const model = await loadQueue({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_service',
      humanToken: HUMAN,
      fetchImpl,
    });
    const gate = decisionGate({ admin: true, humanState: 'active' });
    const html = renderToStaticMarkup(createElement(QueueView, { model, view: 'waiting', gate }));
    for (const out of [JSON.stringify(model), JSON.stringify(gate), html]) {
      expect(out).not.toContain('SIGNATURE-HUMAN');
      expect(out).not.toContain('axh_pulse_service');
    }
    expect(html).toContain('>Approve</button>');
  });

  it('SupportView, AutoModeToggle, and ApprovalActionCard markup carry no bearer token', async () => {
    const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.support-admin.SIGNATURE-SUPPORT-HUMAN';
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/hub/support/overview') {
        return json({
          generatedAt: '2026-12-29T12:00:00Z',
          truncated: false,
          platformRepo: 'example-org/axle',
          kpis: {
            openCount: 1,
            awaitingAdminApproval: 1,
            inProgressCount: 0,
            resolvedCount: 0,
            escalatedCount: 0,
            timeToFirstResponseMs: { median: 60_000, p95: 60_000, sample: 1 },
            timeToResolutionMs: { median: null, p95: null, sample: 0 },
            resolutionVolume: { autoResolved: 0, adminApproved: 0, other: 0 },
            escalationRate: { escalated: 0, total: 1, ratio: 0 },
          },
          tickets: [
            {
              id: 'tkt-sec-1',
              slug: 'acme',
              status: 'needs-human',
              queueState: 'needs-admin',
              category: 'ops',
              severity: 'low',
              createdAt: '2026-12-29T11:00:00Z',
              pendingApproval: {
                approvalId: 'req:tkt-sec-1',
                action: 'support.resolve',
                riskTier: 'low',
                requiresConfirmationStep: false,
                scope: { tenant: 'acme', resource: 'request:tkt-sec-1' },
                summary: 'Resolve ticket',
                payloadHash: 'sha256:1234567890abcdef',
                expiresAt: '2099-12-29T12:00:00Z',
              },
            },
          ],
        });
      }
      return json([]);
    }) as unknown as typeof fetch;

    const overview = await loadSupportOverview({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_service',
      humanToken: HUMAN,
      fetchImpl,
    });
    const supportHtml = renderToStaticMarkup(
      createElement(SupportView, { model: overview, sessionState: 'active' }),
    );
    const toggleHtml = renderToStaticMarkup(
      createElement(AutoModeToggle, { initialResult: null, surface: 'pulse-support' }),
    );
    const approval =
      overview.overview.ok && overview.overview.data.rows[0]?.pendingApproval
        ? overview.overview.data.rows[0].pendingApproval
        : null;
    if (!approval) throw new Error('expected normalized approval');
    const cardHtml = renderToStaticMarkup(
      createElement(ApprovalActionCard, { approval, surface: 'pulse-chat' }),
    );
    for (const out of [JSON.stringify(overview), supportHtml, toggleHtml, cardHtml]) {
      expect(out).not.toContain('SIGNATURE-SUPPORT-HUMAN');
      expect(out).not.toContain('axh_pulse_service');
    }
  });
});
