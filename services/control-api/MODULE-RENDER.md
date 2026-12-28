Module HTML rendering (P4-2)
==========================

A hub token provisions a credential with POST
`/api/tenants/<slug>/module-render-tokens`, body `{ "label": "akaunting-render" }`.
The route checks the registered tenant, stores only a SHA-256 digest in the token
registry and delivers the opaque credential to GSM
`tenant--<slug>--RENDER_MODULE_TOKEN`. It never returns the credential. GSM delivery
failure revokes the registry row. Do not copy the hub signing key into a spoke.

Sync the GSM version through the spoke SecretStore and inject it into the module
using an ExternalSecret. The module POSTs JSON `{ "html": "..." }` to the in-cluster
Control API `/api/tenants/<slug>/render/html` with the opaque Bearer credential.
Only this method, path, tenant and `renders:module` scope are admitted. No diagram,
other tenant, generic tenant API, token issuance or operator action is admitted.
The Control API obtains Cloud Run identity and mints a fresh render JWT with
`caller: module` (at most five minutes), then proxies to fleet-render. No spoke
Cloud Run invoker grant is needed. Audit includes caller, actor, sizes and hashes,
never HTML, PDF content or credentials. Existing tenant tokens remain diagram-only.

Rotation owner: hub operator. Mint another credential, wait for ExternalSecret
refresh and module rollout, verify one invoice, then revoke the old id with
`DELETE /api/tenants/<slug>/tokens/<id>`. The same hub-only GET tokens route lists
metadata and ids. Revocation is checked against the registry on every request;
no credential cache delays revocation. Emergency revocation uses that DELETE
immediately. The module must retain DomPDF fallback if rendering is unavailable.
