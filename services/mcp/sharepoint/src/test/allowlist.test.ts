/**
 * Site allowlist unit tests for mcp-sharepoint.
 *
 *   - empty allowlist allows any site
 *   - id match
 *   - host+path match against webUrl, whole path segments only
 *   - reject non-match
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertSiteAllowed, SafetyError } from '../graph.js';
import type { TenantCreds } from '../tenants.js';

function creds(allow: string[]): TenantCreds {
  return {
    slug: 'alpha',
    tenantId: 'tid',
    clientId: 'cid',
    clientSecret: 'sec',
    siteAllowlist: allow,
  };
}

describe('assertSiteAllowed — empty allowlist', () => {
  it('allows any site when allowlist empty', () => {
    const c = creds([]);
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, {
        id: 'site-anything',
        webUrl: 'https://other.sharepoint.com/sites/x',
      }),
    );
    assert.doesNotThrow(() => assertSiteAllowed(c, 'bare-site-id'));
  });
});

describe('assertSiteAllowed — id match', () => {
  it('allows when site id exactly matches an entry', () => {
    const c = creds(['site-id-abc', 'other-id']);
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, { id: 'site-id-abc', webUrl: 'https://x.sharepoint.com/sites/nope' }),
    );
  });

  it('allows bare string site id match', () => {
    const c = creds(['site-id-abc']);
    assert.doesNotThrow(() => assertSiteAllowed(c, 'site-id-abc'));
  });
});

describe('assertSiteAllowed — host path match', () => {
  it('allows when webUrl host+path contains allowlist entry', () => {
    const c = creds(['contoso.sharepoint.com:/sites/pilot']);
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, {
        id: 'graph-composite-id',
        webUrl: 'https://contoso.sharepoint.com/sites/pilot',
      }),
    );
  });

  it('allows substring host path (child path under allowed prefix)', () => {
    const c = creds(['contoso.sharepoint.com:/sites/pilot']);
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, {
        id: 'x',
        webUrl: 'https://contoso.sharepoint.com/sites/pilot/Shared%20Documents',
      }),
    );
  });
});

describe('assertSiteAllowed — whole path segments only', () => {
  it('rejects a sibling site whose path merely starts with the entry', () => {
    const c = creds(['contoso.sharepoint.com:/sites/matter12']);
    for (const url of [
      'https://contoso.sharepoint.com/sites/matter123',
      'https://contoso.sharepoint.com/sites/matter12archive',
      'https://evilcontoso.sharepoint.com/sites/matter12',
    ]) {
      assert.throws(() => assertSiteAllowed(c, { id: 'x', webUrl: url }), /not on allowlist/, url);
    }
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, { id: 'x', webUrl: 'https://contoso.sharepoint.com/sites/matter12/' }),
    );
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, {
        id: 'x',
        webUrl: 'https://contoso.sharepoint.com/sites/matter12/subsite',
      }),
    );
  });

  it('a host-less entry still matches whole segments, with or without a leading slash', () => {
    for (const entry of ['sites/pilot', '/sites/pilot']) {
      const c = creds([entry]);
      assert.doesNotThrow(
        () =>
          assertSiteAllowed(c, { id: 'x', webUrl: 'https://contoso.sharepoint.com/sites/pilot' }),
        entry,
      );
      assert.doesNotThrow(
        () =>
          assertSiteAllowed(c, {
            id: 'x',
            webUrl: 'https://contoso.sharepoint.com/sites/pilot/sub',
          }),
        entry,
      );
      assert.throws(
        () =>
          assertSiteAllowed(c, { id: 'x', webUrl: 'https://contoso.sharepoint.com/sites/pilot2' }),
        /not on allowlist/,
        entry,
      );
    }
  });

  it('an entry naming a host is anchored: a crafted path on another host never matches', () => {
    const c = creds(['contoso.sharepoint.com:/sites/pilot']);
    for (const url of [
      'https://evil.sharepoint.com/sites/a/contoso.sharepoint.com/sites/pilot',
      'https://contoso.sharepoint.com/sites/evil/contoso.sharepoint.com/sites/pilot',
      'https://contoso-my.sharepoint.com/personal/x/contoso.sharepoint.com/sites/pilot',
      'https://evil.sharepoint.com/sites/a/contoso.sharepoint.com/sites/pilot/sub',
    ]) {
      assert.throws(() => assertSiteAllowed(c, { id: 'x', webUrl: url }), /not on allowlist/, url);
    }
  });

  it("a host entry covers the host's sites but not the -my (OneDrive) host", () => {
    const c = creds(['contoso.sharepoint.com']);
    assert.doesNotThrow(() =>
      assertSiteAllowed(c, { id: 'x', webUrl: 'https://contoso.sharepoint.com/sites/any' }),
    );
    assert.throws(
      () =>
        assertSiteAllowed(c, {
          id: 'x',
          webUrl: 'https://contoso-my.sharepoint.com/personal/jane',
        }),
      /not on allowlist/,
    );
  });
});

describe('assertSiteAllowed — reject non-match', () => {
  it('rejects when neither id nor webUrl matches', () => {
    const c = creds(['contoso.sharepoint.com:/sites/pilot', 'allowed-site-id']);
    assert.throws(
      () =>
        assertSiteAllowed(c, {
          id: 'other-site-id',
          webUrl: 'https://fabrikam.sharepoint.com/sites/secret',
        }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /not on allowlist/);
        assert.match((e as Error).message, /alpha/);
        return true;
      },
    );
  });

  it('rejects bare id that is not listed', () => {
    const c = creds(['allowed-only']);
    assert.throws(() => assertSiteAllowed(c, 'not-allowed'), /not on allowlist/);
  });
});
