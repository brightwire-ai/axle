# image-gen MCP

`image_generate` creates a unique still file in the calling persona's roster workspace
under `site/media/generated-<uuid>.png` (or `.jpeg`). It returns the relative path,
gateway workspace, byte size, dimensions, format and SHA-256. It never publishes,
overwrites an existing file, returns image bytes, follows image URLs, or logs prompts,
proxy responses or image data.

Inputs: `prompt` (required), `format` (`png` default or `jpeg`), `aspect` (`16:9`
default, `1:1`, `9:16`), `size` (`1536x864`, `1024x1024`, `864x1536`). Conflicting
size/aspect is refused. The output is decoded and normalized to the exact requested
dimensions/encoding with sharp, capped at 10 MiB. One generation per tenant at a time.

`IMAGE_GEN_MAX_PER_TENANT_PER_DAY` (default `50`; `0` refuses every generation) caps
successful plus in-flight generations per tenant per UTC day. The count lives in
memory and is best-effort per process: a restart or another replica starts a fresh
count. When the cap is reached the tool refuses before calling the proxy with
`daily image limit reached for this tenant`. Failed generations do not consume the
cap. Set the variable on the image-gen process (for example through
`mcp.servers.image-gen.env`).

The hub's `LLM_PROXY_URL` (default `http://llm-proxy.platform.svc.cluster.local:4000`)
and Secret-backed `LLM_PROXY_KEY` supply the OpenAI-compatible proxy mechanism. The
only model is **image**, with no fallback or direct provider credentials. Provision
a service virtual key restricted to that alias, stored as
`platform--image-gen--LLM_PROXY_KEY`, and mount through `platformSecrets`.
Tenant/persona are included in proxy user attribution.

`AXLE_TENANT_PUBLIC_KEY_FILE` (or `AXLE_TENANT_PUBLIC_KEY`) is mandatory. The governed
gateway signs tenant/persona/request identity. `IMAGE_GEN_HANDOFFS` is an operator JSON
map from tenant slug to its private `http://gateway.spoke-<slug>.svc.cluster.local:9090`.
No endpoint, tenant, persona or output path comes from tool arguments.

The spoke sidecar's opt-in `sidecar.imageGenPublicKey` must contain the same public
key. Its private `/image-artifact` endpoint independently verifies the gateway
signature and tenant before reading any payload, resolves the existing roster
workspace (including migrated `workspace/personas/<id>` layouts), confines the media
directory, and writes using exclusive/no-follow flags. NetworkPolicy admits only
the hub image-gen pod to this handoff (alongside the existing Control API ingress).
The service sends binary content only to that private file handoff, never through
MCP tool output. The sidecar remains disabled for this route without the public key.

Enable `mcp.servers.image-gen` using the regular build/release catalog digest, no
tenant credentials (`tenants: []`), `handoffTenants`, proxy key `platformSecrets`,
and endpoint env above. Add image-gen to the tenant governedGateway server list,
then grant persona MCP tools through the pack. Roll out sidecar and both charts
before enabling the service. No production site approval is part of this flow.

Development: `npm ci && npm run build && npm test`. Tests mock the proxy/handoff;
sidecar signature, workspace confinement and exclusive-write tests are in
`services/sidecar/test/image-artifact.test.js`.
