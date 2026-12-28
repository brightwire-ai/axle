/**
 * Release readiness (docs/plan/pulse-website-review-plan.md 2.4, WR11; PRD F12).
 * From the dev manifest's builder `checks` (WR02) and the last production
 * verify result. Hard failures (failed build, broken links or missing assets
 * on a changed route) block approval; everything else is advisory.
 */
import type { SiteCheckLink, SiteReviewStatus } from '../control-api-types';

export interface ReadinessProblem {
  route: string | null;
  detail: string | null;
}

export interface ReadinessItem {
  id: string;
  label: string;
  severity: 'hard' | 'advisory';
  ok: boolean;
  /** Why it is not ok (or what "ok" means). */
  summary: string;
  problems: ReadinessProblem[];
}

const toProblems = (links: SiteCheckLink[]): ReadinessProblem[] =>
  links.map((l) => ({ route: l.route, detail: l.href }));

export function readiness(status: SiteReviewStatus): ReadinessItem[] {
  const m = status.dev.manifest;
  const changed = new Set(
    status.candidate.changedRoutes.map((r) => r.route).filter((r): r is string => Boolean(r)),
  );
  const onChanged = (l: SiteCheckLink) => Boolean(l.route && changed.has(l.route));
  const items: ReadinessItem[] = [];

  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const buildOk = Boolean(m) && !m!.placeholder && m!.build !== 'failed';
  items.push({
    id: 'build',
    label: 'Dev build',
    severity: 'hard',
    ok: buildOk,
    summary: !m
      ? 'No dev build manifest was reported.'
      : m.placeholder
        ? 'The dev site shows the placeholder page; nothing has been built yet.'
        : m.build === 'failed'
          ? 'The dev build failed.'
          : 'The dev build completed.',
    problems: [],
  });

  const checks = m?.checks ?? null;
  if (!checks) {
    items.push({
      id: 'checks',
      label: 'Builder checks',
      severity: 'advisory',
      ok: false,
      summary: 'The builder did not report readiness checks for this build (unknown).',
      problems: [],
    });
  } else {
    const broken = checks.internalLinks.broken;
    const missing = checks.assets.missing;
    const bc = broken.filter(onChanged);
    const mc = missing.filter(onChanged);
    items.push({
      id: 'links-changed',
      label: 'Internal links on changed pages',
      severity: 'hard',
      ok: bc.length === 0,
      summary: bc.length
        ? `${bc.length} broken internal link${bc.length > 1 ? 's' : ''} on changed pages.`
        : 'No broken internal links on changed pages.',
      problems: toProblems(bc),
    });
    items.push({
      id: 'assets-changed',
      label: 'Images and files on changed pages',
      severity: 'hard',
      ok: mc.length === 0,
      summary: mc.length
        ? `${mc.length} missing asset${mc.length > 1 ? 's' : ''} on changed pages.`
        : 'No missing assets on changed pages.',
      problems: toProblems(mc),
    });
    const bo = broken.filter((l) => !onChanged(l));
    const mo = missing.filter((l) => !onChanged(l));
    items.push({
      id: 'links-other',
      label: 'Links and assets elsewhere',
      severity: 'advisory',
      ok: bo.length + mo.length === 0,
      summary:
        bo.length + mo.length
          ? `${bo.length + mo.length} problem${bo.length + mo.length > 1 ? 's' : ''} on pages this change does not touch.`
          : 'No problems on other pages.',
      problems: [...toProblems(bo), ...toProblems(mo)],
    });
    const ni = checks.robots.noindexRoutes;
    items.push({
      id: 'robots',
      label: 'Robots rules',
      severity: 'advisory',
      ok: ni.length === 0,
      summary: ni.length
        ? `${ni.length} page${ni.length > 1 ? 's' : ''} marked noindex in the page itself.`
        : 'No page-level noindex found.',
      problems: ni.map((r) => ({ route: r, detail: 'noindex' })),
    });
    const cm = checks.canonical.mismatches;
    items.push({
      id: 'canonical',
      label: 'Canonical links',
      severity: 'advisory',
      ok: cm.length === 0,
      summary: cm.length
        ? `${cm.length} canonical link${cm.length > 1 ? 's' : ''} point elsewhere.`
        : 'Canonical links match their pages.',
      problems: toProblems(cm),
    });
  }

  const v = status.prod.verify;
  items.push({
    id: 'prod-verify',
    label: 'Last production verification',
    severity: 'advisory',
    ok: v?.result === 'pass',
    summary:
      !v || v.result === 'unknown'
        ? 'No production verification result reported (unknown).'
        : v.result === 'pass'
          ? 'The live site passed its last verification.'
          : `The live site failed its last verification${v.detail ? `: ${v.detail}` : '.'}`,
    problems: [],
  });
  return items;
}

/** First hard failure as the approve-button reason, or null. */
export function readinessBlock(items: ReadinessItem[]): string | null {
  const hard = items.find((i) => i.severity === 'hard' && !i.ok);
  return hard ? `Readiness: ${hard.summary}` : null;
}
