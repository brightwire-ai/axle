/**
 * Board template of the spoke project workflow (agent-packs spoke-base/skills/board-conventions,
 * sections 1 and 2). The list names, the closed label set and their colours are spelled here once
 * so `planka_create_board_from_template` produces boards identical everywhere and the tests can
 * compare a board field by field. Colours are the Planka 2.x palette the legacy cookbooks verified
 * live (`indian-red`, present in early Planka docs, is rejected with 400 and is not here).
 */

import { resolveMaxTimeoutSeconds, runnerReadyDescription } from './plan-cards.js';

export const REVIEW_LIST_CANONICAL = 'Admin Review';
export const REVIEW_LIST_LEGACY = 'Human Review';

export const PROJECT_LISTS = [
  'Backlog',
  'In Progress',
  'QA',
  'Question',
  'Blockers',
  REVIEW_LIST_CANONICAL,
  'Done',
] as const;

function normalizeListName(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

export function isReviewListName(name: unknown): boolean {
  const norm = normalizeListName(name);
  return norm === 'admin review' || norm === 'human review';
}

/**
 * Resolve a target list for `planka_move_card`:
 * 1. Exact active list name match (case-insensitive trimmed).
 * 2. When requesting `Admin Review` or `Human Review` and no exact match exists, fall back to the
 *    board's sole active review list (`Admin Review` <-> `Human Review`).
 * 3. Refuse ambiguous mixed boards (2+ active review lists) without guessing.
 */
export function resolveMoveTargetList<T extends { id?: unknown; name?: unknown }>(
  activeLists: T[],
  requestedName: string,
): { list: T } | { error: 'ambiguous'; matches: T[] } | { error: 'not_found' } {
  const want = normalizeListName(requestedName);
  const exact = activeLists.find((l) => normalizeListName(l?.name) === want);
  if (exact) return { list: exact };
  if (isReviewListName(requestedName)) {
    const reviewLists = activeLists.filter((l) => isReviewListName(l?.name));
    if (reviewLists.length === 1) {
      // biome-ignore lint/style/noNonNullAssertion: length checked above
      return { list: reviewLists[0]! };
    }
    if (reviewLists.length > 1) return { error: 'ambiguous', matches: reviewLists };
  }
  return { error: 'not_found' };
}
export const WORKFLOW_LISTS = [
  'Backlog',
  'This Week',
  'In Progress',
  'Review',
  'Published',
] as const;

export const PLANKA_COLORS = [
  'berry-red',
  'pumpkin-orange',
  'lagoon-blue',
  'pink-tulip',
  'light-mud',
  'orange-peel',
  'bright-moss',
  'antique-blue',
  'dark-granite',
  'sunny-grass',
  'morning-sky',
  'light-orange',
  'midnight-blue',
  'tank-green',
  'gun-metal',
  'wet-moss',
  'desert-sand',
  'pirate-gold',
] as const;
export type PlankaColor = (typeof PLANKA_COLORS)[number];

/** The closed label set, in board-conventions order, with the colour every board gets. */
export const FIXED_LABELS: Record<string, PlankaColor> = {
  epic: 'midnight-blue',
  planning: 'antique-blue',
  'lane:persona': 'lagoon-blue',
  'lane:coder': 'dark-granite',
  'tier:budget': 'light-mud',
  'tier:premium': 'orange-peel',
  'artifact:doc': 'morning-sky',
  'artifact:deck': 'pink-tulip',
  'artifact:page': 'morning-sky',
  'artifact:dashboard': 'bright-moss',
  'artifact:dataset': 'wet-moss',
  'artifact:code': 'gun-metal',
  'risk:R0': 'sunny-grass',
  'risk:R1': 'light-orange',
  'risk:R2': 'berry-red',
  'needs-admin': 'pumpkin-orange',
  'over-estimate': 'orange-peel',
  stalled: 'berry-red',
  residual: 'tank-green',
  retro: 'lagoon-blue',
};

/** Legacy fixed-label colours kept for backward-compatible planka_add_label calls during migration. */
export const LEGACY_FIXED_LABELS: Record<string, PlankaColor> = {
  'needs-human': 'pumpkin-orange',
};

export const POSITION_STEP = 65536;
/** Positions computed upfront for a bulk insert (legacy pitfall: never re-read after each insert). */
export function positions(n: number): number[] {
  return Array.from({ length: n }, (_, i) => (i + 1) * POSITION_STEP);
}
/** Position after the last of `existing` (each carries `position`). */
export function nextPosition(existing: { position?: number | null }[]): number {
  const max = existing.reduce(
    (m, x) => Math.max(m, typeof x.position === 'number' ? x.position : 0),
    0,
  );
  return max + POSITION_STEP;
}

export const PLANNING_CARDS = [
  'P1 — Intake',
  'P2 — PRD',
  'P3 — Implementation plan',
  'P4 — Cards from plan',
] as const;

export interface EpicInput {
  archetype?: string;
  risk_class?: string;
  owner?: string;
  reviewer?: string;
  contributors?: string[];
  human?: string;
  origin?: string;
  estimate_usd?: number;
  cap_usd?: number;
  topology?: string;
  prd?: string;
  plan?: string;
}

/** EPIC description: the `## STATE` block (card-state.v1, status intake) followed by the standard sections. */
export function epicDescription(name: string, e: EpicInput = {}): string {
  const estimate = e.estimate_usd ?? null;
  const state: Record<string, unknown> = {
    card: 'EPIC',
    status: 'intake',
    archetype: e.archetype ?? 'other',
    risk_class: e.risk_class ?? 'R1',
    topology: e.topology ?? 'owner+reviewer',
    prd: e.prd ?? null,
    plan: e.plan ?? null,
    plan_lock_at: null,
    estimate_usd: estimate,
    cap_usd: e.cap_usd ?? (estimate != null ? Math.round(estimate * 1.5 * 100) / 100 : null),
    window_spend_usd: null,
    run_cost_monthly_usd: null,
    origin: e.origin ?? null,
    owner: e.owner ?? null,
    reviewer: e.reviewer ?? null,
    contributors: e.contributors ?? [],
    human: e.human ?? null,
  };
  return [
    '## STATE',
    '```json',
    JSON.stringify(state),
    '```',
    '',
    '## Goal',
    `${name}: one paragraph, written at intake.`,
    '',
    '## Definition of done',
    'From the plan, whole-project criteria.',
    '',
    '## Links',
    'PRD, plan, origin.',
    '',
    '## STATUS',
    'phase: intake · next: P1 · blocked on: — · last report: —',
    '',
  ].join('\n');
}

const PERSONA_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * Planning card (P1–P4) as a runner-ready sub-agent brief.
 * timeout_seconds is the hub runner cap (default 1800), not the 3600 stall ceiling,
 * so runners_create accepts the card. A missing owner falls back to `main` so
 * SCOPE.agent is present. Pass maxTimeoutSeconds to use another cap inside 60..3600.
 */
export function planningDescription(
  cardNo: string,
  owner: string | null,
  dependsOn: string[],
  opts: { maxTimeoutSeconds?: number } = {},
): string {
  const agent = owner && PERSONA_ID.test(owner) ? owner : 'main';
  const timeoutSeconds = resolveMaxTimeoutSeconds(opts.maxTimeoutSeconds);
  return runnerReadyDescription({
    card: cardNo,
    status: 'backlog',
    owner,
    owner_type: 'persona',
    tier: 'premium',
    phase: 'P',
    hours: Math.round((timeoutSeconds / 3600) * 100) / 100,
    depends_on: dependsOn,
    parent: 'EPIC',
    archetype: 'other',
    risk_class: 'R0',
    goal: `${cardNo} is one planning step for this board. Write that stage's record on this card so the next stage can start from the text alone.`,
    acceptance: [`${cardNo} names its output and the next stage`],
    owns: [],
    agent,
    runner: 'subagent',
    budgetUsd: 4,
    timeoutSeconds,
    needsSplit: false,
  });
}

export interface CadenceInput {
  owner?: string;
  weekly_capacity?: number;
  publish_rules?: string;
  due_date_rule?: string;
}

/** Cadence card description of a workflow board. */
export function cadenceDescription(name: string, c: CadenceInput = {}): string {
  const block = {
    card: 'Cadence',
    board: name,
    owner: c.owner ?? null,
    weekly_capacity: c.weekly_capacity ?? 3,
    publish_rules: c.publish_rules ?? 'human review for anything customer-facing',
    due_date_rule: c.due_date_rule ?? 'Friday of the pull week',
  };
  return [
    '## CADENCE',
    '```json',
    JSON.stringify(block),
    '```',
    '',
    'Monday planning pulls from Backlog into This Week up to weekly_capacity and sets due dates; Friday rollup posts a `## REPORT` here.',
    '',
  ].join('\n');
}
