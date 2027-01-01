import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import {
  GITHUB_GREEN_MODES,
  GITHUB_HUB_BOT_LANES,
  GITHUB_PRESET_IDS,
  GITHUB_SPOKE_LANES,
  GITHUB_YELLOW_MODES,
  type GithubGovernancePresetId,
  type GithubGreenMode,
  type GithubHubBotLaneMode,
  type GithubSpokeLaneMode,
  type GithubYellowMode,
  type ProposeGithubGovernanceInput,
} from '@/lib/github-governance';
import { proposeGithubGovernancePr } from '@/lib/hub/github-governance';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). No pull request was opened; try again in a moment.';

/**
 * #2325 Owner-gated draft policy PR route on Hub Pulse (`/api/hub/github/governance/propose-pr`).
 * Hub mode only, same-origin JSON only (CSRF), Pulse admin role only, human token only.
 * Refuses buildout red-PR auto-merge or codingAgents loosening (403).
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
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { error: 'request body must be an object' },
      { status: 400, headers: NO_STORE },
    );
  }

  if (body.preset === 'buildout') {
    return NextResponse.json(
      {
        error:
          'buildout preset allowing bot auto-merge on red PRs requires explicit owner policy change and is refused',
      },
      { status: 403, headers: NO_STORE },
    );
  }
  const rawTiers =
    body.tiers && typeof body.tiers === 'object' && !Array.isArray(body.tiers)
      ? (body.tiers as Record<string, unknown>)
      : undefined;
  if (rawTiers?.red !== undefined && rawTiers.red !== 'owner_only') {
    return NextResponse.json(
      { error: 'tier:red remains permanently locked to owner_only' },
      { status: 403, headers: NO_STORE },
    );
  }
  const rawLanes =
    body.lanes && typeof body.lanes === 'object' && !Array.isArray(body.lanes)
      ? (body.lanes as Record<string, unknown>)
      : undefined;
  if (rawLanes?.codingAgents !== undefined && rawLanes.codingAgents !== 'draft_only') {
    return NextResponse.json(
      { error: 'codingAgents lane remains permanently locked to draft_only' },
      { status: 403, headers: NO_STORE },
    );
  }

  const input: ProposeGithubGovernanceInput = {};
  if (body.preset !== undefined) {
    const preset = GITHUB_PRESET_IDS.find((v) => v === body.preset) as
      | GithubGovernancePresetId
      | undefined;
    if (!preset) {
      return NextResponse.json(
        { error: `preset must be one of ${GITHUB_PRESET_IDS.join(', ')}` },
        { status: 400, headers: NO_STORE },
      );
    }
    input.preset = preset;
  }
  if (rawTiers) {
    const tiers: ProposeGithubGovernanceInput['tiers'] = {};
    if (rawTiers.green !== undefined) {
      const green = GITHUB_GREEN_MODES.find((v) => v === rawTiers.green) as
        | GithubGreenMode
        | undefined;
      if (!green) {
        return NextResponse.json(
          { error: 'invalid tiers.green mode' },
          { status: 400, headers: NO_STORE },
        );
      }
      tiers.green = green;
    }
    if (rawTiers.yellow !== undefined) {
      const yellow = GITHUB_YELLOW_MODES.find((v) => v === rawTiers.yellow) as
        | GithubYellowMode
        | undefined;
      if (!yellow) {
        return NextResponse.json(
          { error: 'invalid tiers.yellow mode' },
          { status: 400, headers: NO_STORE },
        );
      }
      tiers.yellow = yellow;
    }
    if (Object.keys(tiers).length) input.tiers = tiers;
  }
  if (rawLanes) {
    const lanes: ProposeGithubGovernanceInput['lanes'] = {};
    if (rawLanes.maintenanceSpoke !== undefined) {
      const maintenanceSpoke = GITHUB_SPOKE_LANES.find((v) => v === rawLanes.maintenanceSpoke) as
        | GithubSpokeLaneMode
        | undefined;
      if (!maintenanceSpoke) {
        return NextResponse.json(
          { error: 'invalid lanes.maintenanceSpoke mode' },
          { status: 400, headers: NO_STORE },
        );
      }
      lanes.maintenanceSpoke = maintenanceSpoke;
    }
    if (rawLanes.hubAdminBot !== undefined) {
      const hubAdminBot = GITHUB_HUB_BOT_LANES.find((v) => v === rawLanes.hubAdminBot) as
        | GithubHubBotLaneMode
        | undefined;
      if (!hubAdminBot) {
        return NextResponse.json(
          { error: 'invalid lanes.hubAdminBot mode' },
          { status: 400, headers: NO_STORE },
        );
      }
      lanes.hubAdminBot = hubAdminBot;
    }
    if (Object.keys(lanes).length) input.lanes = lanes;
  }
  if (body.mergePacingMinutes !== undefined) {
    const pacing = Number(body.mergePacingMinutes);
    if (!Number.isInteger(pacing) || pacing < 0 || pacing > 1440) {
      return NextResponse.json(
        { error: 'mergePacingMinutes must be an integer between 0 and 1440' },
        { status: 400, headers: NO_STORE },
      );
    }
    input.mergePacingMinutes = pacing;
  }
  if (typeof body.reason === 'string') input.reason = body.reason;

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }

  const result = await proposeGithubGovernancePr({ humanToken: access.token }, input);
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
