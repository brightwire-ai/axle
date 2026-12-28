import {
  canCreateMissing,
  canEnterMissing,
  canEnterValue,
  canRevealSecret,
} from '@/lib/hub/secret-entry';
import { VALUES_WRITE_ONLY } from '@/lib/hub/secret-entry-copy';
import {
  type HubSecretsData,
  type HubSecretsModel,
  type MissingSecret,
  migrationValues,
  requestDraft,
  SECRET_PREFIXES,
  type SecretFilters,
  type SecretRow,
  secretsHref,
} from '@/lib/hub/secrets';
import { cell, HubNotice, HubTable, HubTabs, rowCls, StateBadge } from './hub-ui';
import { AddSecretControl, SecretRevealControl } from './secret-actions-control';
import { SecretEntryControl, type SecretEntryGate } from './secret-entry-control';

/** Hub Secrets page (PULSE-SECRETS, PULSE-SECRETS.1): names and metadata only. No column, cell or attribute carries a value. */

export const SECRET_COLUMNS = [
  'Name',
  'Scope',
  'Tenant',
  'Labels',
  'Versions',
  'Latest version',
  'Used by',
  'Created',
  'Last rotated',
  'Request',
];
export const MISSING_COLUMNS = ['Name', 'Problem', 'Expected by', 'Request'];
export const SECRETS_INTRO =
  'Names and details only. Secret values are never read or shown here, and each time this list is opened it is recorded in the hub audit stream.';
/** Shown when the admin can enter values (placeholders, missing integration credentials, names with no enabled version). */
export const ENTRY_INTRO = `Hub admins can enter a value for a placeholder, a missing integration credential, or a name with no enabled version, after a confirmation step. ${VALUES_WRITE_ONLY}`;
export const SECRETS_REAUTH =
  'Your hub sign-in has expired, so this list could not be read as you. Sign in again to see it.';
export const SECRETS_TRUNCATED =
  'Only the first 500 matching names are shown. Narrow the list with a prefix, tenant or name search.';
export const SECRETS_EMPTY = 'No secret names match these filters.';
export const MISSING_EMPTY = 'Nothing expected is missing for these filters.';
export const MISSING_TRUNCATED =
  'Only the first 200 missing names are shown. Narrow the list to see the rest.';
export const NO_EXTERNAL_SECRETS =
  'The hub cannot read which workloads use each secret right now, so the Used by column and the secrets workloads expect are not checked. Secrets named by open requests are still checked.';
export const PARTIAL_EXTERNAL_SECRETS =
  'Some namespaces could not be read, so Used by and the missing list may be incomplete.';
export const NO_REQUESTS = 'Open requests could not be read, so secrets they name are not checked.';
export const REQUEST_NOT_FILED =
  'Pulse does not file requests. Hand the text below to a hub agent (or put it on a ticket); the request then waits in the Queue for a hub admin to approve.';
export const REQUEST_UNKNOWN =
  'That name is not in this list. Clear the filters, then open the request link from the row.';

const when = (iso: string | null) => (iso ? <time dateTime={iso}>{iso.slice(0, 10)}</time> : '—');
const input =
  'mt-1 block w-full min-h-10 rounded-lg border border-brand-border bg-brand-surface px-2 py-1 text-sm';
const link = 'text-brand-purple underline';
const pill = 'ml-2 rounded-full border border-brand-border px-2 font-sans text-xs';
const STATE_WORDS: Record<NonNullable<SecretRow['latestState']>, string> = {
  ENABLED: 'Enabled',
  DISABLED: 'Disabled',
  DESTROYED: 'Destroyed',
};

function Labels({ labels }: { labels: Record<string, string> }) {
  const entries = Object.entries(labels);
  if (!entries.length) return <span className="text-brand-ink-soft">—</span>;
  return (
    <ul className="flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <li key={k} className="rounded-full border border-brand-border px-2 text-xs">
          {k.replace(/^axle-/, '')}: {v}
        </li>
      ))}
    </ul>
  );
}

/** Referencing ExternalSecrets, collapsed: a count, the list behind a disclosure. */
function UsedBy({ r }: { r: SecretRow }) {
  if (r.referencedBy === null) return <span className="text-brand-ink-soft">Unknown</span>;
  if (!r.referencedBy.length) return <span className="text-brand-ink-soft">None found</span>;
  const total = r.referenceCount ?? r.referencedBy.length;
  const more = total - r.referencedBy.length;
  return (
    <details>
      <summary className="touch-target cursor-pointer">
        {total} {total === 1 ? 'workload' : 'workloads'}
      </summary>
      <ul className="mt-1 space-y-1 font-mono text-xs">
        {r.referencedBy.map((x) => (
          <li key={`${x.namespace}/${x.name}`} className="break-all">
            {x.namespace}/{x.name}
          </li>
        ))}
        {more > 0 ? <li className="font-sans text-brand-ink-soft">and {more} more</li> : null}
      </ul>
    </details>
  );
}

/** A plain function returning the `tr` (not a component), so HubTable can label its cells for the phone cards. */
function secretRow(r: SecretRow, filters: SecretFilters, entry: SecretEntryGate | null) {
  return (
    <tr key={r.name} className={rowCls}>
      <th scope="row" className={`${cell} break-all font-mono text-xs font-normal`}>
        {r.name}
        {r.protected ? (
          <span
            className={pill}
            title="Control-plane or provider secret: agents cannot create or change it."
          >
            Protected
          </span>
        ) : null}
        {r.noEnabledVersion ? (
          <span
            className={pill}
            title="No enabled version: whatever reads this name gets nothing until a value is added."
          >
            No enabled version
          </span>
        ) : null}
      </th>
      <td className={cell}>
        {r.scope === 'platform'
          ? 'Platform'
          : r.family === 'int'
            ? `Tenant (integration${r.integration ? `: ${r.integration}` : ''})`
            : 'Tenant'}
      </td>
      <td className={cell}>
        {r.tenant ? (
          <a className={link} href={secretsHref({ tenant: r.tenant })}>
            {r.tenant}
          </a>
        ) : (
          '—'
        )}
      </td>
      <td className={cell}>
        <Labels labels={r.labels} />
      </td>
      <td className={cell}>
        {r.versionCount === null ? 'Unknown' : r.versionCount === 0 ? 'None yet' : r.versionCount}
      </td>
      <td className={cell}>
        {r.latestState ? (
          <StateBadge
            label={STATE_WORDS[r.latestState]}
            tone={
              r.latestState === 'ENABLED'
                ? 'healthy'
                : r.latestState === 'DISABLED'
                  ? 'degraded'
                  : 'down'
            }
          />
        ) : (
          '—'
        )}
        {r.latestAt ? (
          <span className="ml-1 text-xs text-brand-ink-soft">{when(r.latestAt)}</span>
        ) : null}
      </td>
      <td className={cell}>
        <UsedBy r={r} />
      </td>
      <td className={cell}>{when(r.createdAt)}</td>
      <td className={cell}>
        {r.lastRotatedAt ? when(r.lastRotatedAt) : 'Never'}
        {r.nextRotationAt ? (
          <span className="block text-xs text-brand-ink-soft">Next: {when(r.nextRotationAt)}</span>
        ) : null}
      </td>
      <td className={cell}>
        <a className={link} href={secretsHref(filters, r.name)}>
          {r.protected
            ? 'How to change'
            : r.rotatable
              ? 'Request rotation'
              : r.noEnabledVersion
                ? 'Request a value'
                : 'Request a change'}
        </a>
        {entry && canEnterValue(r) ? (
          <div className="mt-2">
            <SecretEntryControl name={r.name} gate={entry} />
          </div>
        ) : null}
        {entry && canRevealSecret(r) ? <SecretRevealControl name={r.name} gate={entry} /> : null}
      </td>
    </tr>
  );
}

function missingRow(
  m: MissingSecret,
  filters: SecretFilters,
  entry: SecretEntryGate | null,
  row: SecretRow | null,
) {
  return (
    <tr key={`${m.name}|${m.source}|${m.ref}`} className={rowCls}>
      <th scope="row" className={`${cell} break-all font-mono text-xs font-normal`}>
        {m.name}
      </th>
      <td className={cell}>
        {m.reason === 'absent' ? 'Not in Secret Manager' : 'No enabled version'}
      </td>
      <td className={cell}>
        {m.source === 'request' ? (
          <>
            Open request <span className="font-mono text-xs">{m.ref}</span>
          </>
        ) : (
          <>
            Workload <span className="break-all font-mono text-xs">{m.ref}</span>
          </>
        )}
      </td>
      <td className={cell}>
        <a className={link} href={secretsHref(filters, m.name)}>
          {m.reason === 'absent' ? 'Request this secret' : 'Request a value'}
        </a>
        {entry && canEnterMissing(m, row) ? (
          <div className="mt-2">
            <SecretEntryControl name={m.name} gate={entry} />
          </div>
        ) : null}
        {entry && canCreateMissing(m, row) ? (
          <div className="mt-2">
            <AddSecretControl gate={entry} initialName={m.name} label="Add secret" />
          </div>
        ) : null}
      </td>
    </tr>
  );
}

function Filters({ model, data }: { model: HubSecretsModel; data: HubSecretsData | null }) {
  const f = model.filters;
  const family = SECRET_PREFIXES.find((p) => f.prefix === p) ?? (f.prefix ? 'custom' : '');
  const values = data ? migrationValues(data.rows) : [];
  if (f.migration && !values.includes(f.migration)) values.push(f.migration);
  return (
    <div className="space-y-3">
      <HubTabs
        label="Secret scope"
        items={[
          { href: secretsHref({ ...f, prefix: '' }), label: 'All', current: family === '' },
          {
            href: secretsHref({ ...f, prefix: 'platform--' }),
            label: 'Platform',
            current: family === 'platform--',
          },
          {
            href: secretsHref({ ...f, prefix: 'tenant--' }),
            label: 'Tenant',
            current: family === 'tenant--',
          },
          {
            href: secretsHref({ ...f, prefix: 'int--' }),
            label: 'Integrations',
            current: family === 'int--',
          },
        ]}
      />
      {values.length ? (
        <HubTabs
          label="Migration"
          items={[
            {
              href: secretsHref({ ...f, migration: '' }),
              label: 'Any migration',
              current: !f.migration,
            },
            ...values.map((v) => ({
              href: secretsHref({ ...f, migration: v }),
              label: `Migration: ${v}`,
              current: f.migration === v,
            })),
          ]}
        />
      ) : null}
      {/** biome-ignore lint/a11y/useSemanticElements: element choice is existing markup */}
      <form
        method="get"
        action="/admin/secrets"
        role="search"
        aria-label="Filter secret names"
        className="grid gap-3 rounded-xl border border-brand-border p-3 text-sm sm:grid-cols-2 lg:grid-cols-5"
      >
        <label className="block">
          Name prefix
          <input
            name="prefix"
            defaultValue={f.prefix}
            placeholder="tenant--acme--"
            maxLength={50}
            className={input}
          />
        </label>
        <label className="block">
          Tenant
          <input
            name="tenant"
            defaultValue={f.tenant}
            placeholder="acme"
            maxLength={32}
            className={input}
          />
        </label>
        <label className="block">
          Name contains
          <input
            name="q"
            defaultValue={f.q}
            placeholder="API_KEY"
            maxLength={80}
            className={input}
          />
        </label>
        <label className="block">
          Migration
          <input
            name="migration"
            defaultValue={f.migration}
            placeholder="legacy-mig"
            maxLength={63}
            className={input}
          />
        </label>
        <div className="flex items-end gap-3">
          <button
            type="submit"
            className="min-h-10 rounded-lg bg-brand-purple px-4 font-semibold text-brand-surface"
          >
            Filter
          </button>
          <a className={link} href="/admin/secrets">
            Clear
          </a>
        </div>
      </form>
    </div>
  );
}

/** The prepared request for `?request=<name>`: text to hand on, never a form, never a write. */
function RequestPanel({
  name,
  data,
  filters,
}: {
  name: string;
  data: HubSecretsData;
  filters: SecretFilters;
}) {
  const row = data.rows.find((r) => r.name === name) ?? null;
  const missing = data.missing.filter((m) => m.name === name);
  return (
    <section
      id="request"
      aria-labelledby="request-title"
      className="space-y-2 rounded-xl border border-brand-border p-3 text-sm"
    >
      {!row && !missing.length ? (
        <>
          <h2 id="request-title" className="font-semibold text-brand-purple">
            Request for {name}
          </h2>
          <HubNotice>{REQUEST_UNKNOWN}</HubNotice>
        </>
      ) : (
        (() => {
          const d = requestDraft(name, row, missing);
          return (
            <>
              <h2 id="request-title" className="break-all font-semibold text-brand-purple">
                {d.title}
              </h2>
              <p>{d.explanation}</p>
              <HubNotice>{REQUEST_NOT_FILED}</HubNotice>
              {/** biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria props are existing markup */}
              <pre
                className="whitespace-pre-wrap break-all rounded-lg bg-brand-surface-soft p-2 font-mono text-xs"
                aria-label="Prepared request text"
              >
                {d.text}
              </pre>
            </>
          );
        })()
      )}
      <p className="flex flex-wrap gap-3">
        <a className={link} href="/queue">
          Open the Queue
        </a>
        <a className={link} href={secretsHref(filters)}>
          Close
        </a>
      </p>
    </section>
  );
}

/**
 * `entry`: the "Enter value" gate for this admin (null = no entry controls, e.g. a viewer). The page passes it only for
 * a Pulse admin; the Control API decides the person and the name again on every step.
 */
export function HubSecretsView({
  model,
  reauth = false,
  filterErrors = [],
  request = '',
  entry = null,
  tenants = [],
}: {
  model: HubSecretsModel;
  reauth?: boolean;
  filterErrors?: string[];
  request?: string;
  entry?: SecretEntryGate | null;
  tenants?: string[];
}) {
  const r = model.result;
  const data = r.ok ? r.data : null;
  const es = data?.unavailable.externalSecrets ?? null;
  // "could not be read in N of M namespaces" is partial; anything else means no ExternalSecret was read.
  const partial = es !== null && / of \d+ namespaces/.test(es);
  return (
    <div className="space-y-4">
      <HubNotice>{SECRETS_INTRO}</HubNotice>
      {entry ? <HubNotice>{ENTRY_INTRO}</HubNotice> : null}
      {entry ? (
        <div>
          <AddSecretControl gate={entry} tenants={tenants} />
        </div>
      ) : null}
      {reauth ? <HubNotice>{SECRETS_REAUTH}</HubNotice> : null}
      {filterErrors.map((e) => (
        <HubNotice key={e}>{e}</HubNotice>
      ))}
      <Filters model={model} data={data} />
      {data ? (
        <>
          {request ? <RequestPanel name={request} data={data} filters={model.filters} /> : null}
          {es !== null ? (
            <HubNotice detail={es}>
              {partial ? PARTIAL_EXTERNAL_SECRETS : NO_EXTERNAL_SECRETS}
            </HubNotice>
          ) : null}
          {data.unavailable.requests ? (
            <HubNotice detail={data.unavailable.requests}>{NO_REQUESTS}</HubNotice>
          ) : null}
          <section aria-label="Expected but missing" className="space-y-2">
            {data.missingTruncated ? <HubNotice>{MISSING_TRUNCATED}</HubNotice> : null}
            <HubTable
              caption={`Missing (${data.missing.length})`}
              columns={MISSING_COLUMNS}
              empty={MISSING_EMPTY}
              count={data.missing.length}
            >
              {data.missing.map((m) =>
                missingRow(
                  m,
                  model.filters,
                  entry,
                  data.rows.find((x) => x.name === m.name) ?? null,
                ),
              )}
            </HubTable>
          </section>
          {data.truncated ? <HubNotice>{SECRETS_TRUNCATED}</HubNotice> : null}
          <HubTable
            caption={`Secret names (${data.rows.length})`}
            columns={SECRET_COLUMNS}
            empty={SECRETS_EMPTY}
            count={data.rows.length}
          >
            {data.rows.map((row) => secretRow(row, model.filters, entry))}
          </HubTable>
        </>
      ) : (
        <HubNotice what="Secrets" notice={r.ok ? '' : r.notice} />
      )}
    </div>
  );
}
