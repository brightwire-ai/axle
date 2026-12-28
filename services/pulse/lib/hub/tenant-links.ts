import { SLUG_RE } from './control-api';
import { safeHref } from './queue';

/**
 * Tenant deep links from the hub Pulse (HP16.1). The Control API tenant record carries no hostnames, so the hub
 * admin sets explicit URL templates (`pulse.config.tenantLinks`, env PULSE_TENANT_LINKS, validated in lib/config.ts
 * and schemas/pulse-config.json): each is an https URL with one `{slug}` placeholder. Pulse never guesses a hostname:
 * a template that is not set gives no link.
 */

export const TENANT_LINK_KEYS = ['pulse', 'boards', 'threads'] as const;
export type TenantLinkKey = (typeof TENANT_LINK_KEYS)[number];
export type TenantLinkTemplates = Partial<Record<TenantLinkKey, string>>;
export type TenantLinks = Record<TenantLinkKey, string | null>;

export const SLUG_PLACEHOLDER = '{slug}';
/** One `{slug}` placeholder, https only, no query, fragment or credentials (mirrors schemas/pulse-config.json). */
export const TENANT_LINK_TEMPLATE_RE = /^https:\/\/[A-Za-z0-9.:/_-]*\{slug\}[A-Za-z0-9.:/_-]*$/;

/** Planka board ids are numeric (bigint as a string). */
const BOARD_ID_RE = /^[0-9]{1,30}$/;

/** True when `template` is a usable tenant link template. */
export function isTenantLinkTemplate(template: unknown): template is string {
  if (
    typeof template !== 'string' ||
    template.length > 200 ||
    !TENANT_LINK_TEMPLATE_RE.test(template)
  )
    return false;
  // The expanded URL must still parse as https with the placeholder in a sane place.
  return safeHref(template.replace(SLUG_PLACEHOLDER, 'sample')) !== null;
}

/** Expand one template for one tenant; null when the slug or the template is not safe. Trailing slashes dropped. */
export function expandTenantLink(template: string | null | undefined, slug: string): string | null {
  if (!template || !SLUG_RE.test(slug) || !isTenantLinkTemplate(template)) return null;
  return safeHref(template.replace(SLUG_PLACEHOLDER, slug).replace(/\/+$/, ''));
}

/** The tenant's Pulse, boards and threads links; each null when its template is not configured or unsafe. */
export function tenantLinks(
  templates: TenantLinkTemplates | null | undefined,
  slug: string,
): TenantLinks {
  const t = templates ?? {};
  return {
    pulse: expandTenantLink(t.pulse, slug),
    boards: expandTenantLink(t.boards, slug),
    threads: expandTenantLink(t.threads, slug),
  };
}

/** Planka board deep link `<boards>/boards/<boardId>`; null without an https boards base or a numeric board id. */
export function boardHref(boardsBase: string | null | undefined, boardId: unknown): string | null {
  const base = safeHref(boardsBase);
  if (!base || typeof boardId !== 'string' || !BOARD_ID_RE.test(boardId)) return null;
  return safeHref(`${base.replace(/\/+$/, '')}/boards/${boardId}`);
}

/** Board link for one tenant's board, straight from the templates. */
export function tenantBoardHref(
  templates: TenantLinkTemplates | null | undefined,
  slug: string,
  boardId: unknown,
): string | null {
  return boardHref(expandTenantLink(templates?.boards, slug), boardId);
}

/**
 * Resolve one spoke's safe https Pulse origin URL for hub admins (#2165).
 * Prefers Control API registration metadata (`pulseUrl`), omits disabled Pulse spokes
 * (`pulseEnabled === false` or explicit `pulseUrl === null`) and the hub tenant,
 * and falls back to `tenantLinks.pulse` only when `pulseUrl === undefined`.
 */
export function resolveSpokePulseUrl({
  slug,
  profile,
  pulseUrl,
  pulseEnabled,
  tenantLinks: templates,
}: {
  slug: string;
  profile?: string | null;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  tenantLinks?: TenantLinkTemplates | null;
}): string | null {
  if (!SLUG_RE.test(slug) || slug === 'hub' || profile === 'hub' || pulseEnabled === false) {
    return null;
  }
  if (typeof pulseUrl === 'string' && pulseUrl.trim()) {
    try {
      const u = new URL(pulseUrl.trim());
      if (
        u.protocol !== 'https:' ||
        u.username ||
        u.password ||
        u.search ||
        u.hash ||
        !u.hostname
      ) {
        return null;
      }
      return safeHref(u.origin);
    } catch {
      return null;
    }
  }
  if (pulseUrl === null) return null;
  return expandTenantLink(templates?.pulse, slug);
}
