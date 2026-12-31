import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { CodingRouteNote, ModelAuthView, SeatPolicyNote } from '@/components/hub/model-auth-view';
import { RoleModelChoices } from '@/components/hub/role-model-choices';
import { resolveHubSlug } from '@/lib/hub/assistant';
import { hubViewer, redirectExpiredHubSession, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadUnifiedModels } from '@/lib/hub/model-auth';
import { modelAuthGate } from '@/lib/hub/model-auth-gate';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Models & Subscriptions · Pulse' };

/**
 * Unified Models & Subscriptions (`/models`, hub mode, viewer role): manages AI model subscriptions across
 * Hub Admin Assistant (`#hub-assistant`), Hub Agents (`#hub`), and Spokes (`#spokes`) using the shared
 * `<ModelAuthView />` component. Hub admins can connect a subscription nobody has signed in to yet, sign in/out,
 * refresh, clear cooldowns, pick default models, and persist failover priority order. Viewers get the same tables
 * read-only from the redacted overview: states only, zero emails and zero actions.
 */
export default async function ModelsPage() {
  if (!(await hubViewer('/models'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/models');
  }
  const gate = modelAuthGate(caller, '/models');
  const hubSlug = resolveHubSlug();
  const data = await loadUnifiedModels({
    ...(caller.humanToken ? { humanToken: caller.humanToken } : {}),
    includeEmail: caller.admin,
    hubSlug,
  });
  const showEmail = caller.admin && !data.readOnly;

  const banner =
    gate.actions === 'disabled' && gate.reason ? (
      <HubNotice>
        {gate.reason}
        {gate.signIn ? (
          <>
            {' '}
            <a href={gate.signIn} className="font-semibold text-brand-purple underline">
              Sign in again
            </a>
          </>
        ) : null}
      </HubNotice>
    ) : null;

  if (data.error) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader
          title="Models & Subscriptions"
          subtitle="Unified AI model subscription sign-ins, default models, and failover across Hub Admin Assistant, Hub Agents, and Spokes. Tokens stay on the runtime."
        />
        {banner}
        <ModelAuthView rows={data.error} gate={gate} showTenant showEmail={false} />
      </div>
    );
  }

  return (
    <div className="space-y-8 py-6">
      <HubHeader
        title="Models & Subscriptions"
        subtitle="Unified AI model subscription sign-ins, default models, and failover across Hub Admin Assistant, Hub Agents, and Spokes. Tokens stay on the runtime."
      />

      {banner}

      <nav aria-label="Subscription targets" className="flex flex-wrap gap-3 text-sm">
        <a
          href="#hub-assistant"
          className="rounded-full border border-brand-border bg-brand-surface-low px-3 py-1 font-medium text-brand-purple hover:underline"
        >
          Hub Admin Assistant
        </a>
        <a
          href="#hub"
          className="rounded-full border border-brand-border bg-brand-surface-low px-3 py-1 font-medium text-brand-purple hover:underline"
        >
          Hub Agents
        </a>
        <a
          href="#spokes"
          className="rounded-full border border-brand-border bg-brand-surface-low px-3 py-1 font-medium text-brand-purple hover:underline"
        >
          Spokes
        </a>
      </nav>

      {data.readOnly ? (
        <HubNotice>
          Read-only view: connection state and default models only. Hub admins connect subscriptions
          and change default models here.
        </HubNotice>
      ) : null}

      <section id="hub-assistant" aria-label="Hub Admin Assistant" className="space-y-3">
        <div>
          <h2 className="text-xl font-semibold text-brand-purple">Hub Admin Assistant</h2>
          <p className="text-sm text-brand-ink-soft">
            Subscriptions used by the isolated Hub Admin VM (Cursor Agent, Claude Code, OpenAI
            Codex, Google Antigravity). Sign in, select default models, and configure automatic
            failover order. Tokens stay on the Hub Admin VM.
          </p>
        </div>
        <ModelAuthView
          rows={{ ok: true, data: data.assistantRows }}
          gate={gate}
          showTenant={false}
          showEmail={showEmail}
          failover={{ order: data.assistantFailoverOrder }}
          caption="Hub Admin Assistant subscriptions"
          empty="No Hub Admin Assistant subscription status reported yet."
        />
      </section>

      <section id="hub" aria-label="Hub Agents" className="space-y-3">
        <div>
          <h2 className="text-xl font-semibold text-brand-purple">Hub Agents</h2>
          <p className="text-sm text-brand-ink-soft">
            Subscription sign-ins on the in-cluster hub gateway (<code>{data.hubSlug}</code>).
            Tokens stay on the gateway; hub credentials are never copied to a spoke.
          </p>
        </div>
        <ModelAuthView
          rows={{ ok: true, data: data.hubRows }}
          gate={gate}
          showTenant={false}
          showEmail={showEmail}
          gatewayScope="hub"
          failover={{
            kind: 'gateway',
            order: data.hubFailoverOrder ?? ['xai', 'openai'],
            saveUrl: `/api/hub/model-auth/${data.hubSlug}/failover`,
            effectiveChain: data.hubChain,
          }}
          caption="Hub Agents subscription sign-ins"
          empty="No hub agent subscription sign-in has been reported yet."
        />
        <SeatPolicyNote seats={data.hubSeats} target={data.hubSlug} />
        <CodingRouteNote route={data.hubCodingRoute ?? null} target={data.hubSlug} />
        <RoleModelChoices
          key={data.hubSlug}
          slug={data.hubSlug}
          canSave={gate.actions === 'enabled'}
          roleModels={data.hubRoleModels ?? {}}
          unavailableRoleModels={data.hubUnavailableRoleModels ?? []}
        />
      </section>

      <section id="spokes" aria-label="Spokes" className="space-y-3">
        <div>
          <h2 className="text-xl font-semibold text-brand-purple">Spokes</h2>
          <p className="text-sm text-brand-ink-soft">
            Subscription sign-ins across tenant spoke gateways. Every spoke lists all four model
            providers with explicit status and fix actions; tokens stay on each spoke gateway and
            hub credentials are never copied.
          </p>
        </div>
        {data.spokeGroups && data.spokeGroups.length > 0 ? (
          <div className="space-y-6">
            {data.spokeGroups.map((spoke) => (
              <div key={spoke.slug} data-spoke-gateway={spoke.slug} className="space-y-2">
                <h3 className="text-base font-semibold text-brand-purple">
                  <a className="underline" href={`/fleet/${spoke.slug}`}>
                    {spoke.slug}
                  </a>
                </h3>
                <ModelAuthView
                  rows={{ ok: true, data: spoke.rows }}
                  gate={gate}
                  showTenant={false}
                  showEmail={showEmail}
                  gatewayScope="spoke"
                  failover={{
                    kind: 'gateway',
                    order: spoke.failoverOrder,
                    saveUrl: `/api/hub/model-auth/${spoke.slug}/failover`,
                    effectiveChain: spoke.chain,
                  }}
                  caption={`Subscription sign-ins for ${spoke.slug}`}
                  empty="No subscription model sign-in reported for this spoke."
                />
                <SeatPolicyNote seats={spoke.seats} target={spoke.slug} />
                <CodingRouteNote route={spoke.codingRoute ?? null} target={spoke.slug} />
                <RoleModelChoices
                  key={spoke.slug}
                  slug={spoke.slug}
                  canSave={gate.actions === 'enabled'}
                  roleModels={spoke.roleModels ?? {}}
                  unavailableRoleModels={spoke.unavailableRoleModels ?? []}
                />
              </div>
            ))}
          </div>
        ) : (
          <ModelAuthView
            rows={{ ok: true, data: data.spokeRows }}
            gate={gate}
            showTenant
            showEmail={showEmail}
            gatewayScope="spoke"
            caption="Spoke subscription sign-ins per tenant and provider"
            empty="No spoke has reported a subscription model sign-in."
          />
        )}
      </section>
    </div>
  );
}
