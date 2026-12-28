# cloudrun-render

Fleet render service on Cloud Run, scale to zero. One service, two containers (render-api and
Gotenberg on loopback), internal ingress, and `roles/run.invoker` for a single service account.

The env root calls this module only when `render_service_enabled` is true, so a plan with the
default does not create it. Rollout steps are `docs/runbooks/hub-render-service.md`.

VPC flow logs on the render subnet sample at `flow_log_sampling` (default 0.1, the same rate as
the GKE subnet).

No secret values live here. The public JWT key is the existing Secret Manager id
`platform--control-api--TENANT_JWT_PUBLIC_KEY` (override with `jwt_public_key_secret`).
