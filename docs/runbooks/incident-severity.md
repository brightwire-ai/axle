# Incident severity

How bad an incident is, how fast a person responds, and when a review is required. Routing stays [Fleet Operations Guide section 12](../operations/fleet-operations-guide.md): a `support` request on tenant `hub`, plus one line in hub chat to a human when it is urgent. This page does not add a channel.

The targets below are the response targets for the person who owns the incident. They are not a second SLO. Detection signals that already exist (telemetry, gateway restart alerts, the agent heartbeat) feed the same scale.

## Severity

| Level | Definition | Axle example | Acknowledge | Update while it is open | Review |
|---|---|---|---|---|---|
| SEV-1 | The hub is down, or every spoke is unable to serve | Control API 5xx and no telemetry from any spoke. The hub gateway is unable to serve turns | 15 minutes | Every 30 minutes until the hub serves again | Required |
| SEV-2 | One spoke is down, or one critical path is down for a single tenant | That spoke's gateway is not Ready, or sign-in fails for that realm while other spokes serve | 30 minutes | Every 60 minutes until that spoke serves again | Required |
| SEV-3 | A non-critical function is degraded and a workaround exists | One module Application is `Failed` or `Degraded` while the gateway still answers. Sidecar backup freshness is stale | 4 business hours | Once each business day, on the request | When the human hub admin asks for one |
| SEV-4 | Cosmetic. No loss of service | A label, a doc mismatch, a single skipped check that is not a gate | Next business day | When the request changes state | When the human hub admin asks for one |

A security finding follows section 12 whatever the level: freeze, record, escalate. Pick the level from the impact (a hub-wide authentication bypass is SEV-1; a single spoke's sign-in failure is SEV-2). The person does not ask an agent to patch the cluster.

## Communication and escalation

Every level opens a `support` request on tenant `hub`:

`POST /api/tenants/hub/requests` with `kind: support`, a summary, and `payload` holding the evidence and the recommended next step.

That request is the record. SEV-1 and SEV-2 also send one line in hub chat to a human, the same urgent line section 12 describes. The line names the level, `hub` or the spoke slug, and the request id. It carries no customer content and no secret.

Who is told:

| Situation | Who | Through |
|---|---|---|
| SEV-1, SEV-2, or anything section 12 marks always-human (IAM, secrets, cutover, DNS, deleting data, a security finding) | The human hub admin | The support request, plus the hub-chat line now |
| A chart, image, or runbook that is wrong about the platform | The operator seat, via the same request | Section 12 names that seat for those items |
| SEV-3 | The support request. The reliability seat reads telemetry and may propose | Hub chat only when the incident is about to become SEV-2 |
| SEV-4 | The support request | No urgent chat line |

Break-glass is requested by a human on their own identity ([ADR-006](../adr/ADR-006-operating-model.md) (5)). An agent does not request break-glass for itself.

Before the request, collect the Application, pod, event, and redacted log summaries through `GET /api/diagnostics/*`, as section 12 already requires. Escalate the action that still needs a human, with the Control API record id and the proposed fix.

## What an agent may do during the incident

Agents observe, diagnose, and propose. They hold no Kubernetes write ([ADR-001](../adr/ADR-001-planes-and-identities.md), [ADR-002](../adr/ADR-002-spoke-permission-model.md)).

Mitigation goes through the three channels in [ADR-003](../adr/ADR-003-hub-spoke-contract.md): a directive to the spoke sidecar (restart only under [restart authority](gateway-restart-authority.md)), a pull request, and Argo. A `restart` directive is idle-gated. A security stop freezes. It does not heal in place.

Point runbooks stay the procedure for one signal: [gateway OOM](hub/gateway-oom.md), [agent heartbeat](hub/agent-heartbeat.md), [guide section 11](../operations/fleet-operations-guide.md). This page is the severity and the clock.

## Post-incident review

SEV-1 and SEV-2 stay open until a blameless review is on the same support request, or linked from it. The human hub admin writes it. The reliability seat supplies the evidence it already recorded.

The review describes systems and decisions. It does not name a person as the cause. It contains no customer content and no secret values.

```
## Post-incident review — SEV-<n> — <hub or slug> — <date>
Request: <id>

### Timeline
- <UTC time> — <what was observed, and where>

### Root cause
<what failed, in the system>

### Detection
<which signal fired, and how long until a person knew>

### Response
<what was done, through which directive, pull request, or break-glass record>

### Action items
- <owner role> — <change> — <link>

### Monitoring gaps
<what would have shown this sooner, or "none">
```
