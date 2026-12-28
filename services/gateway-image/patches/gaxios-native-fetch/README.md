# gaxios-native-fetch

**What it does.** gaxios 7.x (`#getFetch()`) always falls back to the bundled
`node-fetch` v3 when there is no `window`. On Node 22/24 that Response object
breaks `_defaultAdapter` with "Cannot convert undefined or null to object"
during OAuth token exchange, so `google-auth-library` / `googleapis` fail
inside the gateway. The legacy fix existed in two forms: an in-place edit of
`gaxios/build/*/src/gaxios.js` (spoke image) and a `NODE_OPTIONS=--require`
preload that sets `defaults.fetchImplementation = globalThis.fetch` (hub).

**Why it existed.** Spoke gateways held a Google Drive service-account key and
called Google APIs directly from skills (google-drive-client, google-docs).

**Assessment against openclaw@2026.9.5.**

- gaxios is not a direct dependency of `openclaw`; it arrives transitively via
  `@google/genai 2.21.0` -> `google-auth-library ^10.3` -> `gaxios ^7.1.4`.
  `gaxios@8.1.0` (latest) still depends on `node-fetch ^3.3.2`, and upstream
  `gaxios.ts` still imports node-fetch as the fallback, so the underlying
  behaviour is unchanged. Whether the crash still reproduces on Node 24.16
  with gaxios 7.1.4+ is UNVERIFIED (no build was run).
- In Axle the spoke gateway holds no Google credential of any kind (ADR-002,
  PRD 9.1). Workspace and Drive access moves behind hub-side MCP servers. The
  only Google call path left in the gateway is `@google/genai`, and models are
  reached exclusively through LiteLLM (PRD 16), so that path is not exercised.

**Decision.** Not enabled. `patch.py` is kept as the in-place variant (adapted
to the new install layout, hard-fail on missing anchor) in case a hub-side
component reuses this image with Google credentials. Prefer fixing upstream
gaxios or pinning a working google-auth-library over re-enabling it.
