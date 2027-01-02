# site-builder

Builder image for `modules/site` (docs/plan/site-module-plan.md section 3.1): the Astro + MDX kit
(`kit/`, a platform package derived from `your-org/agent-first-site-platform`) plus `build.js`,
which stages a tenant's published `site/` overlay from the tenant bucket onto the kit, runs
`astro build` with the target's `SITE_URL` / `NOINDEX`, and uploads the tree with rsync semantics
and a `.manifest.json` (same contract as `modules/docs/image`).

| Overlay path (tenant content repo `site/`) | Lands in | Notes |
|---|---|---|
| `site.yaml` | `src/site.json` | title, tagline, description, logo, favicon, nav[], footer.columns[], blog{title, description, pageSize, authors}, newsletter{title, description, fromName, address}, sitemap{exclude[]} (paths served but not listed) |
| `pages/*.mdx` | pages collection | `home.mdx` is `/`; frontmatter `title, description, draft, hero{}, features{}, chrome`. MDX is content without code: imports, exports, expressions and JSX are reported by the content-safety check (`SITE_MDX_POLICY`, default `audit`). Components belong in reviewed `.astro` overrides. |
| `blog/*.mdx` | blog collection | `title, description, pubDate, updatedDate, draft, tags[], author, heroImage, canonical`; routes `/blog/`, `/blog/page/N/`, `/blog/<slug>/`, `/blog/tag/<tag>/`, `/blog/author/<id>/`, `/rss.xml`, `/blog/rss.xml` |
| `pages/blog/index.astro` | reviewed blog landing override | Optional; replaces only the kit's `/blog/` archive. Import `publishedPosts()` from `@kit/lib/blog` to retain draft and scheduled-post filtering. Post, tag, author, pagination and feed routes remain kit-owned. |
| `newsletter/*.mdx` | newsletter collection | `title, description, issueDate, issueNumber, draft, preheader`; web archive `/newsletter/<id>/`; email render `website/email/<id>.html` + `.txt` (dev serves `/email/<id>/` as a preview; prod does not) |
| `authors/*.yaml` | authors collection | `name, role, bio, avatar, links[]` |
| `media/**` | `public/media/` | images, fonts, pdf, svg only |
| `redirects.yaml` | Astro static redirects + `_redirects.json` | `[{from, to, code}]`; nginx-level 301 map is a follow-up |
| `pages/**/*.astro` (reviewed override) | `src/pages/**` | craft pages kept as Astro (plan 3.2: the pilot's pages on day one, MDX + kit later). May replace only the kit's `index.astro`, `404.astro` and `blog/index.astro`; other `blog/`, `newsletter/`, `email/`, `rss.xml` and dynamic `[param]` routes are refused; an override and a `pages/<id>.mdx` for the same path fail the build |
| `components/**/*.{astro,css}` (reviewed override) | `src/components/**` | tenant components, layouts and styles in their own subdirectory (e.g. `components/<tenant>/`); a file that would replace a kit component fails the build. Relative imports (`../components/<tenant>/X.astro`) resolve the same in the repo and the staged kit; kit modules via `@kit/...` (`@kit/lib/site` for `target`, `robotsMeta()`, `isNoIndex()`) |
| anything else (`package.json`, lockfiles, `.ts`/`.js` code) | refused | the kit and its dependencies are platform-owned; overrides import only what the kit ships |

Page chrome (`chrome` on a pages-collection entry) hides kit chrome without CSS. `chrome: false` hides the header, footer, title band and dev bar. `chrome: {header, footer, title, devbar}` hides only the keys set to `false`; omitted keys stay visible. `hero` remains an object. `hero: false` fails schema validation and the message names `chrome.title: false` or `chrome: false`. Blog, newsletter and the coming-soon landing do not read `chrome`.

Overrides are code that runs at build time inside the tenant's own build Job (tenant GSA, the module's egress
policy): the content repository keeps them under CODEOWNERS (plan 7 question 6) and its CI mirrors the rules above.
An override page that should carry the dev bar, the per-target robots meta and `axle-site-target` either uses
`@kit/layouts/BaseLayout.astro` or reproduces them from `@kit/lib/site` (the module's verify hook checks robots,
canonical and `X-Robots-Tag` on every build).

Drafts and future `pubDate`/`issueDate` entries are excluded per build. The manifest records the earliest future
non-draft date as `nextScheduledAt`. The watcher's full check (or the CronJob, when `SITE_WATCH_SECONDS` is unset)
rebuilds once that time has passed even when `sourceHash` is unchanged, so a scheduled post appears within one full-check
interval of its date without another content change.

When `SITE_WATCH_SECONDS` is set the process stays up. Every that many seconds it stats `SITE_PUBLISH_MARKER`
(dev default `website/src/main/.published`, prod default `website/release.published`) and builds only after the
generation has changed and then stayed the same for `SITE_DEBOUNCE_SECONDS`. A burst of publishes is one build.
`SITE_FULL_CHECK_SECONDS` (default 900) runs the hash and schedule check anyway. A second build does not start
while one is running, and a bucket lock (`<prefix>.build-lock-<target>`, outside the served tree) stops the Sync
hook from publishing at the same time. If the marker generation changes during the source list or the Astro build,
the new tree is not published.
Without a tenant `pages/home.mdx`, `pages/home.md`, or `pages/index.astro`, the homepage defaults to a full-bleed dawn landscape and centered serif “coming soon”. The same design is served before the first production publish, always noindex. Tenant homepages take precedence. The shared artwork and CSS ship in the kit at `public/_axle/coming-soon/`; no binary upload or image generation is needed to create a new site. The tenant brand kit (`brand/brand.json` in the
dashboards bucket) becomes `src/styles/brand.css` (palette overrides).

Targets: `SITE_TARGET=dev` (noindex, robots `Disallow: /`, dev bar, email previews) and
`SITE_TARGET=prod` (indexable when `NOINDEX=off`, `robots.txt` with the sitemap, canonical on
`SITE_URL`). On prod the source is the release snapshot named by `RELEASE_MARKER`
(`website/release.json`, written by the content CI on the `site-v*` tag the Control API creates for
an approved `site-publish` request); without a marker a noindex placeholder tree is published so the
pod is healthy before the first publish.

### Manifest (`<targetPrefix>.manifest.json`, served as `/.manifest.json`)

| Field | Shape | Notes |
|---|---|---|
| `builtAt` | ISO string | build clock (`SITE_BUILD_NOW` overrides it in tests) |
| `sourceHash` | `<sha256>:<cfg16>` | overlay objects + output-affecting settings; unchanged hash skips the build unless forced or scheduled |
| `target`, `url`, `noindex`, `title`, `files`, `counts`, `redirects`, `emails`, `sourcePrefix`, `placeholder` | as before | |
| `release` | `{tag, sha, publishedAt}` or `null` | prod: the release marker; dev: `null` |
| `source` | `{sha, ref, publishedAt}` or `null` | copied from `<sourcePrefix>.source.json` (content CI writes it on the dev preview branch and on each `site-v*` snapshot); each field a string or `null`; not part of `sourceHash` |
| `publishGeneration` | string or `null` | GCS generation of `SITE_PUBLISH_MARKER` at the end of a build that published. The watch uses it to skip a rebuild of the same marker after a restart. Absent in local mode |
| `nextScheduledAt` | ISO string or `null` | earliest future non-draft blog `pubDate` / newsletter `issueDate` |
| `checks.internalLinks.broken` | `[{route, href}]` | `<a>`/`<area>` hrefs on the site origin that resolve to no file and no redirect (`href` as written) |
| `checks.assets.missing` | `[{route, src}]` | `img`/`source` `src` + `srcset`, `script`, `video`/`audio`, `link` stylesheet/icon/preload/manifest, `og:image` |
| `checks.robots.noindexRoutes` | `[route]` | pages whose robots meta says `noindex` (all pages on dev, by design) |
| `checks.canonical.mismatches` | `[{route, canonical, expected}]` | `canonical` differs from `SITE_URL + route` (`null` when missing); skipped without `SITE_URL` |
| `checks.ranAt` | ISO string | same clock as `builtAt` |
| `checks.config.errors` | `[{file, path, reason}]` | `site.yaml` / `redirects.yaml` problems (`file` like `site/site.yaml`, `path` like `nav[1].href` or `[0]`, `''` for the whole file); `[]` on a successful build |
| `failed` | `{status: 'failed', at, sourceHash, sha, ref, reason, errorTail}` (absent after a successful build) | a config or `astro build` failure rewrites the previous manifest with this (config failures also set `checks.config.errors`); the tree stays as it was, and the same `sourceHash` is not retried. `sha`/`ref` are the attempted commit from `.source.json` (null without one). `reason` for an Astro failure includes the schema message. `errorTail` is the last 40 non-empty output lines, 4000 characters at most, with secret-shaped values replaced by `[redacted]`. The Control API returns it as `dev.manifest.failed` and sets `dev.status` to `failed` |

Checks are pure functions over the built HTML (no network); redirect stubs, `404.html` and `email/` renders are not pages
for the robots and canonical checks. Each list is capped at 200 entries; a capped list adds `total`. The placeholder
manifest carries `source: null, nextScheduledAt: null, checks: null`. Local mode writes the same manifest plus
`local: true` and skips an unchanged rebuild into the same `SITE_LOCAL_OUT` like the GCS mode.

### Config validation (`site.yaml`, `redirects.yaml`)

Checked before `astro build`, and all problems are reported together. `site.yaml`: a mapping; `title`, `tagline`, `description` are strings;
`logo` and `favicon`, `nav[].href`, `footer.columns[].links[].href` and `social.*` are site paths starting with `/` or `https://`
URLs (`http://` is refused; links may also be `#anchor`, `mailto:` or `tel:`); `nav[]` and `links[]` need `label` and `href`;
`blog.pageSize` is a positive integer; `sitemap.exclude[]` holds paths starting with `/`. Unknown keys pass through.
`redirects.yaml`: a list or `{redirects: [...]}` of `{from, to, code?}`; `from` starts with `/` (no `..`), and `to` is a path or an
`https://` URL; `code` is 301 or 302; no duplicate `from` (`/a` and `/a/` are one route); no loops (`/a/ -> /b/ -> /a/`).
Standalone for content CI: `node build.js --validate <repo or site dir>` (exit 1, one `site/<file> <path>: <reason>` line per
problem; needs only `js-yaml`, from the kit or the caller's `node_modules`). The CI step text is in `docs/runbooks/site-module.md` section 3.

Local run (no GCS): `KIT_DIR=$PWD/kit SITE_LOCAL_SOURCE=test/sample SITE_LOCAL_OUT=/tmp/out SITE_URL=https://www.example.test NOINDEX=off SITE_TARGET=prod node build.js`.
MDX content-safety check: `SITE_MDX_POLICY=off|audit|require` (default `audit`). `audit` logs file and line and still builds. `require` fails the build and names file and line; the previous tree keeps serving. `off` skips the check. Chart value: `builder.mdxPolicy`.

Tests: `KIT_DIR=$PWD/kit node --test test/*.test.js` (also run in the Dockerfile test stage together with a prod and a dev sample build).
Build and sign: `cloudbuild.yaml` (same service account and KMS key as the other platform images; the fleet pins the digest in `modules/site/chart/values.yaml` `builder.image`).
