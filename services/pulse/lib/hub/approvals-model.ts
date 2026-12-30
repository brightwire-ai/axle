/** Client-safe Hub Admin Assistant approval view models. No tokens. */

export interface ApprovalItem {
  approvalId: string;
  targetKind: string;
  targetId: string;
  action: string;
  riskTier: string;
  tierCode: string;
  requiresConfirmationStep: boolean;
  summary: string;
  status: string;
  expiresAt: string | null;
  payloadHash: string;
  cardId: string | null;
}

export interface ApprovalsModel {
  approvals: ApprovalItem[];
  notice: string | null;
}

export function sanitizeApprovalItem(raw: unknown): ApprovalItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const approvalId = typeof row.approvalId === 'string' ? row.approvalId : '';
  if (!approvalId) return null;
  return {
    approvalId,
    targetKind: typeof row.targetKind === 'string' ? row.targetKind : '',
    targetId: typeof row.targetId === 'string' ? row.targetId : '',
    action: typeof row.action === 'string' ? row.action : '',
    riskTier: typeof row.riskTier === 'string' ? row.riskTier : 'human-only',
    tierCode: typeof row.tierCode === 'string' ? row.tierCode : 'T3_VERIFIED',
    requiresConfirmationStep: row.requiresConfirmationStep === true,
    summary: typeof row.summary === 'string' ? row.summary.slice(0, 240) : '',
    status: typeof row.status === 'string' ? row.status : 'pending',
    expiresAt: typeof row.expiresAt === 'string' ? row.expiresAt : null,
    payloadHash: typeof row.payloadHash === 'string' ? row.payloadHash : '',
    cardId: typeof row.cardId === 'string' ? row.cardId : null,
  };
}

export function sanitizeApprovalsModel(raw: unknown): ApprovalsModel {
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const list = Array.isArray(body.approvals) ? body.approvals : [];
  return {
    approvals: list.map(sanitizeApprovalItem).filter((item): item is ApprovalItem => item !== null),
    notice: null,
  };
}
