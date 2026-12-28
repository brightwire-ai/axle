import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { websiteMode } from '@/lib/modules';
import { WebsiteReview } from './website-review';
import { WebsiteSetup } from './website-setup';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Website · Pulse',
  description: 'Review the dev website, what changed, and what production serves.',
};

/**
 * Website review (docs/plan/pulse-website-review-plan.md 2.4, PRD F1-F12).
 * Server wrapper: flag gate (404 when off), session check; without the site
 * module the page is the "Set up the website" state (WR17, PRD S1). Every read
 * goes through /api/website/* to the Control API.
 */
export default async function WebsitePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const mode = websiteMode();
  if (mode === 'off') notFound();
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fwebsite');
  const cfg = getConfig();
  const sp = await searchParams;
  if (mode === 'setup') {
    const setup = typeof sp.setup === 'string' && /^[a-z-]{1,40}$/.test(sp.setup) ? sp.setup : null;
    const setupRequest =
      typeof sp.setupRequest === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sp.setupRequest)
        ? sp.setupRequest
        : null;
    return (
      <WebsiteSetup
        tenantName={cfg.tenant.displayName}
        canRequest={Boolean(user)}
        setup={setup}
        trackRequestId={setupRequest}
      />
    );
  }
  const requestParam =
    typeof sp.request === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(sp.request) ? sp.request : null;
  const stepupNotice =
    sp.stepup === 'expired'
      ? 'That confirmation expired or was opened in another tab. Start the approval again below.'
      : null;
  return (
    <WebsiteReview
      tenant={{ slug: cfg.tenant.slug, displayName: cfg.tenant.displayName }}
      pulseUrl={cfg.tenant.publicUrl ?? null}
      pageGroups={cfg.website.pageGroups}
      controlApiConfigured={cfg.controlApi.tokenPresent}
      trackRequestId={requestParam}
      stepupNotice={stepupNotice}
    />
  );
}
