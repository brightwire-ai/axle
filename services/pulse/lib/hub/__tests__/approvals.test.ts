import { describe, expect, it } from 'vitest';
import { sanitizeApprovalItem, sanitizeApprovalsModel } from '../approvals-model';

describe('approvals model', () => {
  it('drops unknown fields and keeps the approval id', () => {
    const item = sanitizeApprovalItem({
      approvalId: 'card:15',
      action: 'support',
      summary: 'Card 15',
      token: 'secret',
    });
    expect(item?.approvalId).toBe('card:15');
    expect(item && 'token' in item).toBe(false);
  });

  it('returns an empty list for a malformed payload', () => {
    expect(sanitizeApprovalsModel(null).approvals).toEqual([]);
  });
});
