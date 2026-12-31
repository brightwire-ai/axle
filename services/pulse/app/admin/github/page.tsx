import { notFound, redirect } from 'next/navigation';
import {
  type DeploymentAppCallbackNotice,
  DeploymentAppCard,
} from '@/components/github/deployment-app-card';
import { GithubGovernanceView } from '@/components/github/github-governance-view';
import { PlatformCapabilitiesCard } from '@/components/github/platform-capabilities-card';
import {
  type PublishRunnerCallbackNotice,
  PublishRunnerWizardCard,
} from '@/components/github/publish-runner-wizard-card';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { loadHubDeploymentGithubAppStatus } from '@/lib/hub/deployment-github-app';
import { redirectExpiredHubSession } from '@/lib/hub/gate';
import { loadHubGithubGovernance } from '@/lib/hub/github-governance';
import { hubCaller } from '@/lib/hub/human-token';
import { loadHubPlatformCapabilities } from '@/lib/hub/platform-capabilities';
import { loadHubPublishRunnerStatus } from '@/lib/hub/publish-runner-app';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'GitHub governance · Pulse' };

const SUBTITLE =
  'Tracked repository status, merge velocity, owner-gated auto-merge policy PRs, and GitOps platform capability opt-ins.';

const ERROR_MESSAGES: Record<string, string> = {
  session_required: 'Sign in again as a hub admin to finish saving the GitHub App credentials.',
  convert_failed:
    'GitHub App manifest conversion failed or expired. Restart Step 1 to generate a fresh link.',
  install_discovery_failed:
    'Could not find the GitHub App installation yet. Finish installing the App, then click Discover.',
};

function buildCallbackNotice(
  params: Record<string, string | string[] | undefined> | undefined,
): PublishRunnerCallbackNotice | null {
  if (!params) return null;
  const pick = (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : '');
  const state = pick('publish_runner');
  if (state === 'app_created') {
    const slug = pick('app_slug').replace(/[^A-Za-z0-9-]/g, '');
    return {
      kind: 'success',
      message: slug
        ? `GitHub App ${slug} created and credentials stored server-side. Continue with Step 2 to install it on your content repo(s).`
        : 'GitHub App created and credentials stored server-side. Continue with Step 2 to install it.',
    };
  }
  if (state === 'installed') {
    const id = pick('installation_id').replace(/[^0-9]/g, '');
    return {
      kind: 'success',
      message: id
        ? `Installation ID ${id} saved. Continue with Step 3 below to open the fleet opt-in PR.`
        : 'Installation ID saved. Continue with Step 3 below to open the fleet opt-in PR.',
    };
  }
  const errKey = pick('publish_runner_error');
  if (errKey && errKey in ERROR_MESSAGES) {
    return { kind: 'error', message: ERROR_MESSAGES[errKey] };
  }
  return null;
}

function buildDeploymentCallbackNotice(
  params: Record<string, string | string[] | undefined> | undefined,
): DeploymentAppCallbackNotice | null {
  if (!params) return null;
  const pick = (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : '');
  if (pick('deployment_app') === 'app_created') {
    const slug = pick('app_slug').replace(/[^A-Za-z0-9-]/g, '');
    return {
      kind: 'success',
      message: slug
        ? `Deployment GitHub App ${slug} created and staged for verification. Install it on the expected repositories and click Discover & Verify to store all credentials together.`
        : 'Deployment GitHub App created and staged for verification. Install it and click Discover & Verify to store all credentials together.',
    };
  }
  const errKey = pick('deployment_app_error');
  if (errKey && errKey in ERROR_MESSAGES) {
    return { kind: 'error', message: ERROR_MESSAGES[errKey] };
  }
  return null;
}

/**
 * Hub Pulse GitHub Governance page (/admin/github, #2325, #2506, #2607).
 * Hub mode only (404 on spokes), Pulse admin (`hub-admins`) only.
 * Always renders the Azure publish runner wizard and Platform capabilities card even when
 * `githubGovernance.enabled` is currently false so owners can bootstrap from the UI.
 */
export default async function HubGithubGovernancePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Fgithub');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="GitHub governance" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const resolvedParams = searchParams ? await searchParams : undefined;
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/admin/github');
  }
  const clientOpts = caller.humanToken ? { humanToken: caller.humanToken } : {};
  const [res, capsRes, publishRunnerRes, deploymentAppRes] = await Promise.all([
    loadHubGithubGovernance(clientOpts),
    loadHubPlatformCapabilities(clientOpts),
    loadHubPublishRunnerStatus(clientOpts),
    loadHubDeploymentGithubAppStatus(clientOpts),
  ]);
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="GitHub governance" subtitle={SUBTITLE}>
        <a href="/admin" className="text-sm font-semibold text-brand-purple underline">
          Back to Admin
        </a>
      </HubHeader>
      <DeploymentAppCard
        status={deploymentAppRes.ok ? deploymentAppRes.data : null}
        errorNotice={deploymentAppRes.ok ? null : deploymentAppRes.notice}
        callbackNotice={buildDeploymentCallbackNotice(resolvedParams)}
      />
      <PublishRunnerWizardCard
        status={publishRunnerRes.ok ? publishRunnerRes.data : null}
        errorNotice={publishRunnerRes.ok ? null : publishRunnerRes.notice}
        callbackNotice={buildCallbackNotice(resolvedParams)}
      />
      <PlatformCapabilitiesCard
        data={capsRes.ok ? capsRes.data : null}
        errorNotice={capsRes.ok ? null : capsRes.notice}
        proposeUrl="/api/hub/github/capabilities/propose-pr"
      />
      <GithubGovernanceView
        dashboard={res.ok ? res.data : null}
        errorNotice={res.ok ? null : res.notice}
        proposeUrl="/api/hub/github/governance/propose-pr"
      />
    </div>
  );
}
