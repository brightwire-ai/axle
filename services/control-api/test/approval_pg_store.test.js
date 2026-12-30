import assert from 'node:assert/strict';
import test from 'node:test';
import { PgApprovalDecisionsStore } from '../src/approval-events.js';

function makeApprovalPool() {
  const pending = new Map();
  const decisions = new Map();
  const keyOf = (kind, id) => `${kind}:${id}`;

  function pendingRow(entry) {
    return {
      target_kind: entry.target_kind,
      target_id: entry.target_id,
      action_id: entry.action_id,
      payload_hash: entry.payload_hash,
      expires_at: entry.expires_at,
      card_id: entry.card_id,
      thread_ref: entry.thread_ref,
      summary: entry.summary,
      slug: entry.slug,
      cycle_key: entry.cycle_key,
      created_at: entry.created_at,
    };
  }

  return {
    async query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (text.startsWith('INSERT INTO approval_pending')) {
        const key = keyOf(params[0], params[1]);
        const existing = pending.get(key);
        const row = pendingRow({
          target_kind: params[0],
          target_id: params[1],
          action_id: params[2],
          payload_hash: params[3],
          expires_at: params[4],
          card_id: params[5],
          thread_ref: params[6],
          summary: params[7],
          slug: params[8],
          cycle_key: existing?.cycle_key || params[9],
          seen_at: params[10],
          created_at: existing?.created_at || params[11],
        });
        pending.set(key, row);
        return { rows: [row] };
      }
      if (text.startsWith('SELECT * FROM approval_pending WHERE')) {
        const row = pending.get(keyOf(params[0], params[1]));
        return { rows: row ? [row] : [] };
      }
      if (text.startsWith('SELECT * FROM approval_pending ORDER BY')) {
        return { rows: [...pending.values()].slice(0, params[0]) };
      }
      if (text.startsWith('DELETE FROM approval_pending')) {
        const key = keyOf(params[0], params[1]);
        const row = pending.get(key);
        if (
          text.includes('seen_at <') &&
          row &&
          !(String(row.seen_at || row.created_at) < String(params[2]))
        ) {
          return { rows: [], rowCount: 0 };
        }
        pending.delete(key);
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (text.startsWith('INSERT INTO approval_decisions')) {
        const row = {
          id: params[0],
          target_kind: params[1],
          target_id: params[2],
          action_id: params[3],
          tier_code: params[4],
          risk_tier: params[5],
          payload_hash: params[6],
          state: params[7],
          surface: params[8],
          approver_subject: params[9],
          approver_email: params[10],
          approver_client: params[11],
          mfa_verified: params[12],
          idempotency_key: params[13],
          note: params[14],
          audit_id: params[15],
          resume_event_id: params[16],
          expires_at: params[17],
          decided_at: params[18],
          resumed_at: params[19],
          card_id: params[20],
          thread_ref: params[21],
          summary: params[22],
          slug: params[23],
          cycle_key: params[24],
          created_at: params[25],
          updated_at: params[25],
        };
        if (row.idempotency_key) {
          for (const existing of decisions.values()) {
            if (existing.idempotency_key === row.idempotency_key) {
              const err = new Error('duplicate key');
              err.code = '23505';
              throw err;
            }
          }
        }
        if (row.state === 'approved' || row.state === 'rejected') {
          for (const existing of decisions.values()) {
            if (
              existing.target_kind === row.target_kind &&
              existing.target_id === row.target_id &&
              existing.cycle_key === row.cycle_key &&
              (existing.state === 'approved' || existing.state === 'rejected')
            ) {
              const err = new Error('duplicate key');
              err.code = '23505';
              throw err;
            }
          }
        }
        decisions.set(row.id, row);
        return { rows: [row] };
      }
      if (text.includes('FROM approval_decisions') && text.includes('idempotency_key = $1')) {
        const row = [...decisions.values()].find((item) => item.idempotency_key === params[0]);
        return { rows: row ? [row] : [] };
      }
      if (text.includes('FROM approval_decisions') && text.includes('target_kind = $1')) {
        const rows = [...decisions.values()]
          .filter((item) => item.target_kind === params[0] && item.target_id === params[1])
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return { rows: rows.slice(0, 1) };
      }
      if (text.startsWith('UPDATE approval_decisions')) {
        const row = decisions.get(params[0]);
        if (!row) return { rows: [] };
        if (params[1] != null) row.resume_event_id = params[1];
        if (params[2] != null) row.audit_id = params[2];
        if (params[3] != null) row.state = params[3];
        if (params[4] != null) row.resumed_at = params[4];
        if (params[3] === 'failed') row.idempotency_key = null;
        row.updated_at = params[5];
        return { rows: [row] };
      }
      throw new Error(`unexpected sql: ${text}`);
    },
  };
}

test('Pg store keeps one cycle key across re-listing and rejects a duplicate decided cycle', async () => {
  const store = new PgApprovalDecisionsStore(makeApprovalPool());
  const first = await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    cycleKey: 'cycle-a',
    now: '2026-12-30T00:00:00.000Z',
  });
  const again = await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    cycleKey: 'cycle-b',
    now: '2026-12-30T01:00:00.000Z',
  });
  assert.equal(again.cycleKey, first.cycleKey);
  assert.equal(again.createdAt, first.createdAt);
  const recorded = await store.recordDecision({
    id: 'd1',
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    tierCode: 'T2',
    riskTier: 'medium',
    state: 'approved',
    surface: 'pulse-assistant',
    cycleKey: first.cycleKey,
    idempotencyKey: 'k1',
    now: '2026-12-30T00:00:00.000Z',
  });
  assert.equal(recorded.ok, true);
  const dup = await store.recordDecision({
    id: 'd2',
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    tierCode: 'T2',
    riskTier: 'medium',
    state: 'approved',
    surface: 'pulse-assistant',
    cycleKey: first.cycleKey,
    idempotencyKey: 'k2',
    now: '2026-12-30T00:01:00.000Z',
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'already_decided');
});

test('Pg store marks a failed decision and releases its idempotency key for retry', async () => {
  const store = new PgApprovalDecisionsStore(makeApprovalPool());
  const recorded = await store.recordDecision({
    id: 'fail-1',
    targetKind: 'request',
    targetId: 'req-1',
    actionId: 'persona',
    tierCode: 'T2',
    riskTier: 'medium',
    state: 'approved',
    surface: 'pulse-assistant',
    cycleKey: '',
    idempotencyKey: 'retry-key',
    now: '2026-12-30T00:00:00.000Z',
  });
  assert.equal(recorded.ok, true);
  const failed = await store.updateResume('fail-1', {
    state: 'failed',
    now: '2026-12-30T00:00:01.000Z',
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.idempotencyKey, null);
  const retry = await store.recordDecision({
    id: 'fail-2',
    targetKind: 'request',
    targetId: 'req-1',
    actionId: 'persona',
    tierCode: 'T2',
    riskTier: 'medium',
    state: 'approved',
    surface: 'pulse-assistant',
    cycleKey: '',
    idempotencyKey: 'retry-key',
    now: '2026-12-30T00:00:02.000Z',
  });
  assert.equal(retry.ok, true);
});

test('Pg store allows a later card cycle after the previous cycle was decided', async () => {
  const store = new PgApprovalDecisionsStore(makeApprovalPool());
  await store.recordDecision({
    id: 'c1',
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    tierCode: 'T2',
    riskTier: 'medium',
    state: 'approved',
    surface: 'pulse-assistant',
    cycleKey: 'cycle-a',
    now: '2026-12-30T00:00:00.000Z',
  });
  const next = await store.recordDecision({
    id: 'c2',
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    tierCode: 'T2',
    riskTier: 'medium',
    state: 'approved',
    surface: 'pulse-assistant',
    cycleKey: 'cycle-b',
    now: '2026-12-30T02:00:00.000Z',
  });
  assert.equal(next.ok, true);
  assert.equal(next.decision.cycleKey, 'cycle-b');
});
