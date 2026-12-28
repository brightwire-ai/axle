import {
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
} from './control-api';

/**
 * Hub Pulse merge-permissions read & draft-PR model (AX13 v1/v2, PRD hub-admin-assistant-kit 9.14 & 9.15).
 * Reads `GET /api/hub/merge-permissions` and proposes draft fleet PRs via
 * `POST /api/hub/merge-permissions/propose-pr` as the signed-in hub admin (`human-only`).
 */

export type AssistantClassAMode = 'never' | 'plan' | 'auto_when_green';
export type AssistantClassBMode = 'never' | 'plan_own' | 'plan';

export const ASSISTANT_CLASS_A_MODES: readonly AssistantClassAMode[] = [
  'never',
  'plan',
  'auto_when_green',
];
export const ASSISTANT_CLASS_B_MODES: readonly AssistantClassBMode[] = [
  'never',
  'plan_own',
  'plan',
];

export interface MergePermissionCellSource {
  file: string;
  symbol: string;
}

export interface MergePermissionCell {
  mode: string;
  label: string;
  enforcement: 'enforced' | 'guidance';
  locked: boolean;
  source: MergePermissionCellSource;
}

export interface MergePermissionColumn {
  id: string;
  label: string;
}

export interface MergePermissionRow {
  id: string;
  label: string;
  cells: Record<string, MergePermissionCell>;
}

export interface MergePermissionsMatrix {
  columns: MergePermissionColumn[];
  rows: MergePermissionRow[];
  protectedPaths: string[];
  resolvedSha: string;
  mergeClassesSha: string;
  kitVersion: string;
  securityFloorVersion: string;
  stale: boolean;
  readAt: string;
  sources: {
    mergeClassesPath: string;
    adminPolicyPath: string;
    serverRule: string;
  };
}

export interface ProposeMergePermissionsInput {
  class_a: AssistantClassAMode;
  class_b: AssistantClassBMode;
  reason?: string;
}

export interface ProposeMergePermissionsResult {
  pr: {
    number: number;
    url: string;
    branch: string;
    draft: boolean;
    reused: boolean;
  };
  before: {
    class_a: AssistantClassAMode;
    class_b: AssistantClassBMode;
  };
  pending: {
    class_a: AssistantClassAMode;
    class_b: AssistantClassBMode;
  };
  resolvedSha: string;
  proposedResolvedSha: string;
}

export async function loadMergePermissions(
  opts: HubClientOptions = {},
): Promise<HubResult<MergePermissionsMatrix>> {
  const client = hubClient(opts);
  const res = await client.read<MergePermissionsMatrix>('/api/hub/merge-permissions');
  if (!res.ok) return res;
  const raw = res.data;
  if (!raw || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
    return { ok: false, status: 502, notice: 'Merge permissions response was malformed.' };
  }
  return {
    ok: true,
    data: {
      columns: raw.columns,
      rows: raw.rows,
      protectedPaths: Array.isArray(raw.protectedPaths) ? raw.protectedPaths : [],
      resolvedSha: String(raw.resolvedSha || ''),
      mergeClassesSha: String(raw.mergeClassesSha || ''),
      kitVersion: String(raw.kitVersion || ''),
      securityFloorVersion: String(raw.securityFloorVersion || 'v1'),
      stale: Boolean(raw.stale),
      readAt: String(raw.readAt || ''),
      sources: {
        mergeClassesPath: String(raw.sources?.mergeClassesPath || 'policies/merge-classes.yaml'),
        adminPolicyPath: String(raw.sources?.adminPolicyPath || 'policies/hub-admin.yaml'),
        serverRule: String(
          raw.sources?.serverRule || 'services/control-api/src/repomerge.js#assertCanMerge',
        ),
      },
    },
  };
}

export async function proposeMergePermissionsPr(
  opts: HubWriteOptions,
  input: ProposeMergePermissionsInput,
): Promise<HubWriteResult<ProposeMergePermissionsResult>> {
  const payload: Record<string, unknown> = {
    class_a: input.class_a,
    class_b: input.class_b,
  };
  if (typeof input.reason === 'string' && input.reason.trim()) {
    payload.reason = input.reason.trim();
  }
  return hubWrite<ProposeMergePermissionsResult>(
    opts,
    '/api/hub/merge-permissions/propose-pr',
    payload,
  );
}
