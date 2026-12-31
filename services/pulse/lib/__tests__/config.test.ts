import { describe, expect, it } from 'vitest';
import { buildConfig, getTenantLinks } from '../config';

const good: Record<string, string | undefined> = {
  PULSE_TENANT_SLUG: 'sample',
  PULSE_CLIENT_NAME: 'Sample Co',
  PULSE_PROFILE: 'standard',
  PULSE_PUBLIC_URL: 'https://sample-pulse.example.test',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'client-sample',
  KEYCLOAK_CLIENT_ID: 'pulse',
  CONTROL_API_URL: 'http://control-api.platform.svc:8080',
  CONTROL_API_TOKEN: 'axt_sample_x',
  PULSE_DASHBOARDS_BUCKET: 'proj-sample-dashboards',
  PULSE_DATASETS_BUCKET: 'proj-sample-datasets',
  PULSE_DOCS_BUCKET: 'proj-sample-docs',
  PULSE_MODULES: 'planka,twenty',
  FEATURE_DASHBOARDS: 'true',
  FEATURE_PUBLIC_DASHBOARDS: 'false',
  FEATURE_EXPERIMENTAL_THING: 'true',
  BOARDS_URL: 'https://boards.example.test',
};

describe('runtime config (schemas/pulse-config.json)', () => {
  it('builds and validates a complete environment', () => {
    const cfg = buildConfig(good);
    expect(cfg.mode).toBe('spoke');
    expect(cfg.tenant).toEqual({
      slug: 'sample',
      displayName: 'Sample Co',
      profile: 'standard',
      publicUrl: 'https://sample-pulse.example.test',
    });
    expect(cfg.auth.realm).toBe('client-sample');
    expect(cfg.auth.sessionIdleSeconds).toBe(43_200);
    expect(cfg.auth.sessionMaxSeconds).toBe(86_400);
    expect(cfg.controlApi).toEqual({
      url: 'http://control-api.platform.svc:8080',
      tokenPresent: true,
    });
    expect(cfg.buckets).toEqual({
      dashboards: 'proj-sample-dashboards',
      datasets: 'proj-sample-datasets',
      docs: 'proj-sample-docs',
    });
    expect(cfg.features).toMatchObject({
      dashboards: true,
      publicDashboards: false,
      pageforge: false,
      experimentalThing: true,
    });
    expect(cfg.modules).toEqual(['planka', 'twenty']);
    expect(cfg.serviceUrls).toEqual({ boards: 'https://boards.example.test' });
  });
  it('fails closed on a missing bucket or realm', () => {
    expect(() => buildConfig({ ...good, PULSE_DATASETS_BUCKET: '' })).toThrow(
      /PULSE_DATASETS_BUCKET/,
    );
    expect(() => buildConfig({ ...good, KEYCLOAK_REALM: undefined })).toThrow(/KEYCLOAK_REALM/);
  });
  it('rejects values the schema does not allow', () => {
    expect(() => buildConfig({ ...good, PULSE_PUBLIC_URL: 'http://plain.example.test' })).toThrow(
      /pulse config invalid/,
    );
    expect(() => buildConfig({ ...good, PULSE_PROFILE: 'gold' })).toThrow(/profile/);
    expect(() => buildConfig({ ...good, PULSE_TENANT_SLUG: 'Client-1' })).toThrow(/slug/);
  });
  it('accepts gs:// and az:// bucket forms next to bare GCS names, and refuses malformed ones (U17)', () => {
    const az = buildConfig({
      ...good,
      PULSE_DASHBOARDS_BUCKET: 'az://sttenanta02a5fcee/dashboards',
      PULSE_DATASETS_BUCKET: 'az://sttenanta02a5fcee.blob.core.windows.net/datasets',
      PULSE_DOCS_BUCKET: 'gs://proj-sample-docs',
    });
    expect(az.buckets).toEqual({
      dashboards: 'az://sttenanta02a5fcee/dashboards',
      datasets: 'az://sttenanta02a5fcee.blob.core.windows.net/datasets',
      docs: 'gs://proj-sample-docs',
    });
    for (const bad of [
      'az://sttenanta02a5fcee',
      'az://St/dashboards',
      'az://st/-dashboards',
      's3://bucket/x',
      'gs://',
      'Proj-Sample',
    ]) {
      expect(() => buildConfig({ ...good, PULSE_DOCS_BUCKET: bad }), bad).toThrow(
        /pulse config invalid/,
      );
    }
  });
  it('tolerates a missing Control API token (read-only console)', () => {
    const cfg = buildConfig({ ...good, CONTROL_API_TOKEN: undefined });
    expect(cfg.controlApi.tokenPresent).toBe(false);
  });
  it('accepts a hub runtime profile and rejects unknown modes', () => {
    const hub = buildConfig({
      ...good,
      PULSE_MODE: 'hub',
      PULSE_PROFILE: 'hub',
      KEYCLOAK_REALM: 'hub',
    });
    expect(hub.mode).toBe('hub');
    expect(hub.tenant.profile).toBe('hub');
    expect(() => buildConfig({ ...good, PULSE_MODE: 'admin' })).toThrow(/PULSE_MODE/);
  });
});

describe('built-in Wiki config', () => {
  it('features.wiki follows the docs bucket in spoke mode', () => {
    expect(buildConfig(good).features.wiki).toBe(true);
    expect(buildConfig({ ...good, PULSE_DOCS_BUCKET: undefined }).features.wiki).toBe(false);
    expect(
      buildConfig({ ...good, PULSE_DOCS_BUCKET: undefined, FEATURE_WIKI: 'true' }).features.wiki,
    ).toBe(false);
    expect(
      buildConfig({ ...good, PULSE_MODE: 'hub', PULSE_PROFILE: 'hub', KEYCLOAK_REALM: 'hub' })
        .features.wiki,
    ).toBe(false);
  });
});

describe('website review config (WR07)', () => {
  it('FEATURE_WEBSITE_REVIEW becomes features.websiteReview', () => {
    expect(buildConfig({ ...good, FEATURE_WEBSITE_REVIEW: 'true' }).features.websiteReview).toBe(
      true,
    );
    expect(buildConfig({ ...good, FEATURE_WEBSITE_REVIEW: 'false' }).features.websiteReview).toBe(
      false,
    );
    expect(buildConfig(good).features.websiteReview).toBe(false);
  });
  it('parses website.pageGroups from WEBSITE_PAGE_GROUPS (JSON)', () => {
    const cfg = buildConfig({
      ...good,
      WEBSITE_PAGE_GROUPS: JSON.stringify([
        { id: 'learn', label: 'Learning Hub', glob: 'site/pages/learn/**' },
      ]),
    });
    expect(cfg.website).toEqual({
      pageGroups: [{ id: 'learn', label: 'Learning Hub', glob: 'site/pages/learn/**' }],
    });
  });
  it('defaults to no page groups when WEBSITE_PAGE_GROUPS is unset or empty', () => {
    expect(buildConfig(good).website).toEqual({ pageGroups: [] });
    expect(buildConfig({ ...good, WEBSITE_PAGE_GROUPS: '  ' }).website).toEqual({ pageGroups: [] });
    expect(buildConfig({ ...good, WEBSITE_PAGE_GROUPS: '[]' }).website).toEqual({ pageGroups: [] });
  });
  it('fails closed on invalid JSON or a group the schema refuses', () => {
    expect(() =>
      buildConfig({ ...good, WEBSITE_PAGE_GROUPS: 'learn:site/pages/learn/**' }),
    ).toThrow(/WEBSITE_PAGE_GROUPS/);
    expect(() =>
      buildConfig({ ...good, WEBSITE_PAGE_GROUPS: JSON.stringify({ id: 'learn' }) }),
    ).toThrow(/WEBSITE_PAGE_GROUPS/);
    expect(() =>
      buildConfig({
        ...good,
        WEBSITE_PAGE_GROUPS: JSON.stringify([
          { id: 'Learn Hub', label: 'x', glob: 'site/pages/**' },
        ]),
      }),
    ).toThrow(/pulse config invalid/);
    expect(() =>
      buildConfig({
        ...good,
        WEBSITE_PAGE_GROUPS: JSON.stringify([{ id: 'learn', label: 'x', glob: '../etc/**' }]),
      }),
    ).toThrow(/pulse config invalid/);
  });
  it('parses tenantLinks from PULSE_TENANT_LINKS (JSON) and keeps them out of serviceUrls', () => {
    const links = {
      pulse: 'https://{slug}-pulse.axle.example',
      boards: 'https://{slug}-boards.axle.example',
      threads: 'https://{slug}-threads.axle.example',
    };
    const cfg = buildConfig({ ...good, PULSE_TENANT_LINKS: JSON.stringify(links) });
    expect(cfg.tenantLinks).toEqual(links);
    expect(Object.values(cfg.serviceUrls).join(' ')).not.toContain('{slug}');
  });
  it('defaults to no tenant links when PULSE_TENANT_LINKS is unset or empty', () => {
    expect(buildConfig(good).tenantLinks).toEqual({});
    expect(buildConfig({ ...good, PULSE_TENANT_LINKS: ' ' }).tenantLinks).toEqual({});
    expect(buildConfig({ ...good, PULSE_TENANT_LINKS: '{}' }).tenantLinks).toEqual({});
  });
  it('fails closed on an unsafe or malformed PULSE_TENANT_LINKS', () => {
    for (const raw of [
      'https://{slug}-pulse.axle.example',
      JSON.stringify(['https://{slug}-pulse.axle.example']),
      JSON.stringify({ pulse: 'http://{slug}-pulse.axle.example' }),
      JSON.stringify({ pulse: 'https://pulse.axle.example' }),
      JSON.stringify({ boards: 'javascript:alert(1)//{slug}' }),
      JSON.stringify({ threads: 'https://{slug}-threads.axle.example?x=1' }),
      JSON.stringify({ chat: 'https://{slug}-chat.axle.example' }),
    ])
      expect(() => buildConfig({ ...good, PULSE_TENANT_LINKS: raw }), raw).toThrow(
        /PULSE_TENANT_LINKS/,
      );
  });
  it('getTenantLinks reads the templates alone and gives none for an invalid value', () => {
    expect(
      getTenantLinks({
        PULSE_TENANT_LINKS: JSON.stringify({ boards: 'https://{slug}-boards.axle.example' }),
      }),
    ).toEqual({ boards: 'https://{slug}-boards.axle.example' });
    expect(getTenantLinks({})).toEqual({});
    expect(
      getTenantLinks({
        PULSE_TENANT_LINKS: JSON.stringify({ boards: 'http://{slug}-boards.axle.example' }),
      }),
    ).toEqual({});
  });
  it('does not treat WEBSITE_PAGE_GROUPS as a service URL', () => {
    const cfg = buildConfig({ ...good, WEBSITE_PAGE_GROUPS: '[]' });
    expect(Object.keys(cfg.serviceUrls)).not.toContain('website-page-groups');
  });
});

describe('session timeout config (#98)', () => {
  it('accepts valid session timeout overrides and rejects invalid or inverted values', () => {
    const cfg = buildConfig({
      ...good,
      PULSE_SESSION_IDLE_SECONDS: '3600',
      PULSE_SESSION_MAX_SECONDS: '14400',
    });
    expect(cfg.auth.sessionIdleSeconds).toBe(3600);
    expect(cfg.auth.sessionMaxSeconds).toBe(14_400);
    expect(() => buildConfig({ ...good, PULSE_SESSION_IDLE_SECONDS: 'abc' })).toThrow(
      /PULSE_SESSION_IDLE_SECONDS/,
    );
    expect(() => buildConfig({ ...good, PULSE_SESSION_IDLE_SECONDS: '120' })).toThrow(
      /between 300 and 86400/,
    );
    expect(() =>
      buildConfig({
        ...good,
        PULSE_SESSION_IDLE_SECONDS: '7200',
        PULSE_SESSION_MAX_SECONDS: '3600',
      }),
    ).toThrow(/PULSE_SESSION_MAX_SECONDS/);
  });
});
