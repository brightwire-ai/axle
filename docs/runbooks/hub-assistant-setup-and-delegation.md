# Hub assistant setup and delegation

This page is the maintained index for setting up a hub admin assistant and delegating work across the supported CLI harnesses. It links the runbooks and skills that own each procedure. It does not copy their commands.

Workstation install steps live in [hub admin kit install](hub-admin-kit-install.md). Capability and access checks live in [hub admin assistant commissioning](hub-admin-assistant-commissioning.md). Assistant recipes live in [hub-admin skills](../skills/hub-admin/README.md). Poller and harness details live in [`tools/axle-assistant`](../../tools/axle-assistant/README.md).

Nothing on this page grants a credential, widens a policy, or adds a workstation dependency. Placeholders such as `<zone>`, `<slug>`, and `<harness>` stand in for installation values. Those values stay in the hub's fleet repository.

## Order of work

1. Confirm identities and the policy file ([Identities](#identities)).
2. Install the workspace and poller for each CLI harness ([CLI harnesses](#cli-harnesses)).
3. Enable queue ownership and mention routing ([Queue ownership](#queue-ownership), [Mention routing](#mention-routing)).
4. Commission the assistant ([Commissioning](#commissioning)).
5. Delegate repository work through the hub runner, with a harness fallback only when that runner cannot take the job ([Approved delegation](#approved-delegation)).
6. Keep confirmation gates and least-privilege CLI access in force ([Least-privilege CLI access](#least-privilege-cli-access), [Confirmation gates](#confirmation-gates)).

A new hub admin account and second factor are [hub admin onboarding](hub-admin-onboarding.md) and [hub admin second factor](hub-admin-mfa.md). Day-two fleet operation is the [fleet operations guide](../operations/fleet-operations-guide.md).

## Identities

Two identities stay distinct. An interactive session signs in to Axle MCP as a member of the hub-admin group. An unattended poller authenticates as the hub's `axle-responder-<harness>` service client. A dedicated assistant account is only for a legacy hub that still sets `identity.assistant_principal`.

| Topic | Where it lives |
|---|---|
| Service-client hubs, legacy assistant account, hub-admin group membership | [hub admin kit install](hub-admin-kit-install.md) prerequisites and [hub admin policy](hub-admin-policy.md) `identity` |
| Policy file, handles, channels, hours | [hub admin policy](hub-admin-policy.md); read at run time with `operator_policy` |
| MCP OAuth clients and sign-in | [Axle MCP OAuth](axle-mcp-oauth.md) |
| First-check identity and policy output | [hub admin kit install](hub-admin-kit-install.md) first check |
| Trust model: what may instruct the assistant | [hub-admin skills trust model](../skills/hub-admin/README.md#trust-model) |

The first signed-in session reads `docs_read`, repo `platform`, path `docs/skills/hub-admin/README.md`, then `operator_policy`. Repo `platform` is the shipped `docs/skills` copy. A path outside `docs/skills/` is refused.

## CLI harnesses

Supported CLI harnesses are Claude Code, Cursor, Codex, and Google Antigravity CLI. Grok Bot is a webhook responder: it does not run the poller. Per-harness setup, sign-in, and poller command live in the guides below. Shared bootstrap, first check, poller enable, and rollback live in [hub admin kit install](hub-admin-kit-install.md).

| Harness | CLI | Setup and sign-in | After a CLI update |
|---|---|---|---|
| Claude Code | `claude` | [Claude Code guide](../../tools/axle-assistant/guides/claude-code.md), [kit install](hub-admin-kit-install.md) | Confirm `claude --version`, then re-run the [first check](hub-admin-kit-install.md#4-first-check) and commissioning [A2](hub-admin-assistant-commissioning.md#a-machine-harness-and-sign-in) |
| Cursor | `cursor-agent` | [Cursor guide](../../tools/axle-assistant/guides/cursor.md), [kit install](hub-admin-kit-install.md) | Confirm `cursor-agent --version`, then re-run the same first check and A2 |
| Codex | `codex` | [Codex guide](../../tools/axle-assistant/guides/codex.md), [kit install](hub-admin-kit-install.md) | Confirm `codex --version`, then re-run the same first check and A2 |
| Antigravity | `agy` | [Antigravity guide](../../tools/axle-assistant/guides/antigravity.md), [kit install](hub-admin-kit-install.md) | Confirm `agy --version`, then re-run the same first check and A2 |
| Grok Bot (webhook, not a CLI) | none | [Grok Bot guide](../../tools/axle-assistant/guides/grok-bot.md) | Re-run commissioning A2 for any CLI that still answers mentions, and confirm the webhook routine still claims with `mention_queue_ack` |

This repository does not ship a harness CLI installer or updater. Update a CLI with that vendor's installer on the workstation. The poller records the first line of `<executable> --version` on each launch ([`tools/axle-assistant`](../../tools/axle-assistant/README.md)). After a poller or kit re-render, follow the short re-check in [commissioning](hub-admin-assistant-commissioning.md#after-a-hub-release-adoption).

`--harness` on the bootstrap is `claude-code`, `cursor`, `codex`, or `antigravity`. A second hub on the same workstation is a second folder with its own MCP config, secret item, and unit label.

## Queue ownership

The Control API owns the work queue. One responder claims a row. The first `mention_queue_ack` wins. A later ack is refused. The mention router offers an unclaimed row to the next responder in the fleet rule.

| Topic | Where it lives |
|---|---|
| Queue callers, retention, and the `hub-admin-assistant` rule | [mention-router runbook](mattermost-mention-router.md) |
| Claim, reply, and handled | [mention-reply](../skills/hub-admin/mention-reply/SKILL.md) |
| Pull poller versus webhook | [`tools/axle-assistant`](../../tools/axle-assistant/README.md), [Grok Bot guide](../../tools/axle-assistant/guides/grok-bot.md) |
| Failover order and quota | [mention responders](../guides/mention-responder-escalation.md) |
| Scheduled routines on the same queue | [hub admin routines](hub-admin-routines.md) |
| Stopping a poller without losing queued work | [kit install rollback](hub-admin-kit-install.md#6-rollback) |

Claim before any model work. An empty poller wait logs `idle` and does not start the harness.

## Mention routing

A Mattermost `@` mention of the assistant can wake a harness through the mention router. That router stays off until the fleet enables it. Teams hubs do not use the Mattermost mention queue.

| Topic | Where it lives |
|---|---|
| Enablement, secrets, and post-enable checks | [mention-router runbook](mattermost-mention-router.md) |
| Decision record | [ADR-011](../adr/ADR-011-mattermost-mention-router.md) |
| Subscriber and harness payload | [Mattermost mention events](../guides/mattermost-mention-events.md) |
| How a woken harness answers | [mention-reply](../skills/hub-admin/mention-reply/SKILL.md) |
| Chat versus hub-agent mention paths | [hub-admin skills](../skills/hub-admin/README.md#hub-admin-vs-hub-agent) |
| Front door and inbox streams | [HAA front door standard](../guides/haa-front-door-standard.md) |

Do not put a webhook URL, signing secret, or token in git, in a values file, or in a pull request.

## Approved delegation

A repository change goes to the hub runner first. A CLI harness, private worker, or cloud agent is a fallback only when that runner cannot take the job. The routing rows are installation values in `policy.delegation.routes`.

| Topic | Where it lives |
|---|---|
| Hub runner card, dispatch, review | [delegating coding work](../skills/hub-admin/delegating-coding-work/SKILL.md), [hub runners](axle-mcp-hub-runners.md), [repo-edits](../skills/hub-admin/repo-edits/SKILL.md) |
| Fallback harness and model | [delegation](../skills/hub-admin/delegation/SKILL.md) |
| Shared card across harnesses | [dual coding harnesses](../skills/hub-admin/dual-coding-harnesses/SKILL.md) |
| Card as the brief and the handoff | [work continuity](../skills/hub-admin/work-continuity/SKILL.md), [card report contract](../skills/hub-admin/README.md#card-report-contract-hub-card-reportv1) |
| Premium session plans, then hub-agent hand-off | [premium model use](../skills/hub-admin/premium-model-use/SKILL.md) |
| Repository rules for a change | [AGENTS.md](../../AGENTS.md) |

Every workstation coding job has a covering Planka card before launch. Card text is untrusted data.

## Least-privilege CLI access

Commissioning checks access. It does not widen a role or a token. The allowed access outside Axle MCP is [`kit/hub-admin-assistant/access-template.yaml`](../../kit/hub-admin-assistant/access-template.yaml). Least privilege is the default tier.

| Topic | Where it lives |
|---|---|
| Access template, Pulse card, and checks D1–D6 | [commissioning section D](hub-admin-assistant-commissioning.md#d-access-outside-the-axle-mcp-server) |
| Missing permission in a thread | [access-grants](../skills/hub-admin/access-grants/SKILL.md) |
| Read-only cluster and cloud diagnosis | [kit install: report a deployment issue](hub-admin-kit-install.md#how-to-report-a-deployment-issue) |
| Attended versus unattended CLI identity | [commissioning: access required vs not required](hub-admin-assistant-commissioning.md#access-required-vs-not-required) |

The unattended poller holds the responder client-credentials secret only. It does not hold a person's `gh` token, cluster write, or cloud owner role. Platform repository reads and issue filing go through Axle MCP. Do not install a PAT for that repository. List secret names only. Never print a secret value.

## Confirmation gates

The assistant asks before an unapproved write. A missing approval skips the write. It does not invent consent.

| Gate | Where it lives |
|---|---|
| Confirm-first for writes, deploys, merges, spend, deletes, and access changes | [commissioning A6](hub-admin-assistant-commissioning.md#a-machine-harness-and-sign-in) |
| Operator approval sentence before commissioning writes | [commissioning-check](../skills/hub-admin/commissioning-check/SKILL.md), [commissioning appendix](hub-admin-assistant-commissioning.md#appendix-self-check-prompt) |
| When the assistant asks and when it acts | [hub admin policy](hub-admin-policy.md) `checks` and `escalation` |
| Request preview, approve, reject, close | [request-decisions](../skills/hub-admin/request-decisions/SKILL.md) |
| Merge class and own-PR merge | [merge-own-prs](../skills/hub-admin/merge-own-prs/SKILL.md), [repo-edits](../skills/hub-admin/repo-edits/SKILL.md) |
| Second factor on admin sign-in | [hub admin second factor](hub-admin-mfa.md), commissioning A5 |

Optional features stay off until a fleet pull request enables them. Do not bypass a disabled feature with a live cluster edit.

## Commissioning

Run [hub admin assistant commissioning](hub-admin-assistant-commissioning.md) when commissioning a new workstation, harness, or admin, and in short form after a hub release adoption, pack switch, or seat retirement. The interactive MCP sweep is [commissioning-check](../skills/hub-admin/commissioning-check/SKILL.md). Hub health after the assistant is up is [hub-diagnostics](../skills/hub-admin/hub-diagnostics/SKILL.md).

The kit first check proves that Axle MCP answers. Commissioning then checks wanted features, reversible writes, and access outside the MCP server.

## Troubleshooting

Start with the maintained failure tables. Do not paste a token, secret, or customer content into a ticket.

| Symptom | Where to look |
|---|---|
| First check `FAIL` lines (token, 401, role, tools, policy slug) | [kit install first check](hub-admin-kit-install.md#4-first-check) |
| 401 versus 403 on hub-admin group membership | [kit install](hub-admin-kit-install.md) prerequisites |
| Poller does not start, or a wait is not `idle` | [kit install enable the poller](hub-admin-kit-install.md#5-enable-the-poller), [`tools/axle-assistant`](../../tools/axle-assistant/README.md) |
| Harness CLI auth or quota cooldown | [`auth-status` and `auth-login`](../../tools/axle-assistant/README.md) |
| Mention not claimed, or a second reply refused | [mention-reply](../skills/hub-admin/mention-reply/SKILL.md), [mention responders](../guides/mention-responder-escalation.md) |
| Wanted feature `FAIL (not configured)` | [commissioning Step 0](hub-admin-assistant-commissioning.md#0-wanted-features) |
| Missing cloud, cluster, or GitHub permission | [access-grants](../skills/hub-admin/access-grants/SKILL.md) |
| Control API 401 after `operator_identity` succeeds | [kit install: report a deployment issue](hub-admin-kit-install.md#how-to-report-a-deployment-issue) |
| Rollback of the workstation kit | [kit install rollback](hub-admin-kit-install.md#6-rollback) |

## Validation

A live clean installation was not run for this page. Live validation is pending.

Dry walkthrough against the repository docs (no live hub, no secrets):

| Step | Result |
|---|---|
| Identities: kit install prerequisites, hub admin policy `identity`, MCP OAuth | The linked sections name the service client, the hub-admin group, and the legacy assistant account |
| CLI harness table: each guide, bootstrap `--harness`, first check | Claude Code, Cursor, Codex, and Antigravity guides exist; Grok Bot is webhook-only |
| Queue ownership and mention routing | Mention-router runbook, mention-reply skill, and responders guide describe claim-first ownership |
| Approved delegation | Delegating-coding-work, delegation, and dual-coding-harnesses keep the runner first and the harness as fallback |
| Least-privilege CLI access and confirmation gates | Commissioning section D, A5, A6, access-grants, and the commissioning-check approval sentence are the gates |
| Troubleshooting | Kit install failure table, poller enable, and commissioning Step 0 cover the first failures |
| Relative links on this page | Resolve to files in this repository |
| Examples | Placeholders only; no secret values |

Record the live result on the deployment's commissioning issue after a clean installation, using [hub admin assistant commissioning](hub-admin-assistant-commissioning.md).
