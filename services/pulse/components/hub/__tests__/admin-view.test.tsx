import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_AUDIT,
  ADMIN_RELEASES,
  ADMIN_TENANTS,
  ARGO_APPS,
  BREAKGLASS_BW,
  HUB_PODS,
  PIN_REQUESTS,
  PLATFORM_PODS,
  SECRET_MARKERS,
} from '@/lib/hub/__tests__/admin-fixtures';
import { json } from '@/lib/hub/__tests__/fixtures';
import { type HubAdminModel, loadHubAdmin } from '@/lib/hub/admin';
import {
  ADMIN_BREAKGLASS_COLUMNS,
  ADMIN_REAUTH,
  ADOPT_COLUMNS,
  ARGO_COLUMNS,
  AUDIT_COLUMNS,
  HubAdminView,
  POD_COLUMNS,
  RELEASE_COLUMNS,
  TENANT_COLUMNS,
  TOKENS_NOTE,
} from '../admin-view';

function columnsOf(html: string, caption: string): string[] {
  const table = html.split('<table').find((t) => t.includes(`>${caption}</caption>`));
  if (!table) throw new Error(`no table captioned ${caption}`);
  const head = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  return [...head.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
}

const ROUTES: [string, () => Response][] = [
  ['/api/tenants/hub/audit', () => json(ADMIN_AUDIT)],
  ['/api/tenants/example/breakglass', () => json(BREAKGLASS_BW)],
  ['/api/tenants/hub/breakglass', () => json([])],
  ['/api/tenants', () => json(ADMIN_TENANTS)],
  ['/api/releases', () => json(ADMIN_RELEASES)],
  ['/api/requests?kind=pack-pin', () => json(PIN_REQUESTS.filter((r) => r.kind === 'pack-pin'))],
  ['/api/requests?kind=image-pin', () => json(PIN_REQUESTS.filter((r) => r.kind === 'image-pin'))],
  ['/api/diagnostics/namespaces/hub/pods', () => json(HUB_PODS)],
  ['/api/diagnostics/namespaces/platform/pods', () => json(PLATFORM_PODS)],
  ['/api/diagnostics/argocd/applications', () => json(ARGO_APPS)],
];

async function model(prefix = '', routes = ROUTES): Promise<HubAdminModel> {
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    return (
      routes.find(([p]) => path === p || path.startsWith(p))?.[1]() ??
      json({ error: 'not found' }, 404)
    );
  }) as unknown as typeof fetch;
  return loadHubAdmin(prefix, {
    baseUrl: 'http://control-api:8080',
    token: 'axh_pulse',
    humanToken: 'eyJh.human.sig',
    fetchImpl,
  });
}

const URLS = {
  identity: 'https://auth.example.test/admin/hub/console/',
  argo: 'https://argocd.example.test',
  chat: 'https://chat.example.test',
};

describe('hub Admin view', () => {
  it('renders every section with its columns', async () => {
    const html = renderToStaticMarkup(<HubAdminView model={await model()} serviceUrls={URLS} />);
    expect(columnsOf(html, 'Hub audit events, newest first')).toEqual(AUDIT_COLUMNS);
    expect(columnsOf(html, 'Registered tenants')).toEqual(TENANT_COLUMNS);
    expect(columnsOf(html, 'Open break-glass windows, soonest expiry first')).toEqual(
      ADMIN_BREAKGLASS_COLUMNS,
    );
    expect(columnsOf(html, 'Recent builds (release catalog)')).toEqual(RELEASE_COLUMNS);
    expect(columnsOf(html, 'Recent adopts (pack-pin and image-pin requests)')).toEqual(
      ADOPT_COLUMNS,
    );
    expect(columnsOf(html, 'Pods in hub')).toEqual(POD_COLUMNS);
    expect(columnsOf(html, 'Pods in platform')).toEqual(POD_COLUMNS);
    expect(columnsOf(html, 'Argo CD applications')).toEqual(ARGO_COLUMNS);
    for (const h of [
      'Hub audit stream',
      'Tenants registry',
      'Break-glass',
      'Releases',
      'Hub workloads',
      'Identity and tools',
    ])
      expect(html).toContain(`<h2 class="text-xl font-semibold text-brand-purple">${h}</h2>`);
  });

  it('shows rows as text: audit summary, pack, break-glass, releases, pods, Argo', async () => {
    const html = renderToStaticMarkup(<HubAdminView model={await model()} serviceUrls={URLS} />);
    expect(html).toContain('<code>token.minted</code>');
    expect(html).toContain('persona=diego');
    expect(html).toContain('ticket=T-42, identity=casey@brightwire.ai, durationSeconds=3600');
    expect(html).toContain('human:casey@brightwire.ai via pulse');
    expect(html).toContain('spoke 0.3.1');
    expect(html).toMatch(/<th scope="row"[^>]*>brightwire<\/th><td[^>]*>casey@brightwire.ai/);
    expect(html).not.toContain('bg-0');
    expect(html).toContain('<code>0390412a</code>');
    expect(html).toContain('gateway-0');
    expect(html).toContain('3/3');
    expect(html).toContain('OutOfSync');
    expect(html).toContain('Read-only. Revoking a window from Pulse is a later change.');
  });

  it('never renders audit data blobs, break-glass reasons or request summaries', async () => {
    const html = renderToStaticMarkup(<HubAdminView model={await model()} serviceUrls={URLS} />);
    for (const marker of [...SECRET_MARKERS, 'SECRET SUMMARY', 'scopes'])
      expect(html).not.toContain(marker);
  });

  it('filter chips mark the current prefix', async () => {
    const html = renderToStaticMarkup(
      <HubAdminView model={await model('breakglass.')} serviceUrls={URLS} />,
    );
    expect(html).toContain('href="/admin?prefix=breakglass." aria-current="page"');
    expect(html).toContain(
      '<code>breakglass.</code> events on the <code>hub</code> hub stream (filtered by the Control API)',
    );
    expect(html).not.toContain('<code>token.minted</code>');
  });

  it('gates the Keycloak console link on verified console access, explains the permission path, and rejects unsafe URLs (#2380)', async () => {
    // Hub admin without Keycloak realm-management roles (default): no clickable 403 link; explains why.
    const noConsole = renderToStaticMarkup(
      <HubAdminView model={await model()} serviceUrls={URLS} />,
    );
    expect(noConsole).not.toContain('href="https://auth.example.test/admin/hub/console/"');
    expect(noConsole).toContain('href="https://argocd.example.test"');
    expect(noConsole).toContain('access not granted for this account');
    expect(noConsole).toContain(
      'Hub admin membership alone does not open Keycloak (that group includes automated responders)',
    );
    expect(noConsole).toContain('realm-management');
    expect(noConsole).toContain('view-users');
    expect(noConsole).toContain(TOKENS_NOTE);
    // Plain words on the page; the route detail stays in the title and the Details disclosure (HP18).
    expect(TOKENS_NOTE).not.toMatch(/api\/tokens|hub-agent/);
    expect(noConsole).toContain('title="Control API `POST /api/tokens` is hub/hub-agent only."');
    expect(noConsole).toContain('<summary class="touch-target cursor-pointer">Details</summary>');

    // Authorized console operator with verified Keycloak realm-management roles sees the https link.
    const authorized = renderToStaticMarkup(
      <HubAdminView
        model={await model()}
        serviceUrls={URLS}
        identityAdmin={{
          allowed: true,
          reason: 'console-role',
          roles: ['query-users', 'view-users'],
          operatorGroup: null,
        }}
      />,
    );
    expect(authorized).toContain('href="https://auth.example.test/admin/hub/console/"');
    expect(authorized).toContain('href="https://argocd.example.test"');
    expect(authorized).toContain('Keycloak console access verified');
    expect(authorized).toContain('query-users, view-users');

    // Authorized operator with an unsafe URL still fails closed via safeHref.
    const unsafe = renderToStaticMarkup(
      <HubAdminView
        model={await model()}
        serviceUrls={{ identity: 'javascript:alert(1)' }}
        identityAdmin={{
          allowed: true,
          reason: 'console-role',
          roles: ['view-users'],
          operatorGroup: null,
        }}
      />,
    );
    expect(unsafe).not.toContain('javascript:');
    expect(unsafe).toContain(
      '<span title="serviceUrls.identity">not set up yet (ask the hub admin)</span>',
    );

    // Non-admin / viewer defense in depth: never receives the Keycloak console link or URL.
    const nonAdmin = renderToStaticMarkup(
      <HubAdminView
        model={await model()}
        serviceUrls={URLS}
        identityAdmin={{
          allowed: false,
          reason: 'not-admin',
          roles: [],
          operatorGroup: null,
        }}
      />,
    );
    expect(nonAdmin).not.toContain('https://auth.example.test/admin/hub/console/');
  });

  it('degrades each section to an inline notice and keeps the others', async () => {
    const denied = (status: number, error: string) => () => json({ error }, status);
    const m = await model('', [
      ['/api/tenants/hub/audit', denied(403, 'human principal is in no hub-admin group')],
      ['/api/tenants', denied(401, 'audience not accepted')],
      ['/api/releases', denied(503, 'release catalog is not configured')],
      ['/api/requests', denied(403, 'scope requests:read required')],
      ['/api/diagnostics/namespaces/hub/pods', denied(503, 'diagnostics are not configured')],
      ['/api/diagnostics/namespaces/platform/pods', () => json(PLATFORM_PODS)],
      ['/api/diagnostics/argocd/applications', denied(403, 'scope diagnostics:read required')],
    ]);
    const html = renderToStaticMarkup(<HubAdminView model={m} serviceUrls={{}} />);
    // Plain wording (lib/hub/notices.ts); the Control API's words stay in the details.
    expect(html).toMatch(
      /Audit: The hub refused this for your account\. Hub admin actions need hub admin membership/,
    );
    expect(html).toContain(
      'The Control API refused this for your account (403: human principal is in no hub-admin group)',
    );
    expect(html).toMatch(/Tenants: Your hub sign-in was not accepted\. Sign in again/);
    expect(html).toMatch(/Break-glass: Not available without the tenant list\./);
    expect(html).toMatch(/Releases: Not available right now: release catalog is not configured\./);
    expect(html).toMatch(/Adopts: The hub refused this for your account/);
    expect(html).toMatch(/Pods in hub: Not available right now: diagnostics are not configured\./);
    expect(html).toMatch(/Argo CD applications: The hub refused this for your account/);
    expect(html).not.toMatch(
      /<p><span[^>]*>info<\/span>[^<]*(?:requests:read|diagnostics:read|\(403)/,
    );
    expect(columnsOf(html, 'Pods in platform')).toEqual(POD_COLUMNS);
    expect(html).toContain(TOKENS_NOTE);
  });

  it('explains a lapsed sign-in', async () => {
    const html = renderToStaticMarkup(
      <HubAdminView model={await model()} serviceUrls={{}} reauth />,
    );
    expect(html).toContain(ADMIN_REAUTH);
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fadmin"');
  });
});
