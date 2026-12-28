# mcp-youtube (MCP server package)

Public YouTube caption text for spoke agents through the governed gateway.
Package contract: `tools.yaml` (one read tool; PRD 14). The server fetches
caption text over HTTPS and returns it. It does not download video or audio,
does not shell out, and does not call a paid caption service.

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted).
  Nothing else in the request can name a tenant. There is no per-tenant
  secret and no `credsFor()` path: captions are public, so an unknown tenant
  is a 401 from a missing gateway header, not a missing key.
- `youtube_transcript` (read) accepts a `youtube.com/watch` URL, a `youtu.be`
  URL, a `youtube.com/shorts` URL, or an 11-character video id, plus an
  optional language code and an optional `timestamps` boolean (default `false`;
  when `true`, prefixes each caption cue with `[MM:SS]` or `[H:MM:SS]`). It
  returns the caption text, the language, and whether the track was
  auto-generated. A video with no public captions is an `isError` result.
- Fetch path: `GET https://www.youtube.com/watch?v=<id>` and read
  `ytInitialPlayerResponse`. When that page has no player response, `POST
  https://www.youtube.com/youtubei/v1/player` (public Android client, no API
  key). The caption track URL must be `https://www.youtube.com/api/timedtext`;
  redirects are not followed. No other host is requested.

## Deploy

`build.yaml` is the image manifest. A merge to `main` makes
`.github/workflows/build-images.yml` publish `mcp-youtube`. The publish job
records `IMAGE_DIGEST <registry>/mcp-youtube@sha256:<digest>`. The tag beside
that digest is `dev-<short sha>` and is not a pin. `cloudbuild.yaml` stays for
a break-glass hand build.

`charts/axle-hub/files/mcp/youtube/tools.yaml` is a byte copy of this
`tools.yaml`. The chart does not enable the server and grants it to no tenant.
A fleet `hub/values.yaml` turns it on for one tenant:

```yaml
mcp:
  servers:
    youtube:
      enabled: true
      image: <registry>/mcp-youtube@sha256:<digest>
      tenants: []
governedGateway:
  tenants:
    <slug>:
      servers:
        - youtube
```

Append `youtube` only on the tenant that may call `youtube_transcript`.
`tenants` stays empty: `credentials.keys` is `[]`, so a non-empty list renders
a SecretStore and an empty projected volume. There is no GSA and no Secret
Manager entry. Egress is the platform `internet:443` baseline
(`www.youtube.com`). The chart that contains the manifest copy has to be the
chart the hub is pinned to before `enabled` is set, or the render fails for a
missing manifest.

```bash
npm ci && npm test
```
