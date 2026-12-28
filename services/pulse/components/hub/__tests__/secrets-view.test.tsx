/** Secrets table (PULSE-SECRETS): stacks on phones, empty and truncated states, no value-like cell. */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LEAK_MARKERS, SECRETS_ANSWER } from '@/lib/hub/__tests__/secrets-fixtures';
import {
  type HubSecretsData,
  type MissingSecret,
  type SecretRow,
  toMissingSecret,
  toSecretRow,
} from '@/lib/hub/secrets';
import {
  HubSecretsView,
  MISSING_COLUMNS,
  NO_EXTERNAL_SECRETS,
  PARTIAL_EXTERNAL_SECRETS,
  REQUEST_NOT_FILED,
  REQUEST_UNKNOWN,
  SECRET_COLUMNS,
  SECRETS_EMPTY,
  SECRETS_TRUNCATED,
} from '../secrets-view';

const rows = SECRETS_ANSWER.items.map(toSecretRow).filter((r): r is SecretRow => r !== null);
const missing = SECRETS_ANSWER.missing
  .map(toMissingSecret)
  .filter((m): m is MissingSecret => m !== null);
const filters = { prefix: '', tenant: '', q: '', migration: '' };
const data = (over: Partial<HubSecretsData> = {}): HubSecretsData => ({
  rows,
  truncated: false,
  missing: [],
  missingTruncated: false,
  unavailable: {},
  ...over,
});

describe('HubSecretsView', () => {
  it('renders a stacked table with a labelled cell per column and filter links', () => {
    const html = renderToStaticMarkup(
      <HubSecretsView model={{ filters, result: { ok: true, data: data() } }} />,
    );
    expect(html).toContain('hub-stack');
    for (const c of SECRET_COLUMNS) expect(html).toContain(`data-label="${c}"`);
    expect(html).toContain('href="/admin/secrets?tenant=acme"');
    expect(html).toContain('href="/admin/secrets?prefix=platform--"');
    expect(html).toContain('Secret names (3)');
    expect(html).not.toContain(SECRETS_TRUNCATED);
    // No form field or attribute for a value: the only inputs are the three filters.
    expect([...html.matchAll(/<input[^>]*name="([a-z]+)"/g)].map((m) => m[1])).toEqual([
      'prefix',
      'tenant',
      'q',
      'migration',
    ]);
    expect(html).not.toMatch(/<textarea|<select|method="post"/i);
    expect(html).not.toMatch(/name="value"|type="password"|Reveal|Copy value/i);
  });
  it('says when the list is empty or cut at 500', () => {
    expect(
      renderToStaticMarkup(
        <HubSecretsView model={{ filters, result: { ok: true, data: data({ rows: [] }) } }} />,
      ),
    ).toContain(SECRETS_EMPTY);
    expect(
      renderToStaticMarkup(
        <HubSecretsView
          model={{ filters, result: { ok: true, data: data({ truncated: true }) } }}
        />,
      ),
    ).toContain(SECRETS_TRUNCATED);
  });
  it('marks a protected name and the current scope tab', () => {
    const prot = [{ ...rows[0], protected: true }];
    const html = renderToStaticMarkup(
      <HubSecretsView
        model={{
          filters: { ...filters, prefix: 'platform--' },
          result: { ok: true, data: data({ rows: prot }) },
        }}
      />,
    );
    expect(html).toContain('>Protected</span>');
    expect(html).toMatch(/aria-current="page"[^>]*>Platform</);
  });

  it('shows the missing section, flags, a collapsed references list and request links (PULSE-SECRETS.1)', () => {
    const html = renderToStaticMarkup(
      <HubSecretsView
        model={{
          filters: { ...filters, tenant: 'acme' },
          result: { ok: true, data: data({ missing }) },
        }}
      />,
    );
    expect(html).toContain('Missing (3)');
    for (const c of MISSING_COLUMNS) expect(html).toContain(`data-label="${c}"`);
    expect(html).toContain('Not in Secret Manager');
    expect(html).toContain('>No enabled version</span>');
    expect(html).toContain('Workload <span');
    expect(html).toMatch(/<details><summary[^>]*>23 workloads<\/summary>/);
    expect(html).toContain('and 3 more');
    expect(html).toContain('>None found<');
    expect(html).toContain(
      'href="/admin/secrets?tenant=acme&amp;request=tenant--acme--NEVER_MADE#request">Request this secret<',
    );
    expect(html).toContain(
      'href="/admin/secrets?tenant=acme&amp;request=platform--hub-agents--CONTROL_API_TOKEN_X#request">Request rotation<',
    );
    expect(html).toContain('>Request a value<');
    expect(html).toMatch(/aria-label="Migration"/);
    expect(html).toContain('href="/admin/secrets?tenant=acme&amp;migration=legacy-mig"');
    for (const m of LEAK_MARKERS) expect(html).not.toContain(m);
  });
  it('opens a prepared request panel that files nothing and links to the Queue', () => {
    const html = renderToStaticMarkup(
      <HubSecretsView
        request="platform--hub-agents--CONTROL_API_TOKEN_X"
        model={{ filters, result: { ok: true, data: data({ missing }) } }}
      />,
    );
    expect(html).toContain('id="request"');
    expect(html).toContain('Rotate platform--hub-agents--CONTROL_API_TOKEN_X');
    expect(html).toContain(REQUEST_NOT_FILED);
    expect(html).toContain('payload name=platform--hub-agents--CONTROL_API_TOKEN_X, restart=true');
    expect(html).toContain('href="/queue"');
    expect(html).not.toMatch(/<form[^>]*method="post"|<button[^>]*type="submit"[^>]*>(?!Filter)/i);
    const unknown = renderToStaticMarkup(
      <HubSecretsView
        request="tenant--zzz--NOPE"
        model={{ filters, result: { ok: true, data: data() } }}
      />,
    );
    expect(unknown).toContain(REQUEST_UNKNOWN);
  });
  it('says in plain words when ExternalSecrets or requests could not be read', () => {
    const off = renderToStaticMarkup(
      <HubSecretsView
        model={{
          filters,
          result: {
            ok: true,
            data: data({
              unavailable: {
                externalSecrets:
                  "ExternalSecrets are not read: the Control API's cluster role does not allow listing ExternalSecrets",
                requests: 'open requests could not be read',
              },
            }),
          },
        }}
      />,
    );
    expect(off).toContain(NO_EXTERNAL_SECRETS);
    expect(off).toContain('Open requests could not be read');
    const part = renderToStaticMarkup(
      <HubSecretsView
        model={{
          filters,
          result: {
            ok: true,
            data: data({
              unavailable: {
                externalSecrets:
                  'ExternalSecrets could not be read in 1 of 9 namespaces; references and missing names may be incomplete',
              },
            }),
          },
        }}
      />,
    );
    expect(part).toContain(PARTIAL_EXTERNAL_SECRETS);
    expect(part).not.toContain(NO_EXTERNAL_SECRETS);
  });
});
