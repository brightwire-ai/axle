import { BudgetGuardrailsPanel } from '@/components/hub/budget-guardrails-panel';
import { HubHeader } from '@/components/hub/hub-ui';
import { ModelUsageTabs, WindowSelector } from '@/components/hub/model-usage-chrome';
import { SpendView } from '@/components/hub/spend-view';
import {
  BUDGET_TARGET_KINDS,
  type BudgetTargetKind,
  loadBudgetPlan,
} from '@/lib/hub/budgets-control';
import { SLUG_RE } from '@/lib/hub/control-api';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller, hubReadOptions } from '@/lib/hub/human-token';
import { HUB_ADMINS_ONLY, readTenantModelAuth } from '@/lib/hub/model-auth';
import { loadSpend, parseSpendWindow } from '@/lib/hub/spend';
import type { ModelAuthTenant } from '@/lib/model-auth';

/** Hub slug the chart renders as PULSE_TENANT_SLUG. Anything else stays "hub", the fleet default. */
function hubSlug(): string {
  const v = (process.env.PULSE_TENANT_SLUG || 'hub').trim();
  return /^[a-z][a-z0-9-]{0,40}$/.test(v) ? v : 'hub';
}

function firstParam(raw: string | string[] | undefined): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

async function tenantModelAuths(
  tenants: { slug: string }[],
  humanToken: string | null,
): Promise<{ modelAuth: Record<string, ModelAuthTenant>; notice: string | null }> {
  if (!humanToken)
    return {
      modelAuth: {},
      notice: `${HUB_ADMINS_ONLY} The dollar charts and the chat-chain notes are still complete.`,
    };
  const slugs = [...new Set(tenants.map((t) => t.slug))].filter((s) => SLUG_RE.test(s));
  if (slugs.length === 0) return { modelAuth: {}, notice: null };
  const reads = await Promise.all(
    slugs.map(
      async (slug) =>
        [slug, await readTenantModelAuth(slug, { humanToken, includeEmail: true })] as const,
    ),
  );
  const modelAuth: Record<string, ModelAuthTenant> = {};
  const failed: string[] = [];
  for (const [slug, r] of reads) {
    if (r.ok) modelAuth[slug] = r.data;
    else if (r.status !== 404) failed.push(slug);
  }
  return {
    modelAuth,
    notice:
      failed.length > 0
        ? `Model sign-ins for ${failed.join(', ')} were not available right now.`
        : null,
  };
}

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Model usage · Budgets & Guardrails · Pulse' };

/** Fleet LLM budgets, fine-grained guardrails, hybrid enforcement, and breakdown. Hub only. */
export default async function ModelUsageBudgetsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hubViewer('/model-usage/budgets'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const params = await searchParams;
  const window = parseSpendWindow(params.window);
  const caller = await hubCaller();
  const readOpts = await hubReadOptions();

  const [model, planRes] = await Promise.all([
    loadSpend(window, readOpts, { series: true }),
    caller.admin && caller.humanToken
      ? loadBudgetPlan({ humanToken: caller.humanToken })
      : Promise.resolve(null),
  ]);

  const auth = await tenantModelAuths(
    model.spend.ok ? model.spend.data.tenants : [],
    caller.humanToken,
  );

  const rawKind = firstParam(params.kind);
  const initialKind = BUDGET_TARGET_KINDS.find((k) => k === rawKind) as
    | BudgetTargetKind
    | undefined;
  const slug = hubSlug();

  return (
    <div className="space-y-8 py-6">
      <HubHeader
        title="Model usage"
        subtitle="Fine-grained AI spend caps, soft alerts, and exhaustion guardrails across spokes, the hub, agents, scheduled jobs, and human end-users."
      >
        <WindowSelector basePath="/model-usage/budgets" current={window} />
      </HubHeader>
      <ModelUsageTabs current="budgets" window={window} />
      <BudgetGuardrailsPanel
        spend={model.spend.ok ? model.spend.data : null}
        hubSlug={slug}
        isAdmin={caller.admin}
        budgetPlan={planRes?.ok ? planRes.data : null}
        planNotice={planRes && !planRes.ok ? planRes.notice : null}
        initialTarget={firstParam(params.target)}
        initialKind={initialKind ?? null}
        initialPrincipal={firstParam(params.principal)}
      />
      <hr className="border-brand-border" />
      <SpendView
        model={model}
        hubSlug={slug}
        modelAuth={auth.modelAuth}
        authNotice={auth.notice}
        basePath="/model-usage/budgets"
      />
    </div>
  );
}
