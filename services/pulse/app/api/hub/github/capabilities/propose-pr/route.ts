import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { proposeHubPlatformCapabilitiesPr } from '@/lib/hub/platform-capabilities';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import {
  ANTIGRAVITY_TRANSPORTS,
  type AntigravityTransport,
  CAPABILITY_EMAIL_RE,
  CAPABILITY_K8S_NAME_RE,
  CAPABILITY_REPO_RE,
  CAPABILITY_RUNNER_LABEL_RE,
  type CapabilitiesProposalPatch,
  type ProposePlatformCapabilitiesInput,
} from '@/lib/platform-capabilities';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). No pull request was opened; try again in a moment.';

const ALLOWED_CAP_KEYS = new Set([
  'partnerTelemetry',
  'reviewAllSources',
  'githubPlatformExtensions',
  'antigravityDispatch',
  'agentProfiles',
  'spokeHandoffs',
  'githubGovernance',
  'publishRunner',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function bad(error: string) {
  return NextResponse.json({ error }, { status: 400, headers: NO_STORE });
}

function validateRepoArray(raw: unknown, label: string): string[] | string {
  if (!Array.isArray(raw)) return `${label} must be an array of owner/repo strings`;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !CAPABILITY_REPO_RE.test(item.trim())) {
      return `${label} entries must match owner/repo`;
    }
    out.push(item.trim());
  }
  return out;
}

function validateEmailArray(raw: unknown, label: string): string[] | string {
  if (!Array.isArray(raw)) return `${label} must be an array of email addresses`;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !CAPABILITY_EMAIL_RE.test(item.trim())) {
      return `${label} entries must be valid email addresses`;
    }
    out.push(item.trim().toLowerCase());
  }
  return out;
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: Set<string>, label: string) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return `unknown field ${label}.${k}`;
  }
  return null;
}

/**
 * #2506 Owner-gated GitOps fleet PR route on Hub Pulse (`/api/hub/github/capabilities/propose-pr`).
 * Hub mode only, same-origin JSON only (CSRF), Pulse admin role only, human token only.
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as unknown;
  if (!isPlainObject(body)) return bad('request body must be an object');
  const topErr = checkAllowedKeys(body, new Set(['capabilities', 'reason']), 'body');
  if (topErr) return bad(topErr);
  if (!isPlainObject(body.capabilities) || Object.keys(body.capabilities).length === 0) {
    return bad('capabilities object with at least one capability change is required');
  }
  const capKeyErr = checkAllowedKeys(body.capabilities, ALLOWED_CAP_KEYS, 'capabilities');
  if (capKeyErr) return bad(capKeyErr);

  const patch: CapabilitiesProposalPatch = {};
  const rawCaps = body.capabilities;

  for (const key of [
    'partnerTelemetry',
    'reviewAllSources',
    'agentProfiles',
    'spokeHandoffs',
  ] as const) {
    const val = rawCaps[key];
    if (val === undefined) continue;
    if (!isPlainObject(val)) return bad(`capabilities.${key} must be an object`);
    const err = checkAllowedKeys(val, new Set(['enabled']), `capabilities.${key}`);
    if (err) return bad(err);
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return bad(`capabilities.${key}.enabled must be a boolean`);
    }
    patch[key] = { ...(val.enabled !== undefined ? { enabled: val.enabled } : {}) };
  }

  if (rawCaps.githubPlatformExtensions !== undefined) {
    const val = rawCaps.githubPlatformExtensions;
    if (!isPlainObject(val)) return bad('capabilities.githubPlatformExtensions must be an object');
    const err = checkAllowedKeys(
      val,
      new Set(['enabled', 'subIssuesLinkEnabled']),
      'capabilities.githubPlatformExtensions',
    );
    if (err) return bad(err);
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return bad('capabilities.githubPlatformExtensions.enabled must be a boolean');
    }
    if (val.subIssuesLinkEnabled !== undefined && typeof val.subIssuesLinkEnabled !== 'boolean') {
      return bad('capabilities.githubPlatformExtensions.subIssuesLinkEnabled must be a boolean');
    }
    if (val.enabled === false && val.subIssuesLinkEnabled === true) {
      return bad(
        'githubPlatformExtensions.subIssuesLinkEnabled requires githubPlatformExtensions.enabled to be true',
      );
    }
    patch.githubPlatformExtensions = {
      ...(val.enabled !== undefined ? { enabled: val.enabled } : {}),
      ...(val.subIssuesLinkEnabled !== undefined
        ? { subIssuesLinkEnabled: val.subIssuesLinkEnabled }
        : {}),
    };
  }

  if (rawCaps.antigravityDispatch !== undefined) {
    const val = rawCaps.antigravityDispatch;
    if (!isPlainObject(val)) return bad('capabilities.antigravityDispatch must be an object');
    const err = checkAllowedKeys(
      val,
      new Set(['enabled', 'allowedRepos', 'transport']),
      'capabilities.antigravityDispatch',
    );
    if (err) return bad(err);
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return bad('capabilities.antigravityDispatch.enabled must be a boolean');
    }
    let allowedRepos: string[] | undefined;
    if (val.allowedRepos !== undefined) {
      const checked = validateRepoArray(
        val.allowedRepos,
        'capabilities.antigravityDispatch.allowedRepos',
      );
      if (typeof checked === 'string') return bad(checked);
      allowedRepos = checked;
    }
    let transport: AntigravityTransport | undefined;
    if (val.transport !== undefined) {
      const t = ANTIGRAVITY_TRANSPORTS.find((v) => v === val.transport);
      if (!t) return bad(`transport must be one of ${ANTIGRAVITY_TRANSPORTS.join(', ')}`);
      transport = t;
    }
    if (val.enabled === true && allowedRepos !== undefined && allowedRepos.length === 0) {
      return bad('antigravityDispatch.allowedRepos must list at least one owner/repo when enabled');
    }
    patch.antigravityDispatch = {
      ...(val.enabled !== undefined ? { enabled: val.enabled } : {}),
      ...(allowedRepos !== undefined ? { allowedRepos } : {}),
      ...(transport !== undefined ? { transport } : {}),
    };
  }

  if (rawCaps.githubGovernance !== undefined) {
    const val = rawCaps.githubGovernance;
    if (!isPlainObject(val)) return bad('capabilities.githubGovernance must be an object');
    const err = checkAllowedKeys(
      val,
      new Set(['enabled', 'trackedRepos', 'policyRepo', 'ownerEmails']),
      'capabilities.githubGovernance',
    );
    if (err) return bad(err);
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return bad('capabilities.githubGovernance.enabled must be a boolean');
    }
    let trackedRepos: string[] | undefined;
    if (val.trackedRepos !== undefined) {
      const checked = validateRepoArray(
        val.trackedRepos,
        'capabilities.githubGovernance.trackedRepos',
      );
      if (typeof checked === 'string') return bad(checked);
      trackedRepos = checked;
    }
    let policyRepo: string | undefined;
    if (val.policyRepo !== undefined) {
      if (typeof val.policyRepo !== 'string') {
        return bad('capabilities.githubGovernance.policyRepo must be a string');
      }
      const clean = val.policyRepo.trim();
      if (clean && !CAPABILITY_REPO_RE.test(clean)) {
        return bad('capabilities.githubGovernance.policyRepo must be empty or match owner/repo');
      }
      policyRepo = clean;
    }
    let ownerEmails: string[] | undefined;
    if (val.ownerEmails !== undefined) {
      const checked = validateEmailArray(
        val.ownerEmails,
        'capabilities.githubGovernance.ownerEmails',
      );
      if (typeof checked === 'string') return bad(checked);
      ownerEmails = checked;
    }
    if (val.enabled === true && trackedRepos !== undefined && trackedRepos.length === 0) {
      return bad('githubGovernance.trackedRepos must list at least one owner/repo when enabled');
    }
    if (val.enabled === true && ownerEmails !== undefined && ownerEmails.length === 0) {
      return bad('githubGovernance.ownerEmails must list at least one owner email when enabled');
    }
    patch.githubGovernance = {
      ...(val.enabled !== undefined ? { enabled: val.enabled } : {}),
      ...(trackedRepos !== undefined ? { trackedRepos } : {}),
      ...(policyRepo !== undefined ? { policyRepo } : {}),
      ...(ownerEmails !== undefined ? { ownerEmails } : {}),
    };
  }

  if (rawCaps.publishRunner !== undefined) {
    const val = rawCaps.publishRunner;
    if (!isPlainObject(val)) return bad('capabilities.publishRunner must be an object');
    const err = checkAllowedKeys(
      val,
      new Set(['enabled', 'runnerLabel', 'systemNamespace']),
      'capabilities.publishRunner',
    );
    if (err) return bad(err);
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return bad('capabilities.publishRunner.enabled must be a boolean');
    }
    let runnerLabel: string | undefined;
    if (val.runnerLabel !== undefined) {
      if (typeof val.runnerLabel !== 'string') {
        return bad('capabilities.publishRunner.runnerLabel must be a string');
      }
      const clean = val.runnerLabel.trim();
      if (clean && !CAPABILITY_RUNNER_LABEL_RE.test(clean)) {
        return bad('capabilities.publishRunner.runnerLabel is invalid');
      }
      runnerLabel = clean;
    }
    let systemNamespace: string | undefined;
    if (val.systemNamespace !== undefined) {
      if (typeof val.systemNamespace !== 'string') {
        return bad('capabilities.publishRunner.systemNamespace must be a string');
      }
      const clean = val.systemNamespace.trim();
      if (!CAPABILITY_K8S_NAME_RE.test(clean)) {
        return bad('capabilities.publishRunner.systemNamespace is invalid');
      }
      systemNamespace = clean;
    }
    patch.publishRunner = {
      ...(val.enabled !== undefined ? { enabled: val.enabled } : {}),
      ...(runnerLabel !== undefined ? { runnerLabel } : {}),
      ...(systemNamespace !== undefined ? { systemNamespace } : {}),
    };
  }

  const input: ProposePlatformCapabilitiesInput = { capabilities: patch };
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string') return bad('reason must be a string');
    input.reason = body.reason.slice(0, 500);
  }

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }

  const result = await proposeHubPlatformCapabilitiesPr({ humanToken: access.token }, input);
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 422, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
