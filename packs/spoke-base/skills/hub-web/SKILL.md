---
name: hub-web
description: "Read public web pages with the hub tools. Prefer web_scrape for one page, web_map to list a site's links, and web_crawl for a small set of pages on one site over raw web_fetch. Keep web_fetch, SerpAPI search, and browser. Do NOT use for web search, this spoke's own site editing, logged-in pages, or a scheduled crawl."
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/hub-web.eval.yaml
  origin: "Hub web tools supplement web_fetch, SerpAPI, and browser. web_crawl_schedule stores a row and does not run."
---

# Hub web

These tools read the public web through the hub. They supplement `web_fetch`, SerpAPI
(`serpapi__web_search`, `serpapi__shopping_search`), and `browser`. They do not replace them.
If a tool below is absent from your tool list, use `web_fetch` for one public URL and say the
hub web tools are not on this seat.

## Which tool

| Need | Tool |
|---|---|
| Find URLs, news, or a sourced answer | SerpAPI (`serpapi__web_search`). Shopping prices: `serpapi__shopping_search`. |
| Read one public page | `web_scrape` (markdown by default). |
| Pull structured fields from a few public pages | `web_extract` (at most five URLs). |
| List the links on one site | `web_map`. |
| Read a small set of pages on one site | `web_crawl`, then `web_crawl_status` for that job. Check `web_usage` first. A crawl reserves its page cap up front. |
| One lightweight fetch, or the hub tools are missing | `web_fetch`. |
| This spoke's own dev or prod site, or a page that needs a signed-in browser | `browser`. |

Prefer `web_scrape`, `web_map`, and `web_crawl` over raw `web_fetch` when the hub tools are in
your tool list and the page is public. Search stays on SerpAPI. Do not scrape to discover URLs
you should have searched for.

## Do not

- Do not send cookies, headers, or a logged-in URL. Private, loopback, and metadata addresses are refused. A request that carries credentials is not a public page.
- Do not use these tools as a search engine. Search stays on SerpAPI.
- Do not crawl a site in order to edit it. This spoke's website is `website-module` (`site_preview_push`, and `browser` only on this spoke's own dev and prod sites).
- `web_crawl_schedule` only stores a row. Nothing runs it. Do not schedule a crawl, and do not tell anyone one will run.
- Do not put secrets, customer-portal bodies, or other non-public pages into these tools. Public pages may be reused across spokes. Anything that is not public stays out.

## When the tools are missing

Report the gap. Do not invent a key, call an outside scrape service, or shell out. `web_fetch`
remains the fallback for a single public URL.
