import { resolveAssistantChatUrl, safeChatUrl } from './hub/assistant-model';
import { safeHref } from './hub/queue';

/**
 * Navigation model for the Pulse console (PRD 22.1 "tenant runtime config").
 *
 * Pure env/config -> nav items so the sidebar, the landing page and the unit
 * tests share one definition. Nothing here knows a tenant: labels, order and
 * ids are the framework's; URLs arrive through `pulse.config.serviceUrls`
 * (rendered by charts/axle-spoke as `<ID>_URL`).
 *
 * Only what is on for the workspace is listed: a surface without a URL, a page
 * whose flag is off or a hub page outside PULSE_MODULES does not render.
 *
 * Spoke menu: Dashboards, Chat, Threads, Boards inline; CRM, Books, Sign, other
 * link-outs and the console pages (Wiki, PageForge, Website, Admin) under Other.
 * Wiki is the built-in page over the docs bucket (`features.wiki`); it replaces
 * a `serviceUrls.wiki` link-out so the menu never shows two Wiki entries.
 * Threads falls back to Microsoft Teams (`serviceUrls.teams`) for workspaces
 * that chat in Teams instead of Mattermost.
 * Hub mode has its own menu (Hub Admin Assistant external pop-out when configured,
 * Fleet, Models, Spend, Model usage, Queue, Support, Projects, Dashboards, Admin);
 * Assistant status/queue (/assistant) and Secrets (/admin/secrets) live under Admin.
 */

export interface NavItem {
  href: string;
  label: string;
  icon: string;
  /** Opens in a new tab (module link-out). */
  external?: boolean;
  /** primary: inline in the top bar; more: link-outs under Other; console: framework pages under Other. */
  group: 'primary' | 'console' | 'more';
}

export interface PrimaryService {
  id: 'chat' | 'threads' | 'boards' | 'crm' | 'books' | 'sign';
  label: string;
  icon: string;
  /** Alternative serviceUrls keys accepted for this surface (module names). */
  aliases: readonly string[];
  description: string;
  /** Inline in the top bar; the rest go under Other. */
  inline: boolean;
}

/** The product surfaces, in menu order. */
export const PRIMARY_SERVICES: readonly PrimaryService[] = [
  {
    id: 'chat',
    label: 'Chat',
    icon: 'chat',
    aliases: ['open-webui', 'openwebui'],
    description: 'Chat with your workspace assistants and models.',
    inline: true,
  },
  {
    id: 'threads',
    label: 'Threads',
    icon: 'forum',
    aliases: ['mattermost'],
    description: 'Team channels, threads and agent conversations.',
    inline: true,
  },
  {
    id: 'boards',
    label: 'Boards',
    icon: 'view_kanban',
    aliases: ['planka'],
    description: 'Kanban boards for projects and tasks.',
    inline: true,
  },
  {
    id: 'crm',
    label: 'CRM',
    icon: 'contacts',
    aliases: ['twenty'],
    description: 'People, companies and opportunities.',
    inline: false,
  },
  {
    id: 'books',
    label: 'Books',
    icon: 'account_balance',
    aliases: ['akaunting'],
    description: 'Invoices, bills and accounting.',
    inline: false,
  },
  {
    id: 'sign',
    label: 'Sign',
    icon: 'draw',
    aliases: ['documenso'],
    description: 'Send and sign documents.',
    inline: false,
  },
] as const;

/** Threads in Microsoft Teams (web) for a workspace without Mattermost: `serviceUrls.teams`. */
export const TEAMS_SERVICE = {
  id: 'teams',
  label: 'Teams',
  icon: 'groups',
  description: "Your team's channels and chats in Microsoft Teams.",
} as const;

/** Link-out labels for other well-known service URL ids (`pulse.config.serviceUrls`). */
export const SERVICE_LABELS: Record<string, { label: string; icon: string }> = {
  cms: { label: 'Website editor', icon: 'edit_note' },
  documents: { label: 'Documents', icon: 'folder_open' },
  esign: { label: 'Sign', icon: 'draw' },
  files: { label: 'Files', icon: 'folder' },
  // The public website link-out (modules/site prod host). Named "Public site" so
  // it is not confused with the console Website review page (plan 2.4).
  site: { label: 'Public site', icon: 'public' },
  teams: { label: TEAMS_SERVICE.label, icon: TEAMS_SERVICE.icon },
  wiki: { label: 'Wiki', icon: 'menu_book' },
  // Hub admin link-outs (hub-pulse plan amendment G4); the target apps enforce their own login.
  // Ids render as <ID>_URL: never collide with Pulse env names (KEYCLOAK, CONTROL_API, AUTH, PULSE...).
  argo: { label: 'Argo CD', icon: 'sync' },
  identity: { label: 'Identity admin', icon: 'badge' },
  litellm: { label: 'Model gateway', icon: 'hub' },
};

export interface NavState {
  mode?: 'spoke' | 'hub';
  /** wiki: the built-in Wiki page (spoke with a docs bucket, modules.ts isWikiEnabled). */
  features: {
    dashboards?: boolean;
    pageforge?: boolean;
    websiteReview?: boolean;
    githubGovernance?: boolean;
    wiki?: boolean;
    [k: string]: boolean | undefined;
  };
  /** Modules in PULSE_MODULES; the hub profile uses its own ids. */
  modules?: string[];
  serviceUrls: Record<string, string>;
  /** Hub mode: true only when the signed-in human hub admin holds Keycloak console access (#2380). */
  identityAdminAccess?: boolean;
  /** Hub mode: true only for a Pulse admin. Support is hidden unless this is true. */
  admin?: boolean;
}

/**
 * Website shows with the flag: the review page with the site module, the
 * "Set up the website" state without it (WR17, PRD S1).
 */
function websiteReviewOn(state: NavState | null): boolean {
  return Boolean(state?.features.websiteReview);
}

/** URL for a primary surface: its own key first, then module-name aliases. */
export function primaryServiceUrl(
  service: PrimaryService,
  urls: Record<string, string>,
): string | undefined {
  if (urls[service.id]) return urls[service.id];
  for (const a of service.aliases) if (urls[a]) return urls[a];
  return undefined;
}

/**
 * A product surface as the workspace has it: its own URL, or Teams standing in
 * for Threads. Null when the surface is not enabled.
 */
export function resolveService(
  service: PrimaryService,
  urls: Record<string, string>,
): { href: string; label: string; icon: string; description: string } | null {
  const url = primaryServiceUrl(service, urls);
  if (url)
    return {
      href: url,
      label: service.label,
      icon: service.icon,
      description: service.description,
    };
  if (service.id === 'threads' && urls[TEAMS_SERVICE.id]) {
    return {
      href: urls[TEAMS_SERVICE.id],
      label: TEAMS_SERVICE.label,
      icon: TEAMS_SERVICE.icon,
      description: TEAMS_SERVICE.description,
    };
  }
  return null;
}

/** Pure: runtime state -> nav items, enabled only, in menu order (inline first, then Other). */
export function buildNavItems(state: NavState | null): NavItem[] {
  if (state?.mode === 'hub') {
    const enabled = new Set(state.modules ?? []);
    const hubPages = [
      { id: 'fleet', label: 'Fleet', href: '/fleet', icon: 'monitoring' },
      { id: 'decisions', label: 'Decisions', href: '/fleet/decisions', icon: 'rule' },
      // Model sign-ins is a fleet view: it follows the `fleet` module (no separate PULSE_MODULES id to roll out).
      { id: 'models', label: 'Models', href: '/models', icon: 'key' },
      { id: 'spend', label: 'Spend', href: '/spend', icon: 'payments' },
      // Model usage is on for every hub and spoke. It is not a PULSE_MODULES id.
      { id: 'model-usage', label: 'Model usage', href: '/model-usage', icon: 'data_usage' },
      { id: 'queue', label: 'Queue', href: '/queue', icon: 'inbox' },
      // Support follows `queue` (hub tickets are support requests; no separate PULSE_MODULES id to roll out).
      { id: 'support', label: 'Support', href: '/support', icon: 'support_agent' },
      { id: 'projects', label: 'Projects', href: '/projects/fleet', icon: 'view_kanban' },
      { id: 'dashboards', label: 'Dashboards', href: '/dashboards', icon: 'dashboard' },
      { id: 'hub-admin', label: 'Admin', href: '/admin', icon: 'admin_panel_settings' },
    ] as const;
    // Hub pages follow their PULSE_MODULES id (Models follows `fleet`; Support follows `queue`;
    // Admin follows `hub-admin`; Assistant status/queue and Secrets live inside Admin);
    // Dashboards follows its feature flag.
    const moduleOf = (id: string) => (id === 'models' ? 'fleet' : id === 'support' ? 'queue' : id);
    const pages: NavItem[] = hubPages
      .filter(
        (page) =>
          (page.id !== 'support' || state.admin === true) &&
          (page.id !== 'decisions' ||
            (state.admin === true && Boolean(state.features.spokeLifecycleDecisions))) &&
          (page.id === 'model-usage' ||
            page.id === 'decisions' ||
            (page.id === 'dashboards'
              ? Boolean(state.features.dashboards)
              : enabled.has(moduleOf(page.id)))),
      )
      .map((page) => ({ href: page.href, label: page.label, icon: page.icon, group: 'primary' }));
    const dedicatedAssistantUrl = safeChatUrl(
      state.serviceUrls['assistant-chat'] ?? state.serviceUrls.assistantchat,
    );
    const assistantChatUrl = resolveAssistantChatUrl(state.serviceUrls);
    const assistantConfigured =
      Boolean(assistantChatUrl) || enabled.has('assistant') || Boolean(state.features.assistant);
    const assistant: NavItem[] = assistantConfigured
      ? assistantChatUrl
        ? [
            {
              href: assistantChatUrl,
              label: 'Hub Admin Assistant',
              icon: 'smart_toy',
              external: true,
              group: 'primary',
            },
          ]
        : [
            {
              href: '/assistant',
              label: 'Hub Admin Assistant',
              icon: 'smart_toy',
              group: 'primary',
            },
          ]
      : [];
    const linkOuts: NavItem[] = Object.entries(state.serviceUrls)
      .filter(([id, href]) => {
        if (id === 'assistant-chat' || id === 'assistantchat') return false;
        // Hide `chat` from More when it is already used as the Hub Admin Assistant pop-out;
        // keep `chat` visible when a dedicated `assistant-chat` URL is configured alongside it.
        if (id === 'chat' && !dedicatedAssistantUrl) return false;
        // Identity admin opens Keycloak /admin/hub/console/ (#2380): show only for human hub admins
        // with verified console permissions and a safe https:// URL so viewers and admins without
        // realm-management roles do not hit an unexplained 403.
        if (id === 'identity') {
          return Boolean(state.identityAdminAccess) && Boolean(safeHref(href));
        }
        return true;
      })
      .map(([id, href]) => ({
        href,
        label: SERVICE_LABELS[id]?.label ?? id.charAt(0).toUpperCase() + id.slice(1),
        icon: SERVICE_LABELS[id]?.icon ?? 'open_in_new',
        external: true,
        group: 'more',
      }));
    return [...assistant, ...pages, ...linkOuts];
  }
  const urls = state?.serviceUrls ?? {};
  const inline: NavItem[] = [];
  const tools: NavItem[] = [];
  const pages: NavItem[] = [];
  const consumed = new Set<string>();
  if (state?.features.dashboards)
    inline.push({ href: '/dashboards', label: 'Dashboards', icon: 'monitoring', group: 'primary' });
  for (const s of PRIMARY_SERVICES) {
    for (const k of [s.id, ...s.aliases]) consumed.add(k);
    // Teams stands in for Threads only without Mattermost; otherwise it stays a plain link-out.
    if (s.id === 'threads' && !primaryServiceUrl(s, urls)) consumed.add(TEAMS_SERVICE.id);
    const svc = resolveService(s, urls);
    if (!svc) continue;
    const item: NavItem = {
      href: svc.href,
      label: svc.label,
      icon: svc.icon,
      external: true,
      group: s.inline ? 'primary' : 'more',
    };
    (s.inline ? inline : tools).push(item);
  }
  // Built-in Wiki first among the console pages (read-only reference, most visited); it takes
  // the place of a `serviceUrls.wiki` link-out.
  if (state?.features.wiki) {
    pages.push({ href: '/wiki', label: 'Wiki', icon: 'menu_book', group: 'console' });
    consumed.add('wiki');
  }
  if (state?.features.pageforge)
    pages.push({ href: '/pageforge', label: 'PageForge', icon: 'description', group: 'console' });
  // The Website page links to production itself, so the public-site link-out only shows without it.
  if (websiteReviewOn(state)) {
    pages.push({ href: '/website', label: 'Website', icon: 'web', group: 'console' });
    consumed.add('site');
  }
  if (state?.features.githubGovernance) {
    pages.push({ href: '/github', label: 'GitHub', icon: 'code', group: 'console' });
  }
  pages.push({ href: '/model-usage', label: 'Model usage', icon: 'data_usage', group: 'console' });
  pages.push({ href: '/specialists', label: 'Specialists', icon: 'badge', group: 'console' });
  pages.push({ href: '/admin', label: 'Admin', icon: 'admin_panel_settings', group: 'console' });
  // Labels taken so far: a link-out never repeats a surface or framework page label.
  const seen = new Set([...inline, ...tools, ...pages].map((i) => i.label));
  for (const [id, url] of Object.entries(urls)) {
    if (consumed.has(id)) continue;
    const meta = SERVICE_LABELS[id] ?? {
      label: id.charAt(0).toUpperCase() + id.slice(1),
      icon: 'open_in_new',
    };
    if (seen.has(meta.label)) continue;
    seen.add(meta.label);
    tools.push({ href: url, label: meta.label, icon: meta.icon, external: true, group: 'more' });
  }
  return [...inline, ...tools, ...pages];
}
