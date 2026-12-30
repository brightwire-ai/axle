import 'server-only';
import {
  type ApprovalItem,
  type ApprovalsModel,
  sanitizeApprovalItem,
  sanitizeApprovalsModel,
} from './approvals-model';
import { hubClient, hubWrite } from './control-api';

export async function loadApprovals(
  opts: { humanToken?: string | null } = {},
): Promise<ApprovalsModel> {
  const client = hubClient({ humanToken: opts.humanToken });
  const result = await client.read<unknown>('/api/hub/approvals?status=pending&limit=50');
  if (!result.ok) return { approvals: [], notice: result.notice };
  return sanitizeApprovalsModel(result.data);
}

export async function loadApproval(
  id: string,
  opts: { humanToken?: string | null } = {},
): Promise<{ item: ApprovalItem | null; notice: string | null }> {
  const client = hubClient({ humanToken: opts.humanToken });
  const result = await client.read<unknown>(`/api/hub/approvals/${encodeURIComponent(id)}`);
  if (!result.ok) return { item: null, notice: result.notice };
  return { item: sanitizeApprovalItem(result.data), notice: null };
}

export async function decideApproval(
  id: string,
  decision: 'approve' | 'reject',
  body: Record<string, unknown>,
  opts: { humanToken?: string | null } = {},
) {
  const writeOpts = { humanToken: opts.humanToken };
  const path = `/api/hub/approvals/${encodeURIComponent(id)}/${decision}`;
  const first = await hubWrite(writeOpts, path, body);
  const confirmationId =
    !first.ok && first.details && typeof first.details.confirmationId === 'string'
      ? first.details.confirmationId
      : '';
  if (first.ok || first.status !== 403 || !confirmationId) return first;
  const accepted = await hubWrite(writeOpts, `/api/confirmations/${confirmationId}/accept`, {});
  if (!accepted.ok) return accepted;
  return hubWrite(writeOpts, path, { ...body, confirmationId });
}
