import { describe, expect, it } from 'vitest';
import { buildNavItems, PRIMARY_SERVICES, primaryServiceUrl, resolveService } from '../nav';

const ALL_URLS = {
  chat: 'https://chat.example.test',
  threads: 'https://threads.example.test',
  boards: 'https://boards.example.test',
  crm: 'https://crm.example.test',
  books: 'https://books.example.test',
};
const labels = (items: { label: string }[]) => items.map((i) => i.label);

describe('hub navigation', () => {
  it('lists Hub Admin Assistant once as a primary external pop-out when chat is configured, then enabled hub pages', () => {
    const items = buildNavItems({
      mode: 'hub',
      features: { dashboards: false },
      modules: ['fleet'],
      serviceUrls: { chat: 'https://chat.example.test', boards: 'https://boards.example.test' },
    });
    expect(labels(items.filter((i) => i.group === 'primary'))).toEqual([
      'Hub Admin Assistant',
      'Fleet',
      'Models',
      'Model usage',
    ]);
    expect(items.find((i) => i.label === 'Hub Admin Assistant')).toEqual({
      href: 'https://chat.example.test/',
      label: 'Hub Admin Assistant',
      icon: 'smart_toy',
      external: true,
      group: 'primary',
    });
    expect(items.filter((i) => i.label === 'Hub Admin Assistant')).toHaveLength(1);
    expect(items.some((i) => i.label === 'Chat')).toBe(false);
    expect(items.find((i) => i.label === 'Models')).toMatchObject({ href: '/models' });
    expect(items.find((i) => i.label === 'Fleet')).toMatchObject({ href: '/fleet' });
    expect(labels(items.filter((i) => i.group === 'more'))).toEqual(['Boards']);
  });
  it('prefers dedicated assistant-chat for Hub Admin Assistant pop-out while keeping chat under More', () => {
    const items = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls: {
        'assistant-chat': 'https://assistant.example.test',
        chat: 'https://threads.example.test',
      },
    });
    expect(items.find((i) => i.label === 'Hub Admin Assistant')).toEqual({
      href: 'https://assistant.example.test/',
      label: 'Hub Admin Assistant',
      icon: 'smart_toy',
      external: true,
      group: 'primary',
    });
    expect(items.filter((i) => i.group === 'more')).toEqual([
      {
        href: 'https://threads.example.test',
        label: 'Chat',
        icon: 'open_in_new',
        external: true,
        group: 'more',
      },
    ]);
  });
  it('shows Hub Admin Assistant when enabled via module or feature flag, and hides it when unconfigured', () => {
    const viaModule = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['assistant', 'fleet'],
      serviceUrls: {},
    });
    expect(viaModule.find((i) => i.href === '/assistant')).toEqual({
      href: '/assistant',
      label: 'Hub Admin Assistant',
      icon: 'smart_toy',
      group: 'primary',
    });
    const viaFeature = buildNavItems({
      mode: 'hub',
      features: { assistant: true },
      modules: ['fleet'],
      serviceUrls: {},
    });
    expect(viaFeature.some((i) => i.href === '/assistant')).toBe(true);
    const unconfigured = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls: {},
    });
    expect(unconfigured.some((i) => i.href === '/assistant')).toBe(false);
    // Spoke mode never renders /assistant.
    const spoke = buildNavItems({
      mode: 'spoke',
      features: { assistant: true },
      modules: ['assistant'],
      serviceUrls: { chat: 'https://chat.example.test' },
    });
    expect(spoke.some((i) => i.href === '/assistant')).toBe(false);
  });
  it('enables Spend, Queue, Projects and Admin by module id; gates Support strictly on hubAdmin; the spoke menu ignores those ids', () => {
    const modules = ['fleet', 'spend', 'queue', 'projects', 'hub-admin'];
    const hubViewer = buildNavItems({
      mode: 'hub',
      features: { dashboards: true },
      modules,
      serviceUrls: {},
    });
    expect(labels(hubViewer.filter((i) => i.group === 'primary'))).toEqual([
      'Fleet',
      'Models',
      'Spend',
      'Model usage',
      'Queue',
      'Projects',
      'Dashboards',
      'Admin',
    ]);
    expect(hubViewer.some((i) => i.label === 'Support')).toBe(false);

    const hub = buildNavItems({
      mode: 'hub',
      features: { dashboards: true },
      modules,
      serviceUrls: {},
      hubAdmin: true,
    });
    expect(labels(hub.filter((i) => i.group === 'primary'))).toEqual([
      'Fleet',
      'Models',
      'Spend',
      'Model usage',
      'Queue',
      'Support',
      'Projects',
      'Dashboards',
      'Admin',
    ]);
    expect(hub.find((i) => i.label === 'Support')).toEqual({
      href: '/support',
      label: 'Support',
      icon: 'support_agent',
      group: 'primary',
    });
    expect(hub.find((i) => i.label === 'Admin')).toMatchObject({
      href: '/admin',
      group: 'primary',
    });
    // Secrets lives under Admin rather than cluttering the primary top nav.
    expect(hub.some((i) => i.label === 'Secrets')).toBe(false);
    expect(hub.find((i) => i.label === 'Projects')).toMatchObject({ href: '/projects/fleet' });
    expect(
      labels(
        buildNavItems({
          mode: 'hub',
          features: {},
          modules: ['fleet', 'queue'],
          serviceUrls: {},
          hubAdmin: true,
        }),
      ),
    ).toEqual(['Fleet', 'Models', 'Model usage', 'Queue', 'Support']);
    // Models follows `fleet`: no Fleet, no Models. Support follows `queue` or `support` when hubAdmin is true.
    expect(
      labels(
        buildNavItems({
          mode: 'hub',
          features: {},
          modules: ['queue', 'models'],
          serviceUrls: {},
          hubAdmin: true,
        }),
      ),
    ).toEqual(['Model usage', 'Queue', 'Support']);
    expect(
      labels(
        buildNavItems({
          mode: 'hub',
          features: {},
          modules: ['support'],
          serviceUrls: {},
          hubAdmin: true,
        }),
      ),
    ).toEqual(['Model usage', 'Support']);
    // Non-admin viewers never see Support even when `queue` or `support` module is enabled.
    expect(
      labels(
        buildNavItems({
          mode: 'hub',
          features: {},
          modules: ['queue', 'support'],
          serviceUrls: {},
          hubAdmin: false,
        }),
      ),
    ).toEqual(['Model usage', 'Queue']);
    // Admin follows `hub-admin` only. Model usage stays, it is not a module.
    expect(
      labels(
        buildNavItems({
          mode: 'hub',
          features: {},
          modules: ['admin', 'support'],
          serviceUrls: {},
        }),
      ),
    ).toEqual(['Model usage']);
    expect(
      labels(
        buildNavItems({
          mode: 'spoke',
          features: {},
          modules: [...modules, 'support'],
          serviceUrls: {},
          hubAdmin: true,
        }),
      ),
    ).toEqual(['Model usage', 'Specialists', 'Admin']);
  });
  it('hides Identity admin by default (viewers and admins without console access) and shows it only for authorized console operators with a safe https URL (#2380)', () => {
    const serviceUrls = {
      identity: 'https://auth.example.test/admin/hub/console/',
      litellm: 'https://llm.example.test/ui',
      argo: 'https://argocd.example.test',
    };
    const withoutAccess = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls,
    }).filter((i) => i.group === 'more');
    expect(labels(withoutAccess)).toEqual(['Model gateway', 'Argo CD']);
    expect(withoutAccess.some((i) => i.label === 'Identity admin')).toBe(false);

    const explicitFalse = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls,
      identityAdminAccess: false,
    }).filter((i) => i.group === 'more');
    expect(labels(explicitFalse)).toEqual(['Model gateway', 'Argo CD']);

    const authorized = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls,
      identityAdminAccess: true,
    }).filter((i) => i.group === 'more');
    expect(labels(authorized)).toEqual(['Identity admin', 'Model gateway', 'Argo CD']);
    expect(authorized.every((i) => i.external)).toBe(true);

    const unsafeUrl = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls: { ...serviceUrls, identity: 'javascript:alert(1)' },
      identityAdminAccess: true,
    }).filter((i) => i.group === 'more');
    expect(labels(unsafeUrl)).toEqual(['Model gateway', 'Argo CD']);

    const insecureHttp = buildNavItems({
      mode: 'hub',
      features: {},
      modules: ['fleet'],
      serviceUrls: { ...serviceUrls, identity: 'http://auth.example.test/admin/hub/console/' },
      identityAdminAccess: true,
    }).filter((i) => i.group === 'more');
    expect(labels(insecureHttp)).toEqual(['Model gateway', 'Argo CD']);
  });
});

describe('spoke menu: Dashboards, Chat, Threads, Boards inline; CRM and Books under Other', () => {
  it('orders a full workspace: inline first, then link-outs, then console pages', () => {
    const items = buildNavItems({
      features: { dashboards: true, pageforge: true },
      serviceUrls: { ...ALL_URLS, wiki: 'https://wiki.example.test' },
    });
    expect(items.map((i) => [i.label, i.group])).toEqual([
      ['Dashboards', 'primary'],
      ['Chat', 'primary'],
      ['Threads', 'primary'],
      ['Boards', 'primary'],
      ['CRM', 'more'],
      ['Books', 'more'],
      ['Wiki', 'more'],
      ['PageForge', 'console'],
      ['Model usage', 'console'],
      ['Specialists', 'console'],
      ['Admin', 'console'],
    ]);
    expect(items.find((i) => i.label === 'Dashboards')).toMatchObject({ href: '/dashboards' });
    expect(items.filter((i) => i.group === 'more').every((i) => i.external)).toBe(true);
  });
  it('leaves out surfaces that are not enabled', () => {
    const items = buildNavItems({
      features: {},
      serviceUrls: {
        crm: 'https://alpha-crm.example.test',
        boards: 'https://alpha-boards.example.test',
      },
    });
    expect(items.map((i) => [i.label, i.group, i.href])).toEqual([
      ['Boards', 'primary', 'https://alpha-boards.example.test'],
      ['CRM', 'more', 'https://alpha-crm.example.test'],
      ['Model usage', 'console', '/model-usage'],
      ['Specialists', 'console', '/specialists'],
      ['Admin', 'console', '/admin'],
    ]);
  });
  it('a null state yields Admin only', () => {
    expect(labels(buildNavItems(null))).toEqual(['Model usage', 'Specialists', 'Admin']);
  });
  it('accepts module-name aliases (planka, twenty, mattermost, open-webui, akaunting) and never duplicates them', () => {
    const items = buildNavItems({
      features: {},
      serviceUrls: {
        planka: 'https://b.example.test',
        twenty: 'https://c.example.test',
        mattermost: 'https://t.example.test',
        'open-webui': 'https://a.example.test',
        akaunting: 'https://k.example.test',
      },
    });
    expect(items.filter((i) => i.external).map((i) => i.href)).toEqual([
      'https://a.example.test',
      'https://t.example.test',
      'https://b.example.test',
      'https://c.example.test',
      'https://k.example.test',
    ]);
  });
  it('the canonical key wins over an alias', () => {
    expect(
      primaryServiceUrl(PRIMARY_SERVICES[2], { boards: 'https://x', planka: 'https://y' }),
    ).toBe('https://x');
    expect(
      primaryServiceUrl(PRIMARY_SERVICES[4], { books: 'https://x', akaunting: 'https://y' }),
    ).toBe('https://x');
  });
  it('unknown service ids land under Other as link-outs', () => {
    const items = buildNavItems({
      features: {},
      serviceUrls: { wiki: 'https://w.example.test', esign: 'https://e.example.test' },
    });
    expect(labels(items.filter((i) => i.group === 'more'))).toEqual(['Wiki', 'Sign']);
  });
});

describe('Threads in Microsoft Teams', () => {
  const teams = 'https://teams.microsoft.com/';
  it('links Teams in the Threads slot when the workspace has no Mattermost', () => {
    const items = buildNavItems({
      features: { dashboards: true },
      serviceUrls: { boards: ALL_URLS.boards, teams },
    });
    expect(items.slice(0, 3).map((i) => [i.label, i.href])).toEqual([
      ['Dashboards', '/dashboards'],
      ['Teams', teams],
      ['Boards', ALL_URLS.boards],
    ]);
    expect(items.find((i) => i.label === 'Teams')).toMatchObject({
      group: 'primary',
      external: true,
      icon: 'groups',
    });
    expect(items.filter((i) => i.label === 'Teams')).toHaveLength(1);
  });
  it('Mattermost wins; Teams then stays a link-out under Other', () => {
    const items = buildNavItems({
      features: {},
      serviceUrls: { mattermost: ALL_URLS.threads, teams },
    });
    expect(items[0]).toMatchObject({ label: 'Threads', href: ALL_URLS.threads, group: 'primary' });
    expect(items.find((i) => i.label === 'Teams')).toMatchObject({ group: 'more', href: teams });
  });
  it('resolveService returns null for a surface that is not enabled', () => {
    expect(resolveService(PRIMARY_SERVICES[1], {})).toBeNull();
    expect(resolveService(PRIMARY_SERVICES[0], { teams })).toBeNull();
  });
});

describe('Website review (WR07): console Website with the flag', () => {
  const siteUrl = { site: 'https://www.sample.example.test' };
  it('adds Website (/website, icon web) before Admin when the flag and the site module are on', () => {
    const pages = buildNavItems({
      features: { websiteReview: true },
      modules: ['site'],
      serviceUrls: siteUrl,
    }).filter((i) => i.group === 'console');
    expect(labels(pages)).toEqual(['Website', 'Model usage', 'Specialists', 'Admin']);
    expect(pages[0]).toMatchObject({ href: '/website', icon: 'web' });
    expect(pages[0].external).toBeUndefined();
  });
  it('hides Website without the flag, even with the site module', () => {
    expect(
      buildNavItems({
        features: { websiteReview: false },
        modules: ['site'],
        serviceUrls: siteUrl,
      }).some((i) => i.href === '/website'),
    ).toBe(false);
  });
  it('shows Website with the flag but no site module: the setup state (WR17)', () => {
    expect(
      buildNavItems({
        features: { websiteReview: true },
        modules: ['planka'],
        serviceUrls: {},
      }).some((i) => i.href === '/website'),
    ).toBe(true);
  });
  it('drops the Public site link-out when the Website page is listed (the page links to production)', () => {
    const items = buildNavItems({
      features: { websiteReview: true },
      serviceUrls: { ...siteUrl, cms: 'https://cms.example.test' },
    });
    expect(items.some((i) => i.label === 'Public site')).toBe(false);
    expect(labels(items.filter((i) => i.group === 'more'))).toEqual(['Website editor']);
  });
  it('keeps Public site as the only website entry without the Website page', () => {
    const more = buildNavItems({ features: {}, serviceUrls: siteUrl }).filter(
      (i) => i.group === 'more',
    );
    expect(more).toEqual([
      {
        href: 'https://www.sample.example.test',
        label: 'Public site',
        icon: 'public',
        external: true,
        group: 'more',
      },
    ]);
  });
});

describe('built-in Wiki (spoke with a docs bucket)', () => {
  it('adds Wiki (/wiki, icon menu_book) first among the console pages', () => {
    const pages = buildNavItems({
      features: { wiki: true, pageforge: true, websiteReview: true },
      modules: ['site'],
      serviceUrls: {},
    }).filter((i) => i.group === 'console');
    expect(labels(pages)).toEqual([
      'Wiki',
      'PageForge',
      'Website',
      'Model usage',
      'Specialists',
      'Admin',
    ]);
    expect(pages[0]).toEqual({ href: '/wiki', label: 'Wiki', icon: 'menu_book', group: 'console' });
  });
  it('hides Wiki without the docs bucket', () => {
    expect(
      buildNavItems({ features: { wiki: false }, serviceUrls: {} }).some((i) => i.label === 'Wiki'),
    ).toBe(false);
    expect(buildNavItems({ features: {}, serviceUrls: {} }).some((i) => i.label === 'Wiki')).toBe(
      false,
    );
  });
  it('replaces a serviceUrls.wiki link-out: one Wiki entry, the built-in page', () => {
    const items = buildNavItems({
      features: { wiki: true },
      serviceUrls: { ...ALL_URLS, wiki: 'https://wiki.example.test' },
    });
    const wikis = items.filter((i) => i.label === 'Wiki');
    expect(wikis).toEqual([{ href: '/wiki', label: 'Wiki', icon: 'menu_book', group: 'console' }]);
    expect(items.some((i) => i.href === 'https://wiki.example.test')).toBe(false);
  });
  it('keeps the link-out when the built-in page is off', () => {
    const items = buildNavItems({
      features: {},
      serviceUrls: { wiki: 'https://wiki.example.test' },
    });
    expect(items.filter((i) => i.label === 'Wiki')).toEqual([
      {
        href: 'https://wiki.example.test',
        label: 'Wiki',
        icon: 'menu_book',
        external: true,
        group: 'more',
      },
    ]);
  });
  it('hub mode is unaffected: no built-in Wiki even with the feature set', () => {
    const hub = buildNavItems({
      mode: 'hub',
      features: { wiki: true },
      modules: ['fleet'],
      serviceUrls: {},
    });
    expect(labels(hub)).toEqual(['Fleet', 'Models', 'Model usage']);
  });
});

describe('Sign service', () => {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const sign = PRIMARY_SERVICES.find((s) => s.id === 'sign')!;
  it('is hidden without a URL', () => {
    expect(resolveService(sign, {})).toBeNull();
    expect(
      buildNavItems({ features: {}, serviceUrls: ALL_URLS }).some((i) => i.label === 'Sign'),
    ).toBe(false);
  });
  it.each(['sign', 'documenso'])('accepts %s and places Sign after Books under Other', (key) => {
    const items = buildNavItems({
      features: {},
      serviceUrls: { ...ALL_URLS, [key]: 'https://sign.example.test' },
    });
    expect(labels(items.filter((i) => i.group === 'more'))).toEqual(['CRM', 'Books', 'Sign']);
    expect(items.find((i) => i.label === 'Sign')).toEqual({
      href: 'https://sign.example.test',
      label: 'Sign',
      icon: 'draw',
      group: 'more',
      external: true,
    });
    expect(resolveService(sign, { [key]: 'https://sign.example.test' })?.description).toBe(
      'Send and sign documents.',
    );
  });
  it('prefers sign and consumes aliases without duplicates', () => {
    const items = buildNavItems({
      features: {},
      serviceUrls: {
        sign: 'https://sign.example.test',
        documenso: 'https://alias.example.test',
        esign: 'https://legacy.example.test',
      },
    });
    expect(items.filter((i) => i.label === 'Sign')).toHaveLength(1);
    expect(items[0].href).toBe('https://sign.example.test');
  });
});
