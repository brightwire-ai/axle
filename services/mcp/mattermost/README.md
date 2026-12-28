# Governed Mattermost public-channel reader

Version 0.1.0 provides `mattermost_status`, `mattermost_list_threads` and
`mattermost_get_thread`, all read-tier tools. It requires the governed gateway's
signed tenant header and signing public key. There is no unsigned deployment mode,
write tool, private-channel source, group-message source or DM API.

Credentials remain in this MCP server. Mounted files follow
`<slug>__BOT_TOKEN`, `<slug>__CHANNEL_ALLOWLIST`, `<slug>__PUBLIC_URL` from Secret
Manager `int--mattermost--<slug>--<KEY>`. The allowlist is a nonempty comma-separated
list of exact public channel ids, approved for the tenant's complete RAG audience.
`PUBLIC_URL` is the module's canonical HTTPS origin. The backend destination is
always `http://mattermost.spoke-<signed-slug>.svc:8065`; callers supply no URL.
Local tests can use the matching `MATTERMOST__<SLUG>__<KEY>` environment keys.

The server verifies channel type `O` and its current allowlist before every read.
Listing returns only actual roots from that channel plus short-lived, tenant/channel
bound thread tickets. An arbitrary post id cannot be probed through the tool.
Thread reads validate the current root and every returned post's channel/root before
exposing content. Revoking the allowlist or rotating the bot token invalidates access;
tickets expire after two hours and are never persisted by the indexer. Provider
redirects are refused. Responses are capped at 4 MiB, threads at 2001 posts, and
requests at 30 seconds. Oversized or incomplete reads fail instead of returning partial
threads. Returned content is untrusted data.

Provider contracts: [channel posts](https://docs.mattermost.com/api/reference/get-posts-for-channel)
and [complete thread reads](https://docs.mattermost.com/api/reference/get-post-thread).
Channel pages use explicit `page`/`per_page`, not the lossy bounded `since` mode.
Thread reads use the provider's `perPage=0` complete mode; continuation indicators
are refused. No attachments are downloaded and no user-profile endpoint is called.

## Enrollment (not enabled by this package)

Use the normal signed image release and reviewed fleet PR. Register `mattermost` in
the hub's `mcp.servers` and tenant server lists, configure the three server-side keys,
and verify the gateway's signing public key is mounted. Grant only the reader pod
(`axle.dev/mcp-server: mattermost`) platform egress to tenant namespaces on 8065.
The tenant Mattermost chart's `agentTools.mcpReaderIngress.enabled` is default-off
and admits only that pod selector from the platform namespace. It needs its own
published chart pin. Provision the integration secret containers/IAM through the
normal Workspace/tenant integration flow; the RAG Job never receives the bot token.

Enable the RAG connector only after full-audience channel approval, matching server
and worker allowlists, and both network directions are verified. No tenant is enrolled
or access grant created by this implementation.

Run `npm ci && npm run build && npm test`; the Docker build runs these tests before
shipping only runtime code and dependencies. `build.yaml` uses the normal release
pipeline; no standalone credential-bearing deployment command is provided.
