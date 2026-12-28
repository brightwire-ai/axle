import type { ReactNode } from 'react';
import {
  AUDIT_ACTOR_MAX,
  AUDIT_NOISE_READ_LIMIT,
  AUDIT_PREFIXES,
  AUDIT_Q_MAX,
  AUDIT_READ_LIMIT,
  auditHref,
  EMPTY_AUDIT_FILTERS,
  type HubAdminModel,
} from '@/lib/hub/admin';
import { ageHours, formatAge } from '@/lib/hub/control-api';
import { type IdentityAdminAccess, safeIdentityAdminHref } from '@/lib/hub/identity-admin';
import { PLAIN } from '@/lib/hub/notices';
import { safeHref } from '@/lib/hub/queue';
import { cell, ExtLink, HubNotice, HubTable, HubTabs, rowCls, StateBadge, toneOf } from './hub-ui';

export const AUDIT_COLUMNS = ['Time', 'Event', 'Actor', 'Subject', 'Details'];
export const TENANT_COLUMNS = ['Tenant', 'Display name', 'Profile', 'Status', 'Pack', 'Updated'];
export const ADMIN_BREAKGLASS_COLUMNS = [
  'Tenant',
  'Identity',
  'Requester',
  'Ticket',
  'Scope',
  'Granted',
  'Expires',
];
export const RELEASE_COLUMNS = [
  'Name',
  'Kind',
  'Version',
  'Channel',
  'Provenance',
  'On main',
  'Recorded',
];
export const ADOPT_COLUMNS = [
  'Request',
  'Kind',
  'Tenant',
  'Release',
  'Target',
  'Status',
  'Requested',
];
export const POD_COLUMNS = ['Pod', 'Phase', 'Ready', 'Restarts', 'Age'];
export const ARGO_COLUMNS = ['Application', 'Destination', 'Sync', 'Health', 'Operation'];

export const ADMIN_REQUIRED = PLAIN.adminRequired.text;
export const ADMIN_REQUIRED_DETAIL = PLAIN.adminRequired.detail;
export const ADMIN_REAUTH =
  'Your hub sign-in has expired, so these sections read with the Pulse service token, not as you. Sign in again to read as yourself.';
export const TOKENS_NOTE = PLAIN.tokensNote.text;

const short = (id: string) => id.slice(0, 8);
const when = (iso: string | null | undefined) =>
  iso ? <time dateTime={iso}>{iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC')}</time> : '—';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3">
      <h2 className="text-xl font-semibold text-brand-purple">{title}</h2>
      {children}
    </section>
  );
}

export const MACHINE_EVENTS_NOTE =
  'Machine events (llm-proxy budget.spend ticks and the fleet.read, spend.read and llm.read audits of every page view) are hidden.';
/** Said whenever an actor, subject or date filter is set. */
export const SERVER_FILTER_NOTE = 'Filters run on the server, over the whole stream.';

const input =
  'mt-1 block w-full min-h-10 rounded-lg border border-brand-border bg-brand-surface px-2 py-1 text-sm';

/** Server-rendered GET form: tenant stream, prefix, actor, subject, dates. No client JS. */
function AuditSearch({ model }: { model: HubAdminModel }) {
  const { tenants, showAll } = model;
  const filters = model.filters ?? EMPTY_AUDIT_FILTERS;
  // The hub's own slug is the "Hub" option; a tenant already chosen is listed first.
  const hub = model.hubSlug ?? (model.tenantStream ? null : model.slug);
  const slugs = tenants.ok
    ? tenants.data
        .map((t) => t.slug)
        .filter((s) => typeof s === 'string' && s !== filters.tenant && s !== hub)
        .sort()
    : [];
  const options = filters.tenant ? [filters.tenant, ...slugs] : slugs;
  return (
    // biome-ignore lint/a11y/useSemanticElements: element choice is existing markup
    <form
      method="get"
      action="/admin"
      role="search"
      aria-label="Search audit events"
      className="grid gap-3 rounded-xl border border-brand-border p-3 text-sm sm:grid-cols-2 lg:grid-cols-3"
    >
      <label className="block">
        Stream
        <select name="tenant" defaultValue={filters.tenant} className={input}>
          <option value="">Hub</option>
          {options.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        Event prefix
        <input
          name="prefix"
          defaultValue={filters.prefix}
          placeholder="token."
          maxLength={40}
          className={input}
        />
      </label>
      <label className="block">
        Actor contains… (use = for exact or * for prefix)
        <input
          name="actor"
          defaultValue={filters.actor}
          placeholder="casey, =hub or hub-agent:*"
          maxLength={AUDIT_ACTOR_MAX}
          className={input}
        />
      </label>
      <label className="block">
        Subject contains
        <input name="q" defaultValue={filters.q} maxLength={AUDIT_Q_MAX} className={input} />
      </label>
      <label className="block">
        From (UTC)
        <input type="date" name="from" defaultValue={filters.from} className={input} />
      </label>
      <label className="block">
        To (UTC)
        <input type="date" name="to" defaultValue={filters.to} className={input} />
      </label>
      {showAll ? <input type="hidden" name="all" value="1" /> : null}
      <div className="flex items-end gap-3 sm:col-span-2 lg:col-span-3">
        <button
          type="submit"
          className="touch-target md:min-h-10 rounded-lg border border-brand-purple bg-brand-purple px-4 py-1 font-semibold text-brand-surface"
        >
          Search
        </button>
        <a className="touch-target text-brand-purple underline" href="/admin">
          Clear
        </a>
      </div>
    </form>
  );
}

function Audit({ model }: { model: HubAdminModel }) {
  const { audit, prefix, showAll, hiddenNoise, slug } = model;
  // Defaults keep a model built before HP18 (tests, mocks) rendering.
  const filters = model.filters ?? { ...EMPTY_AUDIT_FILTERS, prefix };
  const tenantStream = Boolean(model.tenantStream);
  const readLimit =
    model.readLimit ?? (prefix || showAll ? AUDIT_READ_LIMIT : AUDIT_NOISE_READ_LIMIT);
  const tabs = [
    {
      href: auditHref({ ...filters, prefix: '' }, { all: showAll }),
      label: 'All events',
      current: !prefix,
    },
    ...AUDIT_PREFIXES.map((p) => ({
      href: auditHref({ ...filters, prefix: p }, { all: showAll }),
      label: p,
      current: prefix === p,
    })),
  ];
  const stream = (
    <>
      the <code>{slug}</code> {tenantStream ? 'tenant' : 'hub'} stream
    </>
  );
  const noise = showAll ? (
    <a className="touch-target underline" href={auditHref(filters)}>
      Hide machine events
    </a>
  ) : (
    <>
      {MACHINE_EVENTS_NOTE}
      {hiddenNoise ? ` ${hiddenNoise} hidden.` : ''}{' '}
      <a className="touch-target underline" href={auditHref(filters, { all: true })}>
        Show all
      </a>
    </>
  );
  const scope = model.searchFiltered ? (
    <>
      Up to {readLimit} matching{' '}
      {prefix ? (
        <>
          <code>{prefix}</code>{' '}
        </>
      ) : null}
      events on {stream}, newest first.{prefix ? null : <> {noise}</>}
    </>
  ) : prefix ? (
    <>
      The newest {readLimit} <code>{prefix}</code> events on {stream} (filtered by the Control API).
    </>
  ) : showAll ? (
    <>
      The newest {readLimit} events on {stream}, machine events included.{' '}
      <a className="touch-target underline" href={auditHref(filters)}>
        Hide machine events
      </a>
    </>
  ) : (
    <>
      Of the newest {readLimit} events on {stream}. {MACHINE_EVENTS_NOTE}
      {hiddenNoise ? ` ${hiddenNoise} hidden.` : ''}{' '}
      <a className="touch-target underline" href={auditHref(filters, { all: true })}>
        Show all
      </a>
    </>
  );
  return (
    <Section title={tenantStream ? `Audit stream: ${slug}` : 'Hub audit stream'}>
      <AuditSearch model={model} />
      {model.filterErrors?.length ? <HubNotice>{model.filterErrors.join(' ')}</HubNotice> : null}
      <HubTabs label="Filter audit events by prefix" items={tabs} />
      {!audit.ok ? (
        <HubNotice what="Audit" notice={audit.notice} />
      ) : (
        <>
          <p className="text-xs text-brand-ink-soft">
            {scope} Details show known fields only; the full record stays in the audit bucket.
          </p>
          {model.searchFiltered ? (
            <p role="note" className="text-xs text-brand-ink-soft">
              {SERVER_FILTER_NOTE}
            </p>
          ) : null}
          <HubTable
            caption={
              tenantStream ? `${slug} audit events, newest first` : 'Hub audit events, newest first'
            }
            columns={AUDIT_COLUMNS}
            count={audit.data.length}
            empty={
              model.searchFiltered
                ? 'No matching events.'
                : prefix
                  ? `No matching events in the newest ${readLimit}.`
                  : 'No audit events yet.'
            }
          >
            {audit.data.map((e) => (
              <tr key={e.id} className={rowCls}>
                <th scope="row" className={`${cell} whitespace-nowrap font-normal`}>
                  {when(e.ts)}
                </th>
                <td className={cell}>
                  <code>{e.event}</code>
                </td>
                <td className={`${cell} break-words`}>{e.actor || '—'}</td>
                <td className={`${cell} max-w-xs break-words`}>{e.subject || '—'}</td>
                <td className={`${cell} max-w-sm break-words text-brand-ink-soft`}>
                  {e.summary || '—'}
                </td>
              </tr>
            ))}
          </HubTable>
        </>
      )}
    </Section>
  );
}

function Tenants({ model }: { model: HubAdminModel }) {
  const { tenants } = model;
  return (
    <Section title="Tenants registry">
      {!tenants.ok ? (
        <HubNotice what="Tenants" notice={tenants.notice} />
      ) : (
        <HubTable
          caption="Registered tenants"
          columns={TENANT_COLUMNS}
          count={tenants.data.length}
          empty="No tenants are registered."
        >
          {tenants.data.map((t) => (
            <tr key={t.slug} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                {t.slug}
              </th>
              <td className={cell}>{t.displayName || '—'}</td>
              <td className={cell}>{t.profile || '—'}</td>
              <td className={cell}>
                <StateBadge label={t.status || 'Unknown'} tone={toneOf(t.status)} />
              </td>
              <td className={cell}>
                {t.packName || t.packVersion
                  ? `${t.packName ?? '—'} ${t.packVersion ?? ''}`.trim()
                  : '—'}
              </td>
              <td className={cell}>{when(t.updatedAt)}</td>
            </tr>
          ))}
        </HubTable>
      )}
    </Section>
  );
}

function Breakglass({ model }: { model: HubAdminModel }) {
  const { breakglass } = model;
  return (
    <Section title="Break-glass">
      {!breakglass.ok ? (
        <HubNotice what="Break-glass" notice={breakglass.notice} />
      ) : (
        <>
          <HubTable
            caption="Open break-glass windows, soonest expiry first"
            columns={ADMIN_BREAKGLASS_COLUMNS}
            count={breakglass.data.length}
            empty="No break-glass window is open."
          >
            {breakglass.data.map((g) => (
              <tr key={`${g.slug}/${g.id}`} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold`}>
                  {g.slug}
                </th>
                <td className={cell}>{g.identity ?? '—'}</td>
                <td className={cell}>{g.requester ?? '—'}</td>
                <td className={cell}>{g.ticket ?? '—'}</td>
                <td className={cell}>{g.scope ?? '—'}</td>
                <td className={cell}>{when(g.grantedAt)}</td>
                <td className={cell}>{when(g.expiresAt)}</td>
              </tr>
            ))}
          </HubTable>
          <p className="text-xs text-brand-ink-soft">
            Read-only. Revoking a window from Pulse is a later change.
          </p>
        </>
      )}
    </Section>
  );
}

function Releases({ model }: { model: HubAdminModel }) {
  const { releases, adopts, now } = model;
  return (
    <Section title="Releases">
      {!releases.ok ? (
        <HubNotice what="Releases" notice={releases.notice} />
      ) : (
        <HubTable
          caption="Recent builds (release catalog)"
          columns={RELEASE_COLUMNS}
          count={releases.data.length}
          empty="No releases recorded."
        >
          {releases.data.map((r) => (
            <tr key={r.id} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                {r.name}
              </th>
              <td className={cell}>{r.kind}</td>
              <td className={cell}>
                {r.version ?? (r.gitSha ? <code>{r.gitSha.slice(0, 8)}</code> : '—')}
              </td>
              <td className={cell}>{r.channel ?? '—'}</td>
              <td className={cell}>{r.provenance ?? '—'}</td>
              <td className={cell}>
                {r.onMain === true ? 'Yes' : r.onMain === false ? 'No' : 'Unknown'}
              </td>
              <td className={cell}>
                {formatAge(ageHours(r.createdAt, now))}
                {r.createdAt ? ' ago' : ''}
              </td>
            </tr>
          ))}
        </HubTable>
      )}
      {!adopts.ok ? (
        <HubNotice what="Adopts" notice={adopts.notice} />
      ) : (
        <HubTable
          caption="Recent adopts (pack-pin and image-pin requests)"
          columns={ADOPT_COLUMNS}
          count={adopts.data.length}
          empty="No adopt requests."
        >
          {adopts.data.map((a) => (
            <tr key={a.id} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                <code>{short(a.id)}</code>
              </th>
              <td className={cell}>{a.kind}</td>
              <td className={cell}>{a.slug || '—'}</td>
              <td className={cell}>{a.release}</td>
              <td className={cell}>{a.target}</td>
              <td className={cell}>
                <StateBadge label={a.status} tone={toneOf(a.status)} />
              </td>
              <td className={cell}>
                {formatAge(ageHours(a.createdAt, now))}
                {a.createdAt ? ' ago' : ''}
              </td>
            </tr>
          ))}
        </HubTable>
      )}
    </Section>
  );
}

function Workloads({ model }: { model: HubAdminModel }) {
  const { argo, now } = model;
  return (
    <Section title="Hub workloads">
      {model.pods.map(({ namespace, result }) =>
        !result.ok ? (
          <HubNotice key={namespace} what={`Pods in ${namespace}`} notice={result.notice} />
        ) : (
          <HubTable
            key={namespace}
            caption={`Pods in ${namespace}`}
            columns={POD_COLUMNS}
            count={result.data.length}
            empty={`No pods in ${namespace}.`}
          >
            {result.data.map((p) => (
              <tr key={p.name} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold break-all`}>
                  {p.name}
                </th>
                <td className={cell}>
                  <StateBadge
                    label={p.phase ?? 'Unknown'}
                    tone={
                      p.phase === 'Running' || p.phase === 'Succeeded'
                        ? 'healthy'
                        : p.phase === 'Pending'
                          ? 'degraded'
                          : p.phase === 'Failed'
                            ? 'down'
                            : 'unknown'
                    }
                  />
                </td>
                <td className={cell}>{p.ready ?? '—'}</td>
                <td className={cell}>{typeof p.restarts === 'number' ? p.restarts : '—'}</td>
                <td className={cell}>{formatAge(ageHours(p.startedAt, now))}</td>
              </tr>
            ))}
          </HubTable>
        ),
      )}
      {!argo.ok ? (
        <HubNotice what="Argo CD applications" notice={argo.notice} />
      ) : (
        <HubTable
          caption="Argo CD applications"
          columns={ARGO_COLUMNS}
          count={argo.data.length}
          empty="No Argo CD applications."
        >
          {argo.data.map((a) => (
            <tr key={a.name} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                {a.name}
              </th>
              <td className={cell}>{a.destination?.namespace || a.destination?.name || '—'}</td>
              <td className={cell}>
                <StateBadge label={a.sync?.status ?? 'Unknown'} tone={toneOf(a.sync?.status)} />
                {a.sync?.revision ? (
                  <span className="block text-brand-ink-soft">
                    <code>{a.sync.revision}</code>
                  </span>
                ) : null}
              </td>
              <td className={cell}>
                <StateBadge label={a.health?.status ?? 'Unknown'} tone={toneOf(a.health?.status)} />
              </td>
              <td className={cell}>{a.operation?.phase || '—'}</td>
            </tr>
          ))}
        </HubTable>
      )}
    </Section>
  );
}

const DEFAULT_IDENTITY_ADMIN: IdentityAdminAccess = {
  allowed: false,
  reason: 'missing-console-role',
  roles: [],
  operatorGroup: null,
};

function identityConsoleDetail(access: IdentityAdminAccess): string {
  const base = PLAIN.identityConsoleMissing.detail;
  return access.operatorGroup
    ? `${base} Dedicated human-only operator group: ${access.operatorGroup}.`
    : base;
}

function Tools({
  serviceUrls,
  identityAdmin = DEFAULT_IDENTITY_ADMIN,
}: {
  serviceUrls: Record<string, string>;
  identityAdmin?: IdentityAdminAccess;
}) {
  const identityHref = safeIdentityAdminHref(serviceUrls);
  const argoHref = safeHref(serviceUrls.argo);
  const showIdentityItem = identityAdmin.reason !== 'not-admin';
  const verifiedDetail =
    identityAdmin.roles.length > 0
      ? `Verified hub realm-management roles: ${identityAdmin.roles.join(', ')}. Never grant realm-management roles to hub-admins.`
      : identityAdmin.operatorGroup
        ? `Authorized via dedicated human-only operator group: ${identityAdmin.operatorGroup}. Never grant realm-management roles to hub-admins.`
        : null;
  return (
    <Section title="Identity and tools">
      <ul className="list-disc space-y-1 pl-6 text-sm">
        {showIdentityItem ? (
          <li>
            {!identityHref ? (
              <>
                Keycloak hub console (users and groups):{' '}
                <span title="serviceUrls.identity">not set up yet (ask the hub admin)</span>
              </>
            ) : identityAdmin.allowed ? (
              <>
                <ExtLink href={identityHref}>Keycloak hub console (users and groups)</ExtLink>{' '}
                <span className="text-xs text-brand-ink-soft" title={verifiedDetail ?? undefined}>
                  (Keycloak console access verified
                  {identityAdmin.roles.length > 0 ? `: ${identityAdmin.roles.join(', ')}` : ''})
                </span>
              </>
            ) : (
              <>
                Keycloak hub console (users and groups):{' '}
                <span className="text-brand-ink-soft">access not granted for this account</span>
              </>
            )}
          </li>
        ) : null}
        <li>
          {argoHref ? (
            <ExtLink href={argoHref}>Argo CD</ExtLink>
          ) : (
            <>
              Argo CD: <span title="serviceUrls.argo">not set up yet (ask the hub admin)</span>
            </>
          )}
        </li>
      </ul>
      {showIdentityItem && identityHref && !identityAdmin.allowed ? (
        <HubNotice detail={identityConsoleDetail(identityAdmin)}>
          {PLAIN.identityConsoleMissing.text}
        </HubNotice>
      ) : null}
      <HubNotice detail={PLAIN.tokensNote.detail}>{TOKENS_NOTE}</HubNotice>
    </Section>
  );
}

/** The hub Admin page body (read-only). `reauth`: the admin's sign-in expired and reads fell back to the service token. */
export function HubAdminView({
  model,
  serviceUrls,
  reauth = false,
  identityAdmin,
}: {
  model: HubAdminModel;
  serviceUrls: Record<string, string>;
  reauth?: boolean;
  identityAdmin?: IdentityAdminAccess;
}) {
  return (
    <>
      {reauth ? (
        <HubNotice>
          {ADMIN_REAUTH}{' '}
          <a
            className="touch-target text-brand-purple underline"
            href="/auth/signin?callbackUrl=%2Fadmin"
          >
            Sign in
          </a>
        </HubNotice>
      ) : null}
      <Audit model={model} />
      <Tenants model={model} />
      <Breakglass model={model} />
      <Releases model={model} />
      <Workloads model={model} />
      <Tools serviceUrls={serviceUrls} identityAdmin={identityAdmin} />
    </>
  );
}
