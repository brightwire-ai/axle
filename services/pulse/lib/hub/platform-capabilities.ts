import type {
  PlatformCapabilitiesResponse,
  ProposePlatformCapabilitiesInput,
  ProposePlatformCapabilitiesResult,
} from '@/lib/platform-capabilities';
import {
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse Platform Capabilities loader & owner-gated GitOps fleet PR helper (#2506).
 * Reads `GET /api/hub/github/capabilities` and proposes fleet `hub/values.yaml` PRs via
 * `POST /api/hub/github/capabilities/propose-pr` as the signed-in owner (`human-only`).
 */
export async function loadHubPlatformCapabilities(
  opts: HubClientOptions = {},
): Promise<HubResult<PlatformCapabilitiesResponse>> {
  const client = hubClient(opts);
  const res = await client.read<PlatformCapabilitiesResponse>('/api/hub/github/capabilities');
  if (!res.ok) return res;
  const raw = res.data;
  if (
    !raw ||
    typeof raw.fleetConfigured !== 'boolean' ||
    !raw.capabilities ||
    typeof raw.capabilities !== 'object'
  ) {
    return { ok: false, status: 502, notice: 'Platform capabilities response was malformed.' };
  }
  return { ok: true, data: raw };
}

export async function proposeHubPlatformCapabilitiesPr(
  opts: HubWriteOptions,
  input: ProposePlatformCapabilitiesInput,
): Promise<HubWriteResult<ProposePlatformCapabilitiesResult>> {
  const payload: Record<string, unknown> = {
    capabilities: input.capabilities,
  };
  if (typeof input.reason === 'string' && input.reason.trim()) {
    payload.reason = input.reason.trim();
  }
  return hubWrite<ProposePlatformCapabilitiesResult>(
    opts,
    '/api/hub/github/capabilities/propose-pr',
    payload,
  );
}
