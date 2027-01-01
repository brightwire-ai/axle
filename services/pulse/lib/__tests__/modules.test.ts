import { describe, expect, it } from 'vitest';
import {
  getEnabledModules,
  getServiceUrls,
  isFeatureEnabled,
  isGatedPath,
  isPageforgeEnabled,
  isSpokeDecommissionPreviewEnabled,
} from '../modules';

const base = { PULSE_TENANT_SLUG: 't' };

describe('feature flags (shared image)', () => {
  it('everything is off unless the flag says true', () => {
    expect(isFeatureEnabled('dashboards', base)).toBe(false);
    expect(isFeatureEnabled('pageforge', base)).toBe(false);
    expect(isGatedPath('/dashboards', base)).toBe(true);
    expect(isGatedPath('/api/datasets/x/query', base)).toBe(true);
    expect(isGatedPath('/kiosk/b/index.html', base)).toBe(true);
    expect(isGatedPath('/pageforge', base)).toBe(true);
    expect(isGatedPath('/admin', base)).toBe(false);
  });
  it('FEATURE_DASHBOARDS=true opens dashboards, datasets and kiosk but not public', () => {
    const env = { ...base, FEATURE_DASHBOARDS: 'true' };
    expect(isGatedPath('/dashboards/a/b', env)).toBe(false);
    expect(isGatedPath('/kiosk/b@abcdef0/app.js', env)).toBe(false);
    expect(isGatedPath('/public/d/token', env)).toBe(true);
  });
  it('public dashboards need the parent flag', () => {
    expect(
      isFeatureEnabled('publicDashboards', { ...base, FEATURE_PUBLIC_DASHBOARDS: 'true' }),
    ).toBe(false);
    expect(
      isFeatureEnabled('publicDashboards', {
        ...base,
        FEATURE_DASHBOARDS: 'true',
        FEATURE_PUBLIC_DASHBOARDS: 'true',
      }),
    ).toBe(true);
  });
  it('hub routes exist only in hub mode, with exact prefix matching', () => {
    for (const path of [
      '/assistant',
      '/api/hub/assistant/status',
      '/api/hub/assistant/turns/t1/release',
      '/fleet',
      '/fleet/example',
      '/models',
      '/api/hub/model-auth',
      '/api/hub/model-auth/brightwire/directives',
      '/api/hub',
      '/api/hub/fleet',
      '/spend',
      '/queue',
      '/support',
      '/support/extra',
      '/projects/fleet',
      '/api/hub/spend',
      '/api/hub/queue',
      '/api/hub/projects',
    ]) {
      expect(isGatedPath(path, { PULSE_MODE: 'spoke' })).toBe(true);
      expect(isGatedPath(path, { PULSE_MODE: 'hub' })).toBe(false);
    }
    for (const path of [
      '/assistant-other',
      '/fleet-other',
      '/spending',
      '/queue-x',
      '/support-other',
      '/projects',
      '/projects/fleetwood',
    ]) {
      expect(isGatedPath(path, { PULSE_MODE: 'spoke' })).toBe(false);
    }
  });
  it('hides the decommission preview page and API unless the hub flag is on', () => {
    const off = { PULSE_MODE: 'hub' };
    const on = { PULSE_MODE: 'hub', FEATURE_SPOKE_DECOMMISSION_PREVIEW: 'true' };
    expect(isSpokeDecommissionPreviewEnabled(off)).toBe(false);
    expect(isSpokeDecommissionPreviewEnabled(on)).toBe(true);
    expect(isGatedPath('/fleet/acme/decommission', off)).toBe(true);
    expect(isGatedPath('/api/hub/fleet/acme/decommission-preview', off)).toBe(true);
    expect(isGatedPath('/fleet/acme/decommission', on)).toBe(false);
    expect(isGatedPath('/api/hub/fleet/acme/decommission-preview', on)).toBe(false);
    expect(isGatedPath('/fleet/acme', off)).toBe(false);
  });
  it('/model-usage is shared: never hub-gated', () => {
    for (const env of [{ PULSE_MODE: 'spoke' }, { PULSE_MODE: 'hub' }, {}]) {
      expect(isGatedPath('/model-usage', env)).toBe(false);
      expect(isGatedPath('/model-usage/extra', env)).toBe(false);
    }
  });
  it('/admin is shared: never gated on a spoke or on the hub (only the hub rendering differs)', () => {
    for (const env of [{ PULSE_MODE: 'spoke' }, { PULSE_MODE: 'hub' }, {}])
      expect(isGatedPath('/admin', env)).toBe(false);
  });
  it('the spoke /api/admin/* proxies (CONTROL_API_TOKEN) answer on spokes only', () => {
    for (const env of [{ PULSE_MODE: 'spoke' }, {}])
      expect(isGatedPath('/api/admin/status', env)).toBe(false);
    expect(isGatedPath('/api/admin/status', { PULSE_MODE: 'hub' })).toBe(true);
  });
});

describe('modules and service URLs', () => {
  it('parses PULSE_MODULES', () => {
    expect(getEnabledModules({ PULSE_MODULES: ' Planka, twenty,,planka,Bad Name' })).toEqual([
      'planka',
      'twenty',
    ]);
  });
  it('collects <ID>_URL into a map and skips framework endpoints', () => {
    const urls = getServiceUrls({
      CONTROL_API_URL: 'http://control-api:8080',
      KEYCLOAK_URL: 'https://auth.example.test',
      PULSE_PUBLIC_URL: 'https://t-pulse.example.test',
      BOARDS_URL: 'https://boards.example.test',
      TWENTY_CRM_URL: 'https://crm.example.test/app',
      CHAT_URL: 'javascript:alert(1)',
    });
    expect(urls).toEqual({
      boards: 'https://boards.example.test',
      'twenty-crm': 'https://crm.example.test/app',
    });
  });
});

describe('pageforge module and flag gate', () => {
  it('stays off by default and turns on for either FEATURE_PAGEFORGE=true or PULSE_MODULES containing pageforge', () => {
    expect(isFeatureEnabled('pageforge', base)).toBe(false);
    expect(isPageforgeEnabled(base)).toBe(false);
    expect(isGatedPath('/pageforge', base)).toBe(true);
    expect(isGatedPath('/api/pageforge/folders', base)).toBe(true);

    const byFlag = { ...base, FEATURE_PAGEFORGE: 'true' };
    expect(isFeatureEnabled('pageforge', byFlag)).toBe(true);
    expect(isPageforgeEnabled(byFlag)).toBe(true);
    expect(isGatedPath('/pageforge', byFlag)).toBe(false);
    expect(isGatedPath('/api/pageforge/folders', byFlag)).toBe(false);

    const byModule = { ...base, PULSE_MODULES: 'pageforge' };
    expect(isFeatureEnabled('pageforge', byModule)).toBe(true);
    expect(isPageforgeEnabled(byModule)).toBe(true);
    expect(isGatedPath('/pageforge', byModule)).toBe(false);

    const byModuleList = { ...base, PULSE_MODULES: 'planka,pageforge' };
    expect(isFeatureEnabled('pageforge', byModuleList)).toBe(true);
    expect(isPageforgeEnabled(byModuleList)).toBe(true);

    const byModuleFlagFalse = { ...base, PULSE_MODULES: 'pageforge', FEATURE_PAGEFORGE: 'false' };
    expect(isFeatureEnabled('pageforge', byModuleFlagFalse)).toBe(true);
    expect(isPageforgeEnabled(byModuleFlagFalse)).toBe(true);
    expect(isGatedPath('/pageforge', byModuleFlagFalse)).toBe(false);
  });
});

describe('website review gate (WR07)', () => {
  it('is on only with FEATURE_WEBSITE_REVIEW=true and the site module (or a site URL)', async () => {
    const { isFeatureEnabled, isGatedPath } = await import('../modules');
    expect(
      isFeatureEnabled('websiteReview', { FEATURE_WEBSITE_REVIEW: 'true', PULSE_MODULES: 'site' }),
    ).toBe(true);
    expect(
      isFeatureEnabled('websiteReview', {
        FEATURE_WEBSITE_REVIEW: 'true',
        SITE_URL: 'https://www.sample.example.test',
      }),
    ).toBe(true);
    expect(
      isFeatureEnabled('websiteReview', {
        FEATURE_WEBSITE_REVIEW: 'true',
        PULSE_MODULES: 'planka',
      }),
    ).toBe(false);
    expect(
      isFeatureEnabled('websiteReview', { FEATURE_WEBSITE_REVIEW: 'false', PULSE_MODULES: 'site' }),
    ).toBe(false);
    expect(isGatedPath('/website', { PULSE_MODULES: 'site' })).toBe(true);
    // WR17: the flag alone keeps /website reachable for the setup state; review routes check the module themselves.
    expect(
      isGatedPath('/website', { FEATURE_WEBSITE_REVIEW: 'true', PULSE_MODULES: 'planka' }),
    ).toBe(false);
    expect(isGatedPath('/api/website/status', { PULSE_MODULES: 'site' })).toBe(true);
    expect(
      isGatedPath('/website/publish/confirm', {
        FEATURE_WEBSITE_REVIEW: 'true',
        PULSE_MODULES: 'site',
      }),
    ).toBe(false);
    expect(isGatedPath('/websites', { PULSE_MODULES: 'site' })).toBe(false);
  });
});

describe('built-in Wiki gate (docs bucket, spoke only)', () => {
  it('is on in spoke mode with PULSE_DOCS_BUCKET, off without it or on the hub', async () => {
    const { isFeatureEnabled, isGatedPath, isWikiEnabled } = await import('../modules');
    expect(isWikiEnabled({ PULSE_DOCS_BUCKET: 'proj-sample-docs' })).toBe(true);
    expect(isWikiEnabled({ PULSE_MODE: 'spoke', PULSE_DOCS_BUCKET: 'proj-sample-docs' })).toBe(
      true,
    );
    expect(isWikiEnabled({ PULSE_DOCS_BUCKET: '  ' })).toBe(false);
    expect(isWikiEnabled({})).toBe(false);
    expect(isWikiEnabled({ PULSE_MODE: 'hub', PULSE_DOCS_BUCKET: 'proj-hub-docs' })).toBe(false);
    // No flag: FEATURE_WIKI cannot turn it on without the bucket.
    expect(isFeatureEnabled('wiki', { FEATURE_WIKI: 'true' })).toBe(false);
    for (const path of ['/wiki', '/wiki/customers', '/api/wiki']) {
      expect(isGatedPath(path, {}), path).toBe(true);
      expect(
        isGatedPath(path, { PULSE_MODE: 'hub', PULSE_DOCS_BUCKET: 'proj-hub-docs' }),
        path,
      ).toBe(true);
      expect(isGatedPath(path, { PULSE_DOCS_BUCKET: 'proj-sample-docs' }), path).toBe(false);
    }
  });
});
