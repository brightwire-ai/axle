// Tenant site configuration (site/site.yaml -> src/site.json, written by build.js) and target switches.
import raw from '../site.json';

export interface Link {
  label: string;
  href: string;
}
export interface SiteConfig {
  title: string;
  tagline?: string;
  description?: string;
  logo?: string;
  /** Icon for <link rel="icon">; defaults to logo (a wide logo makes a poor favicon). */
  favicon?: string;
  nav: Link[];
  footer: { columns: { heading: string; links: Link[] }[]; legal?: string };
  blog: { title: string; description?: string; pageSize: number; authors: boolean };
  newsletter: { title: string; description?: string; fromName?: string; address?: string };
  social?: Record<string, string>;
}

const defaults: SiteConfig = {
  title: 'Site',
  nav: [{ label: 'Home', href: '/' }],
  footer: { columns: [], legal: '' },
  blog: { title: 'Blog', pageSize: 10, authors: true },
  newsletter: { title: 'Newsletter' },
};

export const site: SiteConfig = {
  ...defaults,
  ...(raw as Partial<SiteConfig>),
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  footer: { ...defaults.footer, ...((raw as any).footer || {}) },
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  blog: { ...defaults.blog, ...((raw as any).blog || {}) },
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  newsletter: { ...defaults.newsletter, ...((raw as any).newsletter || {}) },
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  nav: Array.isArray((raw as any).nav) && (raw as any).nav.length ? (raw as any).nav : defaults.nav,
};

export const target: 'dev' | 'prod' = process.env.SITE_TARGET === 'prod' ? 'prod' : 'dev';

export function isNoIndex(): boolean {
  const v = (process.env.NOINDEX ?? 'on').trim().toLowerCase();
  return !(v === 'off' || v === 'false' || v === '0');
}
export function robotsMeta(): string {
  return isNoIndex() ? 'noindex, nofollow' : 'index, follow';
}
export function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
export function readingTime(text: string): number {
  return Math.max(1, Math.round(text.trim().split(/\s+/).length / 220));
}
/** Build clock: SITE_BUILD_NOW (set by build.js, the same clock that computes the manifest nextScheduledAt) or now. */
export function buildNow(): Date {
  const t = Date.parse(process.env.SITE_BUILD_NOW ?? '');
  return Number.isFinite(t) ? new Date(t) : new Date();
}
/** Published entries only: no drafts, no future dates (scheduling by rebuild). */
export function isPublished(
  data: { draft?: boolean; pubDate?: Date; issueDate?: Date },
  now = buildNow(),
): boolean {
  if (data.draft) return false;
  const d = data.pubDate ?? data.issueDate;
  return !d || d.getTime() <= now.getTime();
}
export function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
