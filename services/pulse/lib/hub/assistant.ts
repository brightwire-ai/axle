/**
 * Server-side data loaders and admin actions for Hub Pulse `/assistant` (HAA phase 4d).
 *
 * Uses the signed-in hub admin's Keycloak token exclusively on the server (`human-only` routes).
 * OAuth tokens and Control API bearer tokens never leave this module.
 */

import { HUB_ASSISTANT_SLUG } from '@/lib/model-auth';
import { loadPendingApprovals } from './approvals';
import type { PendingApprovalItem } from './approvals-model';
import {
  type AssistantStatusPayload,
  buildHaaSubscriptions,
  type HaaSubscriptionItem,
  normalizeFailoverOrder,
  sanitizeAssistantStatus,
  TURN_ID_RE,
} from './assistant-model';
import {
  type HubClientOptions,
  type HubResult,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';
import { readTenantModelAuth } from './model-auth';

export interface HubAssistantModel {
  status: HubResult<AssistantStatusPayload>;
  subscriptions: HaaSubscriptionItem[];
  modelAuthReportedAt: string | null;
  modelAuthStale: boolean;
  modelAuthNotice: string | null;
  hubSlug: string;
  /** Pending verified approvals awaiting hub-admin sign-off (#70). */
  pendingApprovals?: HubResult<PendingApprovalItem[]>;
}

export function resolveHubSlug(env: Record<string, string | undefined> = process.env): string {
  const raw = (env.HUB_TENANT_SLUG ?? 'hub').trim().toLowerCase();
  return /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(raw) ? raw : 'hub';
}

export async function loadHubAssistant(
  opts: HubClientOptions & { includeEmail: boolean; hubSlug?: string; now?: number },
): Promise<HubAssistantModel> {
  const now = opts.now ?? Date.now();
  const hubSlug = opts.hubSlug ?? resolveHubSlug();
  const client = hubClient(opts);

  const [rawStatus, rawModelAuth, rawApprovals] = await Promise.all([
    client.read<unknown>('/api/hub/assistant/status'),
    readTenantModelAuth(HUB_ASSISTANT_SLUG, opts),
    loadPendingApprovals({ ...opts, status: 'pending', limit: 50 }),
  ]);

  let status: HubResult<AssistantStatusPayload>;
  if (!rawStatus.ok) {
    status = {
      ok: false,
      status: rawStatus.status,
      notice:
        rawStatus.status === 404
          ? 'The Control API does not serve Hub Admin Assistant status yet (404).'
          : rawStatus.notice,
    };
  } else {
    const clean = sanitizeAssistantStatus(rawStatus.data);
    status = clean
      ? { ok: true, data: clean }
      : {
          ok: false,
          status: 502,
          notice: 'Not available: the assistant status response was malformed.',
        };
  }

  const modelAuthData = rawModelAuth.ok ? rawModelAuth.data : null;
  const modelAuthNotice = rawModelAuth.ok
    ? null
    : rawModelAuth.status === 404
      ? null
      : rawModelAuth.notice;

  const statusData = status.ok ? status.data : null;
  const subscriptions = buildHaaSubscriptions({
    modelAuth: modelAuthData,
    status: statusData,
    order: normalizeFailoverOrder(modelAuthData?.failoverOrder ?? statusData?.failoverOrder),
    now,
  });

  const pendingApprovals: HubResult<PendingApprovalItem[]> =
    !rawApprovals.ok && rawApprovals.status === 404
      ? { ok: true, data: [] }
      : rawApprovals;

  return {
    status,
    subscriptions,
    modelAuthReportedAt: modelAuthData?.reportedAt ?? null,
    modelAuthStale: Boolean(modelAuthData?.stale),
    modelAuthNotice,
    hubSlug,
    pendingApprovals,
  };
}

export interface TurnReleaseResult {
  id: string;
  postId: string;
  status: string;
  action: 'release';
  released: boolean;
}

/** Release a claimed/stuck turn back to pending via `POST /api/hub/mentions` (`mention_queue_admin`). */
export async function releaseAssistantTurn(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  turnId: string,
): Promise<HubWriteResult<TurnReleaseResult>> {
  if (!TURN_ID_RE.test(turnId)) {
    return { ok: false, status: 400, notice: 'Invalid turn id.' };
  }
  return hubWrite<TurnReleaseResult>(opts, '/api/hub/mentions', {
    name: 'mention_queue_admin',
    arguments: { action: 'release', id: turnId },
  });
}
