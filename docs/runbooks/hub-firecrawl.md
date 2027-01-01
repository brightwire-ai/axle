# Hub Firecrawl

A shared, self-hosted [Firecrawl](https://github.com/firecrawl/firecrawl) service on the hub. Spoke agents call it through the hub Axle MCP and the Control API. It supplements each spoke's OpenClaw `web_fetch`, `web_search` (SerpAPI), and `browser` tools. It does not replace them.

The Firecrawl server is AGPL-3.0. Run the upstream image unmodified, as its own Deployment. Do not vendor, fork, or embed that code in this repo. The MIT SDKs are not used. Do not send traffic to Firecrawl Cloud.

Card: FIRECRAWL-HUB `9000000000000001153`.

## Tools

Advertised on Axle MCP when `MCP_AXLE_FIRECRAWL_ENABLED=true`, and only to a spoke principal (the same audience as `hub_issue_file`). The slug is taken from the principal. The Control API is the authority and answers 503 until `FIRECRAWL_ENABLED=true` and `FIRECRAWL_URL` are both set.

| Tool | Control API | What it does |
|---|---|---|
| `web_scrape` | `POST /api/tenants/:slug/web/scrape` | One URL, markdown by default |
| `web_map` | `POST /api/tenants/:slug/web/map` | Links on one site |
| `web_crawl` | `POST /api/tenants/:slug/web/crawl` | Starts a crawl, returns a job id |
| `web_crawl_status` | `GET /api/tenants/:slug/web/crawl/:id` | That spoke's job only |
| `web_extract` | `POST /api/tenants/:slug/web/extract` | Structured extract, at most 5 URLs |
| `web_crawl_schedule` | `POST /api/tenants/:slug/web/schedules` | Registers a schedule. The sweep runs it when due |
| `web_usage` | `GET /api/tenants/:slug/web/usage` | This spoke's requests, page-units, and remaining budget |

A spoke gateway reaches the same routes through the sidecar control proxy resource `web` (`/control-api/api/tenants/<slug>/web/...`). The default spoke chart list includes `web`. A fleet values file that replaces `sidecar.controlProxy.resources` has to include `web` or that spoke cannot reach the routes.

## Auth, limits, cache

- The tenant token must be that slug. Usage and the crawl job id are attributed to the slug. Another spoke's job id is 404.
- Default budget: 20 requests per minute and 200 page-units per UTC day, per spoke (`FIRECRAWL_RATE_PER_MINUTE`, `FIRECRAWL_PAGES_PER_DAY`). A crawl reserves its page cap up front (clamped to `FIRECRAWL_MAX_CRAWL_PAGES`, default 25).
- Each accepted call is audited as `web.firecrawl` with the spoke slug, tool, host, page-units, and whether the response was cached. The audit row does not store the URL query, headers, cookies, or page body.
- Public `web_scrape`, `web_map`, and `web_extract` responses are cached in the Control API process, keyed by the canonical URL plus the options that change the body, for `FIRECRAWL_CACHE_TTL_SECONDS` (default 3600). A cache hit still counts as a request and does not count as a page-unit.
- A request with headers, cookies, or an auth-shaped query (`token`, `access_token`, `api_key`, and the rest of the list in `firecrawl-contract.js`) is not cached. `maxAge: 0` is sent upstream on scrape, crawl (`scrapeOptions.maxAge`), and extract (`scrapeOptions.maxAge`), and `ignoreCache: true` with `useIndex: false` is sent on private `web_map` calls so Firecrawl's own cache/index is bypassed. Uploaded document bodies are refused and are not forwarded.
- Private, loopback, link-local, and metadata addresses are refused before the upstream call, including a public name that resolves to one of those addresses. Hosts ending in `.local`, `.internal`, `.svc`, or `.cluster.local` are refused. The proxy does not follow redirects.
- `robots.txt` is fetched and applied for `AxleBot` (then `*`) before a public fetch. `Disallow` blocks the call. A 401 or 403 on `robots.txt` is treated as disallow. Set `FIRECRAWL_RESPECT_ROBOTS=false` only in a test.

The counters, the cache, the job table, and the schedule table are in process memory. `controlApi.replicas` must stay 1 for them to be the spoke's whole budget. A restart clears them.

## Spoke tool set

`WEBSITE_MODULE_TOOLS` in `services/control-api/src/specialists.js` is unchanged (`web_fetch` stays there). The Firecrawl names are a separate list, `FIRECRAWL_TOOLS`, added to every specialist seat when the spoke sets `sidecar.firecrawlTools: true` (`AXLE_FIRECRAWL_TOOLS=true`). A seat without the flag does not get the names. The website skill is not required.

Pack personas take their allow list from agent-packs `spoke-base/defaults/agents.local.json5`. A non-empty allow list is exclusive, so that pack has to name these tools before a pack seat can call them. That edit is not in this repo.

## Scheduled crawls

`web_crawl_schedule` checks the URL, the SSRF guard, and `robots.txt`, then stores `{ url, cron, limit }` for that spoke. Cron is `@hourly`, `@daily`, `@weekly`, or a five-field expression whose minute field is not `*`. The first run is the next cron slot after registration, not the registration call itself.

A deterministic sweep in the Control API (`src/firecrawl-schedule.js`) ticks once a minute while Firecrawl is on and `FIRECRAWL_SCHEDULE_ENABLED` is not `false`. It does not call a model. A due row runs through the same proxy as `web_crawl` (`web_crawl`, then `web_crawl_status`), so the spoke's rate limit and page budget apply. The sweep polls a running job on later ticks. One spoke runs at most `FIRECRAWL_SCHEDULE_CONCURRENCY` scheduled crawls at once (default 1, chart `hubFirecrawl.scheduleConcurrency`). A page-budget miss waits until the next UTC midnight. Any other failure backs off from one hour, doubling up to one day, and never retries faster than that.

Completed pages are stored as that spoke's reference material in this process. `GET /api/tenants/:slug/web/references` lists summaries. `GET /api/tenants/:slug/web/references/:id` returns the markdown. Another spoke's id is 404. The pages are not written to the shared public cache. A scheduled crawl of a private URL is refused at registration. The schedule table and the reference table are lost when the Control API process restarts. `controlApi.replicas` must stay 1. `GET /api/tenants/:slug/web/schedules` lists what this process still holds, including `nextRunAt`, `lastReferenceId`, and `lastError`.

## Flags

Set these in fleet `hub/values.yaml` for `charts/axle-hub`. Defaults in the chart are off. This chart does not deploy Firecrawl and does not create a Secret.

| Values key | Env | Effect |
|---|---|---|
| `hubFirecrawl.enabled` | `FIRECRAWL_ENABLED`, `MCP_AXLE_FIRECRAWL_ENABLED` | Off: tools absent from `tools/list`, routes 503 |
| `hubFirecrawl.url` | `FIRECRAWL_URL` | In-cluster base URL. Required when enabled. http only for `*.svc` or localhost |
| `hubFirecrawl.apiPrefix` | `FIRECRAWL_API_PREFIX` | Default `/v2` (verified self-hosted Firecrawl `v2.8.x–v2.11.x`). Pinning `/v1` logs a startup warning and returns a structured deprecation diagnostic when upstream refuses `/v1` |
| `hubFirecrawl.apiKeySecretName` | `FIRECRAWL_API_KEY` | Optional bearer. Empty means no key (self-hosted `USE_DB_AUTHENTICATION=false`) |
| `hubFirecrawl.cacheTtlSeconds` | `FIRECRAWL_CACHE_TTL_SECONDS` | Public page TTL |
| `hubFirecrawl.ratePerMinute` | `FIRECRAWL_RATE_PER_MINUTE` | Per spoke |
| `hubFirecrawl.pagesPerDay` | `FIRECRAWL_PAGES_PER_DAY` | Per spoke, UTC day |
| `hubFirecrawl.maxCrawlPages` | `FIRECRAWL_MAX_CRAWL_PAGES` | Cap on one crawl |
| `hubFirecrawl.scheduleConcurrency` | `FIRECRAWL_SCHEDULE_CONCURRENCY` | Scheduled crawls in flight for one spoke. Default 1 |
| (not a values key) | `FIRECRAWL_SCHEDULE_ENABLED` | `false` stops the sweep. Interactive tools stay |
| `sidecar.firecrawlTools` on each spoke | `AXLE_FIRECRAWL_TOOLS` | Adds the tool names to every specialist seat |

## Fleet change

`your-org/fleet-repo` is not edited here. To turn the pilot on, the hub values need the flags, and the cluster needs the upstream service. Sketch, sized to stay idle-cheap on GCP:

```yaml
# your-org-fleet hub/values.yaml (axle-hub)
hubFirecrawl:
  enabled: true
  url: http://firecrawl-api.platform.svc:3002
  apiPrefix: /v2
  cacheTtlSeconds: 3600
  ratePerMinute: 20
  pagesPerDay: 200
  maxCrawlPages: 25
  scheduleConcurrency: 1
  # apiKeySecretName: firecrawl-api-key   # only if USE_DB_AUTHENTICATION=true

# each spoke that should see the tool names on specialist seats
sidecar:
  firecrawlTools: true
  # if controlProxy.resources is overridden, append web
```

Workloads, not part of the axle chart. Images are upstream and unmodified.

| Workload | Image | Replicas when idle | Notes |
|---|---|---|---|
| `firecrawl-api` | `ghcr.io/firecrawl/firecrawl` (pin a digest) | 0 | Port 3002. KEDA HTTP add-on or an equivalent scale-to-zero. Cold start is acceptable |
| `firecrawl-worker` | same image, worker command | 0 | Scale on the Redis queue depth. `minReplicaCount: 0`, `maxReplicaCount: 2`, cooldown 300s |
| `firecrawl-playwright` | `ghcr.io/firecrawl/playwright-service` (pin a digest) | 0 | Chromium. Scale with the API. `BROWSER_POOL_SIZE=1` |
| Redis | the hub's existing Redis if one is already running, otherwise one small Redis | 1 | Needed for the queue. Do not give it a large disk |
| Postgres | one small instance only if the pinned Firecrawl version requires NUQ | 1 | `USE_DB_AUTHENTICATION=false` so there is no per-caller Firecrawl user |

Env on the API and worker: `USE_DB_AUTHENTICATION=false`, `REDIS_URL`, `PLAYWRIGHT_MICROSERVICE_URL=http://firecrawl-playwright.platform.svc:3000/scrape`, `NUM_WORKERS_PER_QUEUE=1`, `MAX_CONCURRENCY=2`. Do not set a cloud API key.

NetworkPolicy on the Firecrawl pods: egress to Redis, Postgres (if used), the Playwright service, and public internet through the existing NAT. Deny RFC1918, link-local `169.254.169.254`, and the cluster CIDR except those three dependencies. The Control API is the only caller of `firecrawl-api`. The proxy already refuses private targets; the policy is what stops Firecrawl from following a redirect onto a node or the metadata server.

GCP cost: prefer e2-small for Redis and Postgres, and do not keep Chromium running with no queue. A crawl that reserves pages is the budget. There is no Firecrawl Cloud credit and no third-party data flow.

## Compatible versions and v1-to-v2 migration

Upstream Firecrawl deprecated `/v1/*` routes and set the `/v1` sunset to `2026-12-10 15:00 UTC` (returning HTTP 410 `ENDPOINT_REMOVED` with `replacement: "/v2/..."`), and newer self-hosted builds remove `/v1/*` completely (returning HTTP 404 `NOT_FOUND`).

| Component | Compatible versions | Upstream v2 contract used by the proxy |
|---|---|---|
| Self-hosted Firecrawl (`ghcr.io/firecrawl/firecrawl`) | `v2.8.x–v2.11.x` (verified self-hosted releases) | `POST /v2/scrape`, `POST /v2/map`, `POST /v2/crawl`, `GET /v2/crawl/:id`, `POST /v2/extract` (+ `GET /v2/extract/:id` polling, with automatic `POST /v2/scrape` `json` format fallback when `/v2/extract` is removed) |
| Playwright service (`ghcr.io/firecrawl/playwright-service`) | Matching digest pinned alongside the Firecrawl release | Invoked internally by `firecrawl-api` / `firecrawl-worker` via `PLAYWRIGHT_MICROSERVICE_URL` |

Version compatibility notes (Firecrawl v2 uses strict Zod request schemas):

- **`v2.8.0–v2.11.x` (recommended):** supports every field sent by the proxy, including `/v2/map` `headers`, `ignoreCache`, and `useIndex`, `/v2/scrape` `maxAge: 0`, `/v2/crawl` `maxDiscoveryDepth` and `scrapeOptions.maxAge`, and `/v2/extract`.
- **`v2.0.0–v2.7.x`:** `/v2/map`'s strict schema did not yet accept `headers` or `ignoreCache` (public `web_map` calls without auth material work; authenticated/private `web_map` calls require `v2.8.0+`).
- **Unmodified post-`#6058` OSS `main` (without a cache/index contribution):** removes `/v1` and `/v2/extract` and omits `maxAge`, `ignoreCache`, and `useIndex` from the strict v2 schemas, so private requests sending upstream cache-bypass flags require a `v2.8.x–v2.11.x` release or a cache-enabled build.

Upstream v2 payload/response differences handled by `services/control-api/src/firecrawl.js`:

- **`web_scrape` (`POST /v2/scrape`):** sends `url`, `formats`, `onlyMainContent`, `timeout`, optional `headers` (with `cookies` validated and mapped to `Cookie`), and `maxAge: 0` on private requests.
- **`web_map` (`POST /v2/map`):** omits `maxAge` (rejected by Firecrawl v2's strict request schema), sends `ignoreCache: true` and `useIndex: false` (plus `headers` if supplied) on private requests, and normalizes v2 `links` objects (`{ url, title?, description? }`) as well as legacy string arrays into `links: string[]`.
- **`web_crawl` (`POST /v2/crawl`) and scheduled crawls (`src/firecrawl-schedule.js`):** maps `maxDepth` to v2 `maxDiscoveryDepth`, places `maxAge: 0` and auth `headers` inside `scrapeOptions`, and reads `GET /v2/crawl/:id` (`metadata.sourceURL` or `metadata.url`).
- **`web_extract` (`POST /v2/extract`):** places private `maxAge: 0` and `headers` inside `scrapeOptions`, handles both synchronous `data` and asynchronous `{ id }` + bounded `GET /v2/extract/:id` polling, and falls back to `POST /v2/scrape` with `formats: [{ type: "json", prompt, schema? }]` only when `POST /v2/extract` itself returns 404/410 on builds that removed `/v2/extract`.

### Fleet override migration

Changing the chart default (`hubFirecrawl.apiPrefix: /v2`) does **not** override an explicit fleet pin. If a fleet repository's `hub/values.yaml` sets `hubFirecrawl.apiPrefix: /v1`, the hub remains on `/v1` until that fleet override is updated:

1. Confirm the hub's self-hosted Firecrawl deployment is pinned to a verified `v2.8.x–v2.11.x` digest (check `GET /` or `POST /v2/scrape` inside the cluster or the image digest in the fleet manifests).
2. In the fleet repository's `hub/values.yaml`, either change `hubFirecrawl.apiPrefix: /v1` to `hubFirecrawl.apiPrefix: /v2` or delete the `apiPrefix` line so the `axle-hub` chart default (`/v2`) applies.
3. Roll out the updated `axle-hub` chart and `control-api` image via the normal fleet PR and Argo CD sync.
4. While `/v1` is still pinned, `control-api` logs a startup warning (`firecrawl api prefix is deprecated`) and converts upstream `/v1` deprecation/removal failures into a structured HTTP 502 error (`code: "firecrawl_api_deprecated"`) pointing operators at `hubFirecrawl.apiPrefix` / `FIRECRAWL_API_PREFIX`.
5. After rollout, run `tenants_diagnostic_run` with `checks: ["web-scrape"]` and confirm `checksOk: true`, `result.webScrape.ok: true`, `result.webScrape.status: 200`, `result.webScrape.pages >= 1`, and `result.webScrape.markdownBytes > 0`.

## Eval

`docs/evals/firecrawl-vs-web-fetch.eval.yaml` is the comparison plan against `spoke-base/fixtures/website-module.eval.yaml` (agent-packs, not in this repo). Metrics are tokens, turns, and latency.

Offline, from `services/control-api` after `npm ci`:

```bash
node scripts/firecrawl-eval.mjs --offline
node scripts/firecrawl-eval.mjs --offline --fixture /path/to/website-module.eval.yaml
```

That prints JSON. It parses the plan and, when the fixture file is present, counts its cases. It does not call a model or Firecrawl. `metrics.tokens`, `metrics.turns`, and `metrics.latencyMs` stay null until a live transcript is scored:

```bash
node scripts/firecrawl-eval.mjs --replay /path/to/transcript.json
```

The replay file is `{ "cases": [{ "id", "arm": "baseline"|"candidate", "tokens", "turns", "latencyMs" }] }`. Arms are the same prompt with only `web_fetch` / `web_search` / `browser`, then again with `web_scrape`, `web_map`, `web_crawl`, and `web_extract` allowed. A live run needs a spoke, a model, and the hub Firecrawl service. CI runs the offline script only.

## Spoke-path smoke

`POST /control-api/api/tenants/<slug>/web/scrape` on the sidecar is loopback-only. A hub admin does not exec into the pod. `tenants_diagnostic_run` with `checks: ["web-scrape"]` asks that sidecar to POST `https://example.com/` through its own control proxy, with the tenant token, to this spoke's `web/scrape` route. Read `result.webScrape` with `tenants_diagnostic_get` (`ok`, `status`, `host`, `cached`, `pages`, `markdownBytes`, `code`, `error`). A passing check requires HTTP 200 and non-empty markdown content (`markdownBytes > 0`). Even when the diagnostic directive itself finishes with `status: "done"`, inspect `checksOk`, `failedChecks`, and `result.webScrape.ok` independently: failed checks set `checksOk: false`, `failedChecks: ["web-scrape"]`, log a Control API warning, and mark Hub Pulse's diagnostic verdict as `attention`. The check spends one page-unit when Firecrawl is up. Omit `checks` for the ordinary read-only probe. A caller cannot choose the URL.

## Code

- `services/control-api/src/firecrawl-contract.js` — tools, SSRF, robots, cache key, budgets
- `services/control-api/src/firecrawl.js` — proxy and per-spoke reference store
- `services/control-api/src/firecrawl-schedule.js` — deterministic schedule sweep
- `services/mcp-axle/src/edge.js` — catalog and forward
- `services/control-api/test/firecrawl.test.js`, `services/mcp-axle/test/firecrawl.test.js`
