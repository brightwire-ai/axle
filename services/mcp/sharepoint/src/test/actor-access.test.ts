import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeSiteUrl, siteMatches } from '../actor-access.js';

test('a channel folder matches its team site and not a neighbouring site', () => {
  const sites = [{ id: 'host,aaa,bbb', webUrl: 'https://contoso.sharepoint.com/sites/Corporate' }];
  assert.equal(
    normalizeSiteUrl('https://contoso.sharepoint.com/sites/Corporate/'),
    'contoso.sharepoint.com/sites/corporate',
  );
  assert.equal(siteMatches(sites, { id: 'host,aaa,bbb', webUrl: '' }), true);
  assert.equal(
    siteMatches(sites, {
      webUrl: 'https://contoso.sharepoint.com/sites/Corporate/Shared Documents/General',
    }),
    true,
  );
  assert.equal(
    siteMatches(sites, { webUrl: 'https://contoso.sharepoint.com/sites/Corporate-HR' }),
    false,
  );
});

import { actorAccess, enforceActorSite } from '../actor-access.js';
import { parseActorAcl } from '../actor-acl.js';
import type { TenantCreds } from '../tenants.js';

const OPEN = 'https://contoso.sharepoint.com/sites/Firm';
function credsWith(actor: string | null, openSites: string[]): TenantCreds {
  return {
    slug: 'contoso',
    actor,
    actorAcl: parseActorAcl({ actorAcl: true, openSites }),
  } as unknown as TenantCreds;
}

test('openSites parses site URLs and refuses anything else', () => {
  assert.deepEqual(
    parseActorAcl({
      actorAcl: true,
      openSites: [' https://Contoso.sharepoint.com/sites/Firm/ ', OPEN],
    }).openSites,
    ['https://contoso.sharepoint.com/sites/Firm'],
  );
  assert.deepEqual(parseActorAcl({ actorAcl: true }).openSites, []);
  for (const bad of [
    'http://contoso.sharepoint.com/sites/Firm',
    'https://evil.example.com/sites/Firm',
    'https://contoso.sharepoint.com/',
    'https://contoso.sharepoint.com/sites/Firm/Shared Documents',
    'Firm',
  ]) {
    assert.throws(() => parseActorAcl({ actorAcl: true, openSites: [bad] }), /openSites/, bad);
  }
});

test('a call with no Microsoft user reads only the open sites', async () => {
  const creds = credsWith(null, [OPEN]);
  const access = await actorAccess(creds);
  assert.ok(access && !access.admin);
  await enforceActorSite(creds, { webUrl: `${OPEN}/Shared Documents/Policies` });
  await assert.rejects(
    () => enforceActorSite(creds, { webUrl: 'https://contoso.sharepoint.com/sites/Litigation' }),
    /not a member/,
  );
  await assert.rejects(
    () =>
      enforceActorSite(creds, { webUrl: 'https://contoso-my.sharepoint.com/personal/ana' }, {
        driveType: 'personal',
        owner: { user: { id: 'ana' } },
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } as any),
    /OneDrive belongs to someone else/,
  );
});

test('without openSites a call with no Microsoft user stays closed, as before', async () => {
  await assert.rejects(() => actorAccess(credsWith(null, [])), /no Microsoft user on it/);
});

test('an index read with no Microsoft user reads every site but not personal OneDrive', async () => {
  const creds = {
    slug: 'contoso',
    actor: null,
    purpose: 'index',
    actorAcl: parseActorAcl({ actorAcl: true }),
  } as unknown as TenantCreds;
  const access = await actorAccess(creds);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  assert.ok(access && access.index && !access.admin);
  await enforceActorSite(creds, { webUrl: 'https://contoso.sharepoint.com/sites/Litigation' });
  await assert.rejects(
    () =>
      enforceActorSite(creds, { webUrl: 'https://contoso-my.sharepoint.com/personal/ana' }, {
        driveType: 'personal',
        owner: { user: { id: 'ana' } },
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } as any),
    /Personal OneDrive is not indexed/,
  );
});

test('indexAllSites false limits index reads to openSites; an unmarked no-user call is unchanged', async () => {
  const off = {
    slug: 'contoso',
    actor: null,
    purpose: 'index',
    actorAcl: parseActorAcl({ actorAcl: true, indexAllSites: false, openSites: [OPEN] }),
  } as unknown as TenantCreds;
  await enforceActorSite(off, { webUrl: `${OPEN}/Shared Documents` });
  await assert.rejects(
    () => enforceActorSite(off, { webUrl: 'https://contoso.sharepoint.com/sites/Litigation' }),
    /not a member/,
  );
  const unmarked = {
    slug: 'contoso',
    actor: null,
    purpose: null,
    actorAcl: parseActorAcl({ actorAcl: true }),
  } as unknown as TenantCreds;
  await assert.rejects(() => actorAccess(unmarked), /no Microsoft user on it/);
  assert.throws(() => parseActorAcl({ actorAcl: true, indexAllSites: 'yes' }), /indexAllSites/);
  assert.equal(parseActorAcl({ actorAcl: true }).indexAllSites, true);
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACL_OFF, loadActorAcl } from '../actor-acl.js';

test('internalDomains: normalized, validated, and changes nothing else in the policy', () => {
  const p = parseActorAcl({
    internalDomains: [' Contoso.COM', '@eu.contoso.com.', 'contoso.com', ''],
  });
  assert.deepEqual(p.internalDomains, ['contoso.com', 'eu.contoso.com']);
  // A policy with only internalDomains keeps every other default (membership checks off).
  assert.deepEqual({ ...p, internalDomains: [] }, ACL_OFF);
  assert.equal(
    parseActorAcl({
      actorAcl: true,
      openSites: [OPEN],
      indexAllSites: false,
      internalDomains: ['contoso.com'],
    }).enabled,
    true,
  );
  // A bad internalDomains value never throws: sharing goes off, the rest of the policy is untouched.
  for (const bad of [
    ['contoso.com', 'not a domain'],
    ['contoso'],
    ['*.contoso.com'],
    ['https://contoso.com'],
    'contoso.com',
    [7],
  ]) {
    const p2 = parseActorAcl({
      actorAcl: true,
      openSites: [OPEN],
      indexAllSites: false,
      internalDomains: bad,
    });
    const { internalDomainsError, ...rest } = p2;
    assert.match(internalDomainsError ?? '', /internalDomains/, JSON.stringify(bad));
    assert.deepEqual(
      rest,
      parseActorAcl({ actorAcl: true, openSites: [OPEN], indexAllSites: false }),
      JSON.stringify(bad),
    );
  }
  assert.match(
    parseActorAcl({ internalDomains: ['contoso.com', 'bad domain'] }).internalDomainsError ?? '',
    /entry "bad domain" is not a domain name/,
  );
  // Other keys keep failing closed.
  assert.throws(
    () => parseActorAcl({ internalDomains: ['contoso.com'], openSites: ['Firm'] }),
    /openSites/,
  );
  assert.throws(
    () => parseActorAcl({ internalDomain: ['contoso.com'] }),
    /unknown key\(s\) internalDomain/,
  );
});

test('a policy file with only internalDomains leaves actorAcl off; a bad entry turns only sharing off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-policy-'));
  try {
    writeFileSync(join(dir, 'contoso.json'), JSON.stringify({ internalDomains: ['Contoso.com'] }));
    const p = loadActorAcl(dir, 'contoso');
    assert.equal(p.enabled, false);
    assert.equal(p.indexAllSites, true);
    assert.deepEqual(p.openSites, []);
    assert.deepEqual(p.internalDomains, ['contoso.com']);
    assert.deepEqual(loadActorAcl(dir, 'other').internalDomains, [], 'no file: no domains');
    writeFileSync(
      join(dir, 'contoso.json'),
      JSON.stringify({ internalDomains: ['contoso.com', 'bad domain'] }),
    );
    const bad = loadActorAcl(dir, 'contoso');
    assert.equal(bad.error, undefined, 'the file still loads');
    assert.equal(bad.enabled, false, 'membership checks stay off, as without internalDomains');
    assert.equal(bad.indexAllSites, true);
    assert.deepEqual(bad.internalDomains, []);
    assert.match(bad.internalDomainsError ?? '', /"bad domain"/);
    writeFileSync(
      join(dir, 'contoso.json'),
      JSON.stringify({ internalDomains: ['contoso.com'], typo: true }),
    );
    assert.equal(
      loadActorAcl(dir, 'contoso').enabled,
      true,
      'an unknown key still fails the file closed',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
