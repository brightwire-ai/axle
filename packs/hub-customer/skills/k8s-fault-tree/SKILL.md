---
name: k8s-fault-tree
description: >-
  Diagnostic decision trees for a spoke pod that is not Ready, crash-looping, pending, or
  unreachable, walked through the Control API's read-only pod, event and log diagnostics and the
  sidecar telemetry; each leaf names the owner and the fix path (directive, fleet PR, human).
  Use when a spoke or platform workload is unhealthy. Do NOT use to apply changes; every fix
  here is a directive or a PR.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/k8s-fault-tree.eval.yaml
  origin: "seed hub tier; triage REWRITE (cluster CLI command lines replaced by read-only k8s tool calls); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Kubernetes fault trees (read-only)

Use `control_api_request` for `GET /api/tenants/{slug}/pods` and `.../events` (or
`GET /api/diagnostics/namespaces/{ns}/pods` and `.../events` for allowed platform namespaces).
Read a named container through `GET /api/diagnostics/namespaces/{ns}/pods/{pod}/logs?container=&tailLines=50&previous=true`.
The pod summary carries readiness, restarts and last-state reasons; the log response is capped,
redacted and audited. Never use a cluster shell, exec or secrets. Every tree ends in one of:
**directive**, **fleet PR**, **human**.

## Tree A: gateway pod not Ready

1. Read the pod summary and events -> which container is failing?
   - **Init `unpack-pack`**: image pull error -> the pack digest in the fleet values is wrong or
     not pushed -> **fleet PR** (Deployment). Logs show `pack.yaml missing` -> pack image built
     from the wrong context -> packs-repository fix, **PR**.
   - **Init `verify-pack`**: `pack verification failed` -> hash mismatch or bad signature. This
     is a **security stop**: escalate to `main` and the `reviewer` seat; do not retry with signature
     verification off.
   - **Init `compose-config`**: `base config does not $include overlay files` -> chart/base
     mismatch -> **fleet PR** (chart version). Permission errors -> PVC ownership; **human**.
   - **`gateway`** container: go to Tree B.
   - **`sidecar`** container: token or Workload Identity error -> **human** (IAM/Terraform);
     config error -> **fleet PR**.
2. Events show `FailedScheduling` -> Tree D.

## Tree B: gateway crash loop

1. Read the previous `gateway` container log through the diagnostics route above.
   - Config validation error (unknown key, ownership) -> base config or overlay; overlay
     problems come from a request the sidecar applied: roll back by `apply-overlay-patch`
     directive from the request record, then fix the request path by PR.
   - Plugin load error -> pack plugin or image mismatch -> **PR** (packs or gateway image).
   - Port in use / probe failures -> profile resources too small -> **fleet PR**.
2. OOMKilled in the pod's `lastState` -> profile memory -> **fleet PR**; meanwhile note the tenant's load.

## Tree C: pod Ready, agent unreachable

1. Telemetry heartbeat fresh? No -> sidecar; `diagnostic` **directive**.
2. HTTPRoute and Gateway status (read-only) -> edge/certificate -> **human** (Terraform) or
   platform PR.
3. Channel not connected in gateway logs -> tenant account or token -> tenant `channel`
   request, or **human** (integration credential).
4. Sessions wedged -> idle-gated `restart` **directive**.

## Tree D: Pending / unschedulable

1. Events: insufficient resources -> Autopilot scaling; wait one interval, then **human** if it
   persists (quota).
2. Node selector or toleration mismatch (regulated pool) -> profile values -> **fleet PR**.
3. PVC pending -> storage class or zone -> **human**.

## Tree E: module workload unhealthy

1. Which module (`app.kubernetes.io/name`)? Read its PostSync verify Job log.
2. Migration or backup Job failed -> module lifecycle doc; **PR** to the module chart, or
   rollback per the module's data contract (Deployment persona).
3. SSO redirect errors -> Keycloak client in `hub/values.yaml tenantRealms` -> Human Review card
   quoting the human directive, then a **fleet PR** whose brief carries `human_review_card`.

## Recording

Every walk records: tree, leaf, evidence (event or log excerpt without tenant content),
and the directive id or PR link.
