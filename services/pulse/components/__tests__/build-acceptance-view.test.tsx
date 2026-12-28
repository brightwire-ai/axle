/**
 * Component rendering tests for BuildAcceptanceView (PL F9, Q5(c), unit L309).
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BuildAcceptanceView } from '@/components/build-acceptance-view';
import type {
  BuildAcceptanceLine,
  BuildAcceptanceRecord,
  BuildAcceptanceViewer,
} from '@/lib/build-acceptance';

const SHA_V1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_V2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f98765432';
const REQUESTER = 'requester@example.com';

const LINES: BuildAcceptanceLine[] = [
  { id: 'A1', text: 'Shows open cards grouped by owner', status: 'pass', evidence: 'ci:schema#14' },
  { id: 'A2', text: 'Shows empty state when zero cards match', status: 'not_run', evidence: null },
  { id: 'A3', text: 'Shows error notice on failed query', status: 'fail', evidence: 'check#15' },
];

const PENDING_RECORD: BuildAcceptanceRecord = {
  slug: 'acme',
  buildId: 'build-42',
  commitSha: SHA_V1,
  requester: REQUESTER,
  acceptedBy: null,
  verifiedVia: null,
  role: null,
  status: 'pending',
  accepted: false,
  voidedByCommit: null,
  target: 'dashboard',
  acceptanceLines: LINES,
  acceptedAt: null,
  updatedAt: null,
};

const REQUESTER_VIEWER: BuildAcceptanceViewer = {
  email: REQUESTER,
  id: 'kc-req',
  roles: ['spoke-user'],
  canAccept: true,
  role: 'requester',
};

const APPROVER_VIEWER: BuildAcceptanceViewer = {
  email: 'admin@example.com',
  id: 'kc-admin',
  roles: ['spoke-admin'],
  canAccept: true,
  role: 'tenant_approver',
};

const OTHER_VIEWER: BuildAcceptanceViewer = {
  email: 'other@example.com',
  id: 'kc-other',
  roles: ['spoke-user'],
  canAccept: false,
  role: null,
};

describe('BuildAcceptanceView (L309)', () => {
  it('shows Accept control, target, commit SHA, and acceptance lines with evidence marks for the requester', () => {
    const html = renderToStaticMarkup(
      <BuildAcceptanceView
        buildId="build-42"
        target="dashboard"
        currentCommitSha={SHA_V1}
        requester={REQUESTER}
        acceptanceLines={LINES}
        initialAcceptance={PENDING_RECORD}
        viewer={REQUESTER_VIEWER}
      />,
    );

    expect(html).toContain('data-testid="accept-build-button"');
    expect(html).toContain('Accept commit a1b2c3d4');
    expect(html).toContain('dashboard');
    expect(html).toContain(SHA_V1);
    expect(html).toContain('A1');
    expect(html).toContain('Shows open cards grouped by owner');
    expect(html).toContain('ci:schema#14');
    expect(html).toContain('Pass');
    expect(html).toContain('Not run');
    expect(html).toContain('Fail');
    expect(html).toContain('Awaiting acceptance');
  });

  it('shows Accept control for an authorized tenant approver', () => {
    const html = renderToStaticMarkup(
      <BuildAcceptanceView
        buildId="build-42"
        target="dashboard"
        currentCommitSha={SHA_V1}
        requester={REQUESTER}
        acceptanceLines={LINES}
        initialAcceptance={PENDING_RECORD}
        viewer={APPROVER_VIEWER}
      />,
    );

    expect(html).toContain('data-testid="accept-build-button"');
    expect(html).toContain('Accept commit a1b2c3d4');
  });

  it('hides the Accept control for another signed-in user', () => {
    const html = renderToStaticMarkup(
      <BuildAcceptanceView
        buildId="build-42"
        target="dashboard"
        currentCommitSha={SHA_V1}
        requester={REQUESTER}
        acceptanceLines={LINES}
        initialAcceptance={PENDING_RECORD}
        viewer={OTHER_VIEWER}
      />,
    );

    expect(html).not.toContain('data-testid="accept-build-button"');
    expect(html).toContain('data-testid="acceptance-readonly-note"');
    expect(html).toContain(REQUESTER);
  });

  it('renders accepted summary without Accept button when current commit is accepted', () => {
    const accepted: BuildAcceptanceRecord = {
      ...PENDING_RECORD,
      status: 'accepted',
      accepted: true,
      acceptedBy: REQUESTER,
      verifiedVia: 'pulse_session',
      role: 'requester',
      acceptedAt: '2026-12-10T19:30:00.000Z',
    };
    const html = renderToStaticMarkup(
      <BuildAcceptanceView
        buildId="build-42"
        target="dashboard"
        currentCommitSha={SHA_V1}
        requester={REQUESTER}
        acceptanceLines={LINES}
        initialAcceptance={accepted}
        viewer={REQUESTER_VIEWER}
      />,
    );

    expect(html).toContain('data-testid="acceptance-recorded-summary"');
    expect(html).toContain('Accepted by');
    expect(html).toContain(REQUESTER);
    expect(html).not.toContain('data-testid="accept-build-button"');
  });

  it('renders voided banner and allows re-acceptance on newer commit only for requester/approver', () => {
    const voided: BuildAcceptanceRecord = {
      ...PENDING_RECORD,
      status: 'voided',
      accepted: false,
      commitSha: SHA_V1,
      voidedByCommit: SHA_V2,
      acceptedBy: REQUESTER,
      verifiedVia: 'pulse_session',
      role: 'requester',
      acceptedAt: '2026-12-10T19:00:00.000Z',
    };

    const forRequester = renderToStaticMarkup(
      <BuildAcceptanceView
        buildId="build-42"
        target="dashboard"
        currentCommitSha={SHA_V2}
        requester={REQUESTER}
        acceptanceLines={LINES}
        initialAcceptance={voided}
        viewer={REQUESTER_VIEWER}
      />,
    );
    expect(forRequester).toContain('data-testid="acceptance-voided-banner"');
    expect(forRequester).toContain('Voided by newer commit');
    expect(forRequester).toContain('a1b2c3d4');
    expect(forRequester).toContain('f0e1d2c3');
    expect(forRequester).toContain('data-testid="accept-build-button"');
    expect(forRequester).toContain('Accept commit f0e1d2c3');

    const forOther = renderToStaticMarkup(
      <BuildAcceptanceView
        buildId="build-42"
        target="dashboard"
        currentCommitSha={SHA_V2}
        requester={REQUESTER}
        acceptanceLines={LINES}
        initialAcceptance={voided}
        viewer={OTHER_VIEWER}
      />,
    );
    expect(forOther).toContain('data-testid="acceptance-voided-banner"');
    expect(forOther).not.toContain('data-testid="accept-build-button"');
  });
});
