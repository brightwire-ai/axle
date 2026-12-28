/**
 * Release timeline (docs/plan/pulse-website-review-plan.md 2.4, WR11; PRD F11).
 * Pure: history entries from the Control API read model, annotated with what
 * each target serves now and with rollbacks. Unknown stays unknown: no served
 * marker without a served SHA, no guessed routes.
 */
import type { SiteHistoryEntry, SiteReviewStatus } from '../control-api-types';
import { sameSha } from './format';

export interface TimelineEntry extends SiteHistoryEntry {
  currentlyServed: boolean;
  /** Tag (or short SHA) of the earlier release this production entry returns to; null when not a rollback. */
  rollbackOf: string | null;
}

function servedSha(status: SiteReviewStatus, env: 'dev' | 'prod'): string | null {
  if (env === 'dev') return status.dev.manifest?.source?.sha ?? null;
  return (
    status.prod.manifest?.source?.sha ??
    status.prod.manifest?.release?.sha ??
    status.prod.release?.sha ??
    status.live.sha ??
    null
  );
}

const BUILD_EVENTS = new Set(['site.published', 'site.dev-built']);

const ts = (e: SiteHistoryEntry) => (e.at ? Date.parse(e.at) || 0 : 0);

export function annotateTimeline(
  entries: SiteHistoryEntry[],
  status: SiteReviewStatus,
): TimelineEntry[] {
  const sorted = [...entries].sort((a, b) => ts(b) - ts(a));
  const out: TimelineEntry[] = sorted.map((e) => ({
    ...e,
    currentlyServed: false,
    rollbackOf: null,
  }));
  for (const env of ['dev', 'prod'] as const) {
    const mine = out.filter((e) => e.env === env);
    const explicit = mine.filter((e) => e.served === true);
    if (explicit.length) {
      for (const e of explicit) e.currentlyServed = true;
      continue;
    }
    const sha = servedSha(status, env);
    // Only builds are served: request.* rows share the SHA but are not what the target serves.
    const hit = sha
      ? mine.find((e) => BUILD_EVENTS.has(e.event) && sameSha(e.sha, sha))
      : undefined;
    if (hit) hit.currentlyServed = true;
  }
  // Production releases oldest -> newest: a release of a SHA published before, right after a different one, is a rollback.
  // Releases only: request.* rows carry the request SHA too and would hide the rollback on the release itself.
  const prod = out
    .filter(
      (e) =>
        e.env === 'prod' &&
        e.sha &&
        e.event !== 'site.dev-built' &&
        !e.event.startsWith('request.'),
    )
    .reverse();
  for (let i = 1; i < prod.length; i++) {
    const e = prod[i];
    if (sameSha(prod[i - 1].sha, e.sha)) continue;
    const earlier = prod
      .slice(0, i - 1)
      .reverse()
      .find((p) => sameSha(p.sha, e.sha));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (earlier) e.rollbackOf = earlier.tag ?? earlier.sha!.slice(0, 8);
  }
  return out;
}

export function filterTimeline(
  entries: TimelineEntry[],
  f: { env?: 'dev' | 'prod' | 'all'; route?: string },
): TimelineEntry[] {
  const route = f.route?.trim();
  return entries.filter(
    (e) =>
      (!f.env || f.env === 'all' || e.env === f.env) &&
      (!route || e.changedRoutes.some((r) => r.route === route)),
  );
}
