// Atomic runner admission (agent runner work topology, plan unit 1; PRD agent-runner-work-topology
// F3, F4, F13, N1). The Control API owns exactly the execution lease and the runner ledger; this
// module is the create path's admission half, extracted from runners.js so every later topology unit
// extends admission without touching that file.
//
// The active lease is (slug, card_id, branch) over queued | running | partial.
// dispatch_generation is recorded on the row and is not part of that key, so a
// second generation cannot be active on the same card and branch. Two things hold
// the invariant:
//   - the partial unique index runners_active_lease_idx (schema.sql) across processes: a concurrent
//     insert of a held key fails with 23505 and the loser is answered below;
//   - the in-process gate below, which serializes admissions of one lease scope inside this process
//     so a burst of identical dispatches collapses to one row, one Job and no losing-side spend even
//     before the index is reached (F3's 100-dispatch case).
//
// Generations (F4): every admitted execution joins the next generation of its lease scope; a
// generation binds the normalized card hash, the dispatch owner and the resolved branch, and the
// next admitted row records supersedes_runner_id. Concurrent admissions of one generation resolve
// deterministically: an unchanged brief (same hash) is handed the existing runner — the idempotent
// answer — while a changed brief is refused with 409, because a changed brief without a generation
// transition would put two different executions on one lease.
//
// All gates here run before any model or media fetch (F13): a refused or losing admission emits no
// bootstrap token, Job, runner report or audit line.

import { HttpError } from './http.js';

// The states that hold a lease (plan 4.3). `needs-input` releases the lease without ending the
// card (it resumes on the owner's answer) and `cancelled` releases it terminally; the terminal
// states never hold the lease past their transition.
export const RUNNER_ACTIVE_STATES = Object.freeze(['queued', 'running', 'partial']);
export const RUNNER_LEASE_RELEASED_STATES = Object.freeze(['needs-input', 'cancelled']);
export const RUNNER_TERMINAL_STATES = Object.freeze([
  'succeeded',
  'failed',
  'timed-out',
  'cancelled',
]);
// The seats that may own a dispatch generation (F2). Routing stays Engineering-owned until the
// adaptive route ships (plan 4.8), so an unrecognized requester maps to engineering.
export const DISPATCH_OWNERS = Object.freeze(['main', 'engineering']);
// The runner kinds admission may dispatch (F13; chart key runners.topology.kinds / RUNNER_KINDS).
// `edit` is today's coding runner; `scout` (unit 6) and `review` (unit 10) are in the allowlist from
// here but nothing dispatches them until their Job templates and modules land, so the seam is inert.
export const RUNNER_KINDS = Object.freeze(['edit', 'scout', 'review']);

/**
 * The dispatch owner of a run (F2), from the requester the row is recorded with: an engineering or
 * main persona names its seat; everything else (other hub personas, tenant personas, humans, the
 * bare hub token for the purposes of a card's ownership) is engineering-owned, matching today's
 * routing. Mirrors the backfill CASE in schema.sql.
 */
export function resolveDispatchOwner(requester) {
  const who = String(requester || '');
  if (/[:/]engineering$/i.test(who)) return 'engineering';
  if (/[:/]main$/i.test(who) || who === 'hub') return 'main';
  return 'engineering';
}

function leaseScope({ slug, cardId, branch }) {
  return {
    slug: String(slug || ''),
    cardId: cardId == null ? null : String(cardId),
    branch: String(branch || ''),
  };
}

function leaseKey(scope) {
  return `${scope.slug}\u0000${scope.cardId}\u0000${scope.branch}`;
}

function sameBrief(a, b) {
  return (a == null ? '' : String(a)) === (b == null ? '' : String(b));
}

/**
 * The rows of one lease scope, newest first. dispatch_generation is the primary key: it is the
 * admission ordinal of the scope, so it orders the rows even when created_at ties (two inserts in
 * one clock tick — a real Postgres microsecond or the test pool's millisecond); created_at and id
 * only break ties between same-generation rows (pre-lease duplicates backfilled as generation 1).
 * Pulled whole and reduced in JS so the same statement runs on Postgres and the test pool: the next
 * generation is 1 + max(dispatch_generation), and the newest row is what the next generation
 * supersedes. Rows from before the column existed count as generation 1 (the schema's default and
 * backfill).
 */
async function leaseRows(pool, scope) {
  const { rows } = await pool.query(
    `SELECT id, status, card_hash AS "cardHash", dispatch_generation AS "dispatchGeneration" FROM runners
     WHERE slug = $1 AND card_id = $2 AND branch = $3 ORDER BY dispatch_generation DESC, created_at DESC, id ASC`,
    [scope.slug, scope.cardId, scope.branch],
  );
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    cardHash: r.cardHash ?? null,
    generation: Number(r.dispatchGeneration) || 1,
  }));
}

/**
 * The active (queued | running | partial) row of one lease scope, or null. This is the row a losing
 * admission is handed back to (F3's idempotent answer) or refused against (F4).
 */
export async function activeRunnerForLease(pool, scope) {
  const rows = (await leaseRows(pool, scope)).filter((r) =>
    RUNNER_ACTIVE_STATES.includes(r.status),
  );
  return rows[0] || null;
}

/**
 * The active (queued | running | partial) row for a card or its root card lineage across all
 * branches, or null. Used to resolve cross-process `runners_active_card_idx` collisions.
 */
export async function activeRunnerForCard(pool, { slug, cardId = null, rootCardId = null }) {
  const slugStr = String(slug || '');
  const cid = cardId == null ? null : String(cardId);
  const rid = rootCardId == null ? cid : String(rootCardId);
  if (!cid && !rid) return null;
  const seen = new Set();
  const candidates = [];
  const collect = async (col, val) => {
    if (!val) return;
    const { rows } = await pool.query(
      `SELECT id, branch, status, card_id AS "cardId", root_card_id AS "rootCardId", card_hash AS "cardHash", dispatch_generation AS "dispatchGeneration"
       FROM runners
       WHERE slug = $1 AND ${col} = $2
       ORDER BY dispatch_generation DESC, created_at DESC, id ASC`,
      [slugStr, val],
    );
    for (const r of rows || []) {
      if (!r?.id || seen.has(r.id)) continue;
      if (!RUNNER_ACTIVE_STATES.includes(r.status)) continue;
      seen.add(r.id);
      candidates.push({
        id: r.id,
        branch: r.branch ?? null,
        status: r.status,
        cardId: r.cardId ?? null,
        rootCardId: r.rootCardId ?? null,
        cardHash: r.cardHash ?? null,
        generation: Number(r.dispatchGeneration) || 1,
      });
    }
  };
  await collect('root_card_id', rid);
  if (cid) await collect('card_id', cid);
  if (rid && rid !== cid) await collect('card_id', rid);
  return candidates[0] || null;
}

/**
 * Resolve a lost admission race against the row that won it (F3, F4): an unchanged brief is handed
 * the existing runner; a changed brief is refused because it would need the generation transitioned
 * (cancel/redirect, unit 8) rather than joined.
 */
export async function resolveLeaseCollision(pool, scope) {
  const active = await activeRunnerForLease(pool, scope);
  if (!active) return null;
  if (sameBrief(active.cardHash, scope.cardHash)) return active;
  throw new HttpError(
    409,
    `card ${scope.cardId} generation ${active.generation} is already running on branch ${scope.branch} from a different brief; ` +
      'an unchanged re-dispatch returns that runner — edit the card and transition the generation (cancel or redirect) to dispatch the changed one',
  );
}

// In-process admission gates:
// - `gates`: one per (slug, cardId, branch) lease scope
// - `cardGates`: one per (slug, cardId) card scope (prevents cross-branch active duplicates & retry races)
// - `issueGates`: global per canonicalIssue so concurrent cross-spoke admissions serialize cleanly
// Strict lock order: issue gate -> sorted card gates -> lease gate so cycles are impossible.
// No database connection or transaction is ever held across these gates, network fetches,
// or nested pool queries — cross-process serialization is enforced by the partial unique
// indexes (runners_active_card_idx, runners_active_lease_idx, runners_active_issue_idx, and
// issue_ownership_global_active_idx).
export function createGateRegistry() {
  return {
    gates: new Map(),
    cardGates: new Map(),
    issueGates: new Map(),
  };
}

const defaultRegistry = createGateRegistry();

function cardGateKey(slug, cardId) {
  return `${slug}\u0000${cardId}`;
}

function issueGateKey(_slug, canonicalIssue) {
  return String(canonicalIssue);
}

async function acquireGate(map, key) {
  while (map.has(key)) {
    await map.get(key);
  }
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  map.set(key, gate);
  return () => {
    map.delete(key);
    release();
  };
}

async function acquireCardGates(map, slug, ids) {
  const keys = [
    ...new Set(ids.filter((v) => v != null && String(v) !== '').map((v) => cardGateKey(slug, v))),
  ].sort();
  const releases = [];
  try {
    for (const key of keys) {
      releases.push(await acquireGate(map, key));
    }
    return () => {
      for (let i = releases.length - 1; i >= 0; i -= 1) releases[i]();
    };
  } catch (err) {
    for (let i = releases.length - 1; i >= 0; i -= 1) releases[i]();
    throw err;
  }
}

/**
 * Admit one execution of a lease scope (the create path's lease half).
 *
 * `insert({ generation, supersedesRunnerId })` performs the actual row insert — media fetches, the
 * bootstrap token and the INSERT — inside the gate, so the loser of a race emits nothing. It returns
 * whatever the caller wants back for the admitted row (the runner id).
 *
 * Returns `{ kind: 'admitted', runner: <insert result> }` when this call won, or
 * `{ kind: 'existing', runner: <the active row's id> }` when an identical concurrent admission had
 * already won (F3's idempotent answer — the caller returns that record and adds no spend). Cardless
 * briefs (no cardId) never take a lease: they are admitted straight away.
 */
export async function resolveIssueCollision(
  pool,
  { slug, canonicalIssue, cardId = null, branch = null },
) {
  if (!canonicalIssue) return null;
  const { rows } = await pool.query(
    `SELECT id, slug, card_id AS "cardId", branch, card_hash AS "cardHash", dispatch_owner AS "dispatchOwner"
     FROM runners WHERE canonical_issue = $1 AND status IN ('queued', 'running', 'partial')
     ORDER BY created_at DESC LIMIT 1`,
    [canonicalIssue],
  );
  const active = rows[0];
  if (!active) return null;
  if (
    active.slug === slug &&
    cardId &&
    active.cardId === cardId &&
    branch &&
    active.branch === branch
  ) {
    return null;
  }
  throw new HttpError(
    409,
    `issue ${canonicalIssue} already has an active runner ${active.id} on card ${active.cardId || 'unknown'} (owner ${active.dispatchOwner || active.slug || 'unknown'})`,
  );
}

export async function admitExecution(
  pool,
  {
    slug,
    cardId,
    rootCardId = null,
    branch,
    cardHash = null,
    canonicalIssue = null,
    ownershipGeneration = null,
    ownershipCheck = null,
    dispatchGate = null,
    allowIdempotentShortCircuit = true,
    gateRegistry = null,
  },
  insert,
) {
  if (typeof insert !== 'function') throw new Error('admission needs an insert callback');
  const registry = gateRegistry || defaultRegistry;
  const scope = {
    ...leaseScope({ slug, cardId, branch }),
    rootCardId: rootCardId == null ? null : String(rootCardId),
    cardHash: cardHash == null ? null : String(cardHash),
    canonicalIssue: canonicalIssue == null ? null : String(canonicalIssue),
    ownershipGeneration: ownershipGeneration == null ? null : Number(ownershipGeneration),
  };
  if (!scope.cardId || !scope.branch) {
    // Cardless briefs (site preview pushes, direct creates) never take a lease.
    return {
      kind: 'admitted',
      runner: await insert({
        generation: 1,
        supersedesRunnerId: null,
        client: pool,
        canonicalIssue: scope.canonicalIssue,
        ownershipGeneration: scope.ownershipGeneration,
        dispatchOutcome: null,
        isRetry: false,
      }),
    };
  }
  const releaseIssue = scope.canonicalIssue
    ? await acquireGate(registry.issueGates, issueGateKey(scope.slug, scope.canonicalIssue))
    : null;
  let releaseCards = null;
  let releaseLease = null;
  try {
    releaseCards = await acquireCardGates(registry.cardGates, scope.slug, [
      scope.cardId,
      scope.rootCardId,
    ]);
    releaseLease = await acquireGate(registry.gates, leaseKey(scope));
    // Preserve idempotent adoption of an active same-brief lease BEFORE running external
    // ownership reads so an unchanged re-dispatch returns the active runner even if its own
    // open draft PR or a transient GitHub failure would fail ownership verification.
    if (allowIdempotentShortCircuit === true) {
      const existingActive = await activeRunnerForLease(pool, scope);
      if (existingActive && sameBrief(existingActive.cardHash, scope.cardHash)) {
        return { kind: 'existing', runner: existingActive.id };
      }
    }
    let gateResult = null;
    if (typeof dispatchGate === 'function') {
      gateResult = await dispatchGate({ client: pool });
      if (gateResult?.adoptRunnerId) {
        return { kind: 'existing', runner: gateResult.adoptRunnerId };
      }
    }
    if (typeof ownershipCheck === 'function') {
      try {
        await ownershipCheck({ client: pool, generation: null, supersedesRunnerId: null });
      } catch (ownershipErr) {
        if (typeof gateResult?.onOwnershipError === 'function') {
          gateResult.onOwnershipError(ownershipErr);
        }
        throw ownershipErr;
      }
    }
    // An active row already holds this lease. Do not invent a generation for it:
    // the same brief is the existing runner, a changed brief is 409. This holds
    // for a later call in this process and for a call that can see the committed
    // row from another process. The partial unique indexes are the backstop when
    // both calls read before either insert commits.
    const active = await resolveLeaseCollision(pool, scope);
    if (active) return { kind: 'existing', runner: active.id };
    await resolveIssueCollision(pool, scope);
    const rows = await leaseRows(pool, scope);
    const generation = 1 + rows.reduce((max, r) => Math.max(max, r.generation), 0);
    const supersedesRunnerId = rows[0]?.id || null;
    const runner = await insert({
      generation,
      supersedesRunnerId,
      client: pool,
      canonicalIssue: scope.canonicalIssue,
      ownershipGeneration: scope.ownershipGeneration,
      dispatchOutcome: gateResult?.decision || null,
      isRetry: gateResult?.isRetry === true,
      gateResult,
    });
    return { kind: 'admitted', runner };
  } finally {
    if (releaseLease) releaseLease();
    if (releaseCards) releaseCards();
    if (releaseIssue) releaseIssue();
  }
}

/**
 * Serialize gateway subagent admission using the same `issueGates -> cardGates` lock order as
 * `admitExecution`, running dispatch reconciliation before ownership verification so active
 * same-hash subagents are adopted idempotently.
 */
export async function admitSubagent(
  pool,
  {
    slug,
    cardId,
    rootCardId = null,
    canonicalIssue = null,
    ownershipCheck = null,
    dispatchGate = null,
    gateRegistry = null,
  },
  start,
) {
  if (typeof start !== 'function') throw new Error('subagent admission needs a start callback');
  const registry = gateRegistry || defaultRegistry;
  const slugStr = String(slug || '');
  const cid = cardId == null ? null : String(cardId);
  const rid = rootCardId == null ? null : String(rootCardId);
  const issueKey = canonicalIssue == null ? null : String(canonicalIssue);

  const releaseIssue = issueKey
    ? await acquireGate(registry.issueGates, issueGateKey(slugStr, issueKey))
    : null;
  let releaseCards = null;
  try {
    releaseCards = await acquireCardGates(registry.cardGates, slugStr, [cid, rid]);
    let gateResult = null;
    if (typeof dispatchGate === 'function') {
      gateResult = await dispatchGate({ client: pool });
      if (gateResult?.adoptRecord || gateResult?.adoptRunnerId) {
        return {
          kind: 'existing',
          runner: gateResult.adoptRecord || { id: gateResult.adoptRunnerId },
        };
      }
    }
    if (typeof ownershipCheck === 'function') {
      try {
        await ownershipCheck({ client: pool });
      } catch (ownershipErr) {
        if (typeof gateResult?.onOwnershipError === 'function') {
          gateResult.onOwnershipError(ownershipErr);
        }
        throw ownershipErr;
      }
    }
    const result = await start({
      isRetry: gateResult?.isRetry === true,
      dispatchOutcome: gateResult?.decision || null,
      gateResult,
    });
    return { kind: 'admitted', runner: result };
  } finally {
    if (releaseCards) releaseCards();
    if (releaseIssue) releaseIssue();
  }
}

/**
 * The unique-index backstop for cross-process races (23505 on runners_active_card_idx,
 * runners_active_lease_idx, or runners_active_issue_idx): answer with the row that won the
 * key — same brief handed back, changed brief/branch/issue refused — or fail closed with a
 * deterministic 409 when unresolved.
 */
export async function resolveUniqueViolation(
  pool,
  err,
  {
    slug,
    cardId,
    rootCardId = null,
    branch,
    cardHash = null,
    canonicalIssue = null,
    hasExplicitSubmission = false,
  },
) {
  if (err?.code !== '23505') throw err;
  if (err?.constraint === 'runners_active_card_idx') {
    const active = await activeRunnerForCard(pool, { slug, cardId, rootCardId });
    if (
      active &&
      !hasExplicitSubmission &&
      active.branch === branch &&
      sameBrief(active.cardHash, cardHash)
    ) {
      return active.id;
    }
    if (active) {
      throw new HttpError(
        409,
        `dispatch held for card ${cardId || 'unknown'} (active runner ${active.id} already holds this card on branch ${active.branch || 'unknown'})`,
        {
          code: 'dispatch_outcome_hold',
          hold: true,
          action: hasExplicitSubmission ? 'wait' : 'adopt',
          outcome: 'active',
          reason: hasExplicitSubmission ? 'runner-active' : 'late-acceptance',
          runnerId: active.id,
          attempts: null,
          retriesLeft: null,
          attemptsStatus: 'unknown',
          retriesLeftStatus: 'unknown',
        },
      );
    }
    throw new HttpError(
      409,
      `card ${cardId || 'unknown'} already has an active runner (unresolved after a card race)`,
      { code: 'dispatch_outcome_hold', hold: true },
    );
  }
  if (err?.constraint === 'runners_active_issue_idx' && canonicalIssue) {
    await resolveIssueCollision(pool, { slug, canonicalIssue, cardId, branch });
    if (cardId && branch) {
      const scope = {
        ...leaseScope({ slug, cardId, branch }),
        cardHash: cardHash == null ? null : String(cardHash),
      };
      const active = await resolveLeaseCollision(pool, scope);
      if (active) return active.id;
    }
    throw new HttpError(409, `issue ${canonicalIssue} already has an active runner`);
  }
  // Only the lease index resolves here: a 23505 from any other constraint (the bootstrap hash key,
  // say) is somebody else's invariant and is rethrown untouched.
  if (err?.constraint !== 'runners_active_lease_idx') throw err;
  const scope = {
    ...leaseScope({ slug, cardId, branch }),
    cardHash: cardHash == null ? null : String(cardHash),
  };
  const active = await resolveLeaseCollision(pool, scope);
  if (active) return active.id;
  throw new HttpError(
    409,
    `card ${scope.cardId} already has an active runner on branch ${scope.branch} (generation unresolved after a lease race)`,
  );
}
