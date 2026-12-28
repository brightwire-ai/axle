import type {
  PublishRunnerAppScope,
  PublishRunnerAppStatus,
  PublishRunnerConvertResult,
  PublishRunnerDiscoverResult,
} from '@/lib/publish-runner-app';
import {
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse server-side Control API client for the Azure publish-runner GitHub App
 * Manifest wizard (/admin/github, #2607). All routes are `human-only`.
 */
export async function loadHubPublishRunnerStatus(
  opts: HubClientOptions = {},
): Promise<HubResult<PublishRunnerAppStatus>> {
  const client = hubClient(opts);
  const res = await client.read<PublishRunnerAppStatus>('/api/hub/github/publish-runner/status');
  if (!res.ok) return res;
  const raw = res.data;
  if (!raw || typeof raw.step !== 'string' || !raw.secrets || typeof raw.secrets !== 'object') {
    return { ok: false, status: 502, notice: 'Publish runner status response was malformed.' };
  }
  return { ok: true, data: raw };
}

export async function convertHubPublishRunnerManifest(
  opts: HubWriteOptions,
  input: { code: string; org?: string; scope?: PublishRunnerAppScope },
): Promise<HubWriteResult<PublishRunnerConvertResult>> {
  const payload: Record<string, unknown> = { code: input.code };
  if (input.org) payload.org = input.org;
  if (input.scope) payload.scope = input.scope;
  return hubWrite<PublishRunnerConvertResult>(
    opts,
    '/api/hub/github/publish-runner/convert',
    payload,
  );
}

export async function discoverHubPublishRunnerInstallation(
  opts: HubWriteOptions,
  input: { org?: string; installationId?: string } = {},
): Promise<HubWriteResult<PublishRunnerDiscoverResult>> {
  const payload: Record<string, unknown> = {};
  if (input.org) payload.org = input.org;
  if (input.installationId) payload.installationId = input.installationId;
  return hubWrite<PublishRunnerDiscoverResult>(
    opts,
    '/api/hub/github/publish-runner/discover-installation',
    payload,
  );
}
