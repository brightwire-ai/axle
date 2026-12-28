/**
 * Runner-ready card text for plan units and the board template's planning cards.
 *
 * runners_create reads BRIEF, SCOPE, VERIFY and BUDGET. A plan row that only has
 * GOAL / OWNS / ACCEPTANCE, or a single timeout above the unit cap, is refused.
 * An 8h unit is 28800s. Each emitted unit is one runner timeout in
 * [60, maxTimeoutSeconds], or one card marked needs_split when the unit cannot
 * be divided.
 *
 * The default cap is the live hub runner timeout (charts/axle-hub/values.yaml
 * `runners.timeoutSeconds`, 1800 when that file is not next to this package).
 * 3600 stays the stall and UNDISPATCHABLE ceiling: a caller may pass it as
 * maxTimeoutSeconds, and a value above it is clamped back down.
 *
 * The live cards-from-plan skill that agents follow is spoke-base in agent-packs,
 * not this package. This module is the generator the board template uses, and the
 * shape that skill should emit.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DISPATCH_TIMEOUT_MIN = 60;
/** Stall-report and UNDISPATCHABLE ceiling. The live hub runner cap is lower. */
export const DISPATCH_TIMEOUT_MAX = 3600;
/**
 * Used when charts/axle-hub/values.yaml cannot be read. The chart's
 * runners.timeoutSeconds is this same number on the live hub.
 */
export const DEFAULT_MAX_TIMEOUT_SECONDS = 1800;
const MAX_SLICES = 24;
const MIN_BRIEF = 20;

/** `runners.timeoutSeconds` from a hub values document, or null when that key is absent. */
export function runnerTimeoutFromChartText(text: string): number | null {
  const start = text.search(/(?:^|\n)runners:\n/);
  if (start < 0) return null;
  const rest = text.slice(text[start] === '\n' ? start + 1 : start);
  const end = rest.slice(1).search(/\n[A-Za-z]/);
  const block = end < 0 ? rest : rest.slice(0, end + 1);
  const match = /\n {2}timeoutSeconds:\s*(\d+)\s*$/m.exec(block);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isInteger(seconds) ? seconds : null;
}

let chartTimeout: number | null | undefined;
let chartSource: 'chart' | 'default' | undefined;

/** Hub chart runner cap when the values file is in this repo, otherwise the 1800 default. */
export function hubRunnerTimeoutSeconds(): number {
  if (chartTimeout === undefined) chartTimeout = readChartRunnerTimeout();
  return chartTimeout ?? DEFAULT_MAX_TIMEOUT_SECONDS;
}

/** `chart` when values.yaml was read, `default` when this package fell back to 1800. */
export function hubRunnerTimeoutSource(): 'chart' | 'default' {
  hubRunnerTimeoutSeconds();
  return chartSource ?? 'default';
}

function readChartRunnerTimeout(): number | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    try {
      const seconds = runnerTimeoutFromChartText(
        readFileSync(join(dir, 'charts/axle-hub/values.yaml'), 'utf8'),
      );
      chartSource = seconds == null ? 'default' : 'chart';
      return seconds;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  chartSource = 'default';
  return null;
}

/** Unit cap for a generated card: the request, else the hub runner timeout, clamped to 60..3600. */
export function resolveMaxTimeoutSeconds(requested?: number): number {
  const raw =
    requested == null || !Number.isFinite(Number(requested))
      ? hubRunnerTimeoutSeconds()
      : Number(requested);
  return Math.min(DISPATCH_TIMEOUT_MAX, Math.max(DISPATCH_TIMEOUT_MIN, Math.round(raw)));
}

export interface PlanUnit {
  id: string;
  goal: string;
  acceptance?: string[];
  owns?: string[];
  repo?: string;
  base?: string;
  /** Wall-clock estimate. 1 hour is 3600s. Above the cap, the unit is split or marked. */
  hours?: number | null;
  budget_usd?: number | null;
  depends_on?: string[];
  owner?: string | null;
  tier?: string;
  /** One runner cannot do this unit in slices (same files, one result). Mark needs_split. */
  indivisible?: boolean;
  runner?: 'coding' | 'subagent';
  agent?: string;
}

export interface PlanCard {
  id: string;
  description: string;
  timeoutSeconds: number | null;
  needsSplit: boolean;
  dependsOn: string[];
}

export interface ReadyInput {
  card: string;
  status?: string;
  owner?: string | null;
  owner_type?: string;
  tier?: string;
  phase?: string;
  hours?: number | null;
  depends_on?: string[];
  parent?: string | null;
  archetype?: string;
  risk_class?: string;
  goal: string;
  acceptance?: string[];
  owns?: string[];
  repo?: string;
  base?: string;
  agent?: string;
  runner?: 'coding' | 'subagent';
  budgetUsd?: number | null;
  timeoutSeconds?: number | null;
  needsSplit?: boolean;
}

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function splitBudget(total: number | null | undefined, parts: number, index: number): number {
  const budget =
    total == null || !Number.isFinite(Number(total)) || Number(total) <= 0 ? 2 : Number(total);
  const share = Math.max(0.01, money(budget / parts));
  if (index < parts - 1) return share;
  return Math.max(0.01, money(budget - share * (parts - 1)));
}

function bullets(lines: string[] | undefined, fallback: string): string[] {
  const items = (lines ?? []).map((line) => String(line).trim()).filter(Boolean);
  return items.length ? items : [fallback];
}

/** Description runners_create can read. GOAL / ACCEPTANCE / OWNS stay for the board convention. */
export function runnerReadyDescription(input: ReadyInput): string {
  const runner = input.runner ?? 'coding';
  const goal = String(input.goal || '').trim();
  const brief =
    goal.length >= MIN_BRIEF
      ? goal
      : `${goal} Write this unit so a runner can finish it from this card alone.`.trim();
  const acceptance = bullets(input.acceptance, `${input.card} meets the plan acceptance`);
  const owns = (input.owns ?? []).map((line) => String(line).trim()).filter(Boolean);
  const state: Record<string, unknown> = {
    card: input.card,
    status: input.status ?? 'backlog',
    archetype: input.archetype ?? 'other',
    risk_class: input.risk_class ?? 'R0',
    owner: input.owner ?? null,
    parent: input.parent ?? 'EPIC',
    owner_type: input.owner_type ?? 'persona',
    tier: input.tier ?? 'budget',
    phase: input.phase ?? 'R0',
    hours: input.hours ?? null,
    depends_on: input.depends_on ?? [],
  };
  if (input.needsSplit) state.needs_split = true;
  const scope = [
    input.repo ? `repo: ${input.repo}` : '',
    `base: ${input.base || 'main'}`,
    runner === 'subagent' && input.agent ? `agent: ${input.agent}` : '',
    owns.length ? 'owns:' : '',
    ...owns.map((line) => `- ${line}`),
  ].filter(Boolean);
  const budget = [
    `budget_usd: ${input.budgetUsd == null ? 2 : input.budgetUsd}`,
    input.needsSplit || input.timeoutSeconds == null
      ? 'needs_split: true'
      : `timeout_seconds: ${input.timeoutSeconds}`,
    `tier: ${input.tier === 'premium' ? 'premium' : 'budget'}`,
    `runner: ${runner}`,
  ];
  return [
    '## STATE',
    '```json',
    JSON.stringify(state),
    '```',
    '',
    '## GOAL',
    goal,
    '',
    '## ACCEPTANCE',
    ...acceptance.map((line) => `- ${line}`),
    '',
    '## OWNS',
    ...(owns.length ? owns.map((line) => `- ${line}`) : ['- none']),
    '',
    '## BRIEF',
    brief,
    '',
    '## SCOPE',
    ...scope,
    '',
    '## VERIFY',
    ...acceptance.map((line) => `- ${line}`),
    '',
    '## BUDGET',
    ...budget,
    '',
  ].join('\n');
}

function sliceTimeouts(seconds: number, max: number): number[] | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds <= max) return [Math.max(DISPATCH_TIMEOUT_MIN, Math.round(seconds))];
  const n = Math.ceil(seconds / max);
  if (n > MAX_SLICES) return null;
  const out: number[] = [];
  let left = Math.round(seconds);
  while (left > 0) {
    const take = Math.min(max, left);
    out.push(Math.max(DISPATCH_TIMEOUT_MIN, take));
    left -= take;
  }
  return out;
}

/**
 * One plan row becomes one or more runner-ready cards.
 * A timeout above maxTimeoutSeconds (the hub runner cap, default 1800) is split
 * into chained units. An indivisible row, or one that would need more than 24
 * slices, is a single card with needs_split and no timeout_seconds.
 * 3600 remains the ceiling: a higher maxTimeoutSeconds is clamped to it.
 */
export function cardsFromPlan(
  units: PlanUnit[],
  opts: { maxTimeoutSeconds?: number } = {},
): { cards: PlanCard[] } {
  const max = resolveMaxTimeoutSeconds(opts.maxTimeoutSeconds);
  const cards: PlanCard[] = [];
  for (const unit of units) {
    const id = String(unit.id || '').trim();
    const goal = String(unit.goal || '').trim() || `${id}: complete the plan unit.`;
    const seconds = unit.hours == null ? null : Math.round(Number(unit.hours) * 3600);
    const timeouts = unit.indivisible || seconds == null ? null : sliceTimeouts(seconds, max);
    const over = seconds != null && seconds > max;
    if (over && !timeouts) {
      const description = runnerReadyDescription({
        card: id,
        owner: unit.owner ?? null,
        tier: unit.tier,
        hours: unit.hours ?? null,
        depends_on: unit.depends_on ?? [],
        goal: `${goal} This unit is over ${max}s and was not split.`,
        acceptance: unit.acceptance,
        owns: unit.owns,
        repo: unit.repo,
        base: unit.base,
        agent: unit.agent,
        runner: unit.runner ?? (unit.agent ? 'subagent' : 'coding'),
        budgetUsd: unit.budget_usd,
        timeoutSeconds: null,
        needsSplit: true,
      });
      cards.push({
        id,
        description,
        timeoutSeconds: null,
        needsSplit: true,
        dependsOn: [...(unit.depends_on ?? [])],
      });
      continue;
    }
    const slices = timeouts ?? [
      seconds == null ? max : Math.max(DISPATCH_TIMEOUT_MIN, Math.min(max, seconds)),
    ];
    const ids = slices.length === 1 ? [id] : slices.map((_, index) => `${id}.${index + 1}`);
    slices.forEach((timeout, index) => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const depends = index === 0 ? [...(unit.depends_on ?? [])] : [ids[index - 1]!];
      const part =
        slices.length === 1
          ? goal
          : `${goal} Part ${index + 1} of ${slices.length}. Stop at the end of this slice; the next card continues.`;
      const description = runnerReadyDescription({
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        card: ids[index]!,
        owner: unit.owner ?? null,
        tier: unit.tier,
        hours: Math.round((timeout / 3600) * 100) / 100,
        depends_on: depends,
        goal: part,
        acceptance: unit.acceptance,
        owns: unit.owns,
        repo: unit.repo,
        base: unit.base,
        agent: unit.agent,
        runner: unit.runner ?? (unit.agent && !unit.repo ? 'subagent' : 'coding'),
        budgetUsd: splitBudget(unit.budget_usd, slices.length, index),
        timeoutSeconds: timeout,
        needsSplit: false,
      });
      cards.push({
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        id: ids[index]!,
        description,
        timeoutSeconds: timeout,
        needsSplit: false,
        dependsOn: depends,
      });
    });
  }
  return { cards };
}
