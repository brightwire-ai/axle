import type { HubResult } from '@/lib/hub/control-api';
import type {
  AssistantClassAMode,
  AssistantClassBMode,
  MergePermissionsMatrix,
} from '@/lib/hub/merge-permissions';
import { MergePermissionsSelector } from './merge-permissions-selector';

function currentAssistantModes(m: MergePermissionsMatrix): {
  classA: AssistantClassAMode;
  classB: AssistantClassBMode;
} {
  const row = m.rows.find((r) => r.id === 'assistant_unattended');
  const rawA = row?.cells.class_a?.mode;
  const classA: AssistantClassAMode =
    rawA === 'plan' || rawA === 'auto_when_green' ? rawA : 'never';
  const ownMode = row?.cells.class_b_own?.mode;
  const otherMode = row?.cells.class_b_other?.mode;
  const classB: AssistantClassBMode =
    otherMode === 'plan' ? 'plan' : ownMode === 'plan' ? 'plan_own' : 'never';
  return { classA, classB };
}

/**
 * Merge-permissions matrix view (AX13 v1/v2, PRD hub-admin-assistant-kit 9.15).
 * Rendered strictly from `GET /api/hub/merge-permissions` (never hand-written): shows
 * enforcement vs guidance per cell, locked security-floor cells, provenance SHAs, stale
 * policy warnings, the full protected-set path list, and the v2 draft-PR policy selector.
 */
export function MergePermissionsView({
  result,
  reauth = false,
}: {
  result: HubResult<MergePermissionsMatrix>;
  reauth?: boolean;
}) {
  if (!result.ok) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900"
      >
        <p className="font-semibold">Unable to load merge permissions</p>
        <p className="mt-1">{result.notice}</p>
        {reauth ? (
          <p className="mt-2">
            <a
              href="/auth/signin?callbackUrl=%2Fadmin%2Fmerge-permissions"
              className="font-semibold underline"
            >
              Sign in again as a hub admin
            </a>
          </p>
        ) : null}
      </div>
    );
  }

  const m = result.data;
  const { classA, classB } = currentAssistantModes(m);
  return (
    <div className="space-y-6">
      {m.stale ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-400 bg-amber-50 p-4 text-sm text-amber-950"
        >
          <p className="font-semibold">Policy is stale</p>
          <p className="mt-1">
            The Control API could not refresh the latest fleet policy from GitHub. Privileged
            assistant grants stay fail-closed until policy resolution succeeds.
          </p>
        </div>
      ) : null}

      <section aria-label="Policy provenance" className="rounded-lg border border-slate-200 p-4">
        <dl className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <dt className="font-semibold text-slate-500">Resolved policy SHA</dt>
            <dd className="mt-0.5 break-all font-mono text-slate-900">
              {m.resolvedSha || 'unavailable'}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-slate-500">merge-classes.yaml commit</dt>
            <dd className="mt-0.5 break-all font-mono text-slate-900">
              {m.mergeClassesSha || 'unavailable'}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-slate-500">Kit version</dt>
            <dd className="mt-0.5 font-mono text-slate-900">{m.kitVersion || 'unknown'}</dd>
          </div>
          <div>
            <dt className="font-semibold text-slate-500">Security floor</dt>
            <dd className="mt-0.5 font-mono text-slate-900">{m.securityFloorVersion}</dd>
          </div>
          <div>
            <dt className="font-semibold text-slate-500">Read at</dt>
            <dd className="mt-0.5 font-mono text-slate-900">{m.readAt || 'unknown'}</dd>
          </div>
        </dl>
      </section>

      <section
        aria-label="Merge permission matrix"
        className="overflow-x-auto rounded-lg border border-slate-200"
      >
        <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
          <thead className="bg-slate-50">
            <tr>
              <th scope="col" className="px-4 py-3 font-semibold text-slate-700">
                Actor
              </th>
              {m.columns.map((col) => (
                <th key={col.id} scope="col" className="px-4 py-3 font-semibold text-slate-700">
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 bg-white">
            {m.rows.map((row) => (
              <tr key={row.id}>
                <th scope="row" className="px-4 py-3 align-top font-semibold text-slate-900">
                  {row.label}
                </th>
                {m.columns.map((col) => {
                  const cell = row.cells[col.id];
                  if (!cell) {
                    return (
                      <td key={col.id} className="px-4 py-3 align-top text-slate-400">
                        —
                      </td>
                    );
                  }
                  const isEnforced = cell.enforcement === 'enforced';
                  return (
                    <td key={col.id} className="px-4 py-3 align-top">
                      <div className="font-medium text-slate-900">{cell.label}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span
                          className={
                            isEnforced
                              ? 'inline-block rounded bg-emerald-100 px-1.5 py-0.5 font-semibold text-emerald-800'
                              : 'inline-block rounded bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-800'
                          }
                        >
                          {isEnforced ? 'Enforced' : 'Guidance'}
                        </span>
                        {cell.locked ? (
                          <span className="inline-block rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-700">
                            Floor locked
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-slate-500">
                        {cell.source.file}#{cell.source.symbol}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <MergePermissionsSelector initialClassA={classA} initialClassB={classB} stale={m.stale} />

      <section aria-label="Protected-set paths" className="rounded-lg border border-slate-200 p-4">
        <h2 className="text-sm font-semibold text-slate-900">
          Protected-set paths (security floor)
        </h2>
        <p className="mt-1 text-xs text-slate-600">
          Any pull request touching or renaming files in these paths is refused for non-human
          callers regardless of merge class.
        </p>
        <ul className="mt-3 grid grid-cols-1 gap-1.5 font-mono text-xs text-slate-800 sm:grid-cols-2">
          {m.protectedPaths.map((p) => (
            <li key={p} className="rounded bg-slate-50 px-2 py-1">
              {p}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
