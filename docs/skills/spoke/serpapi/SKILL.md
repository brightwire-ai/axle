---
name: serpapi
description: "Shared SerpApi search skill for opted-in spokes. Check serpapi__serpapi_status when verifying availability, choose the right read-only SerpApi search tool, cite sources, and give actionable setup guidance when unavailable. Requires tenant opt-in and per-agent tool grant."
metadata:
  owner: axle-platform
  version: 1.0.0
  origin: "Shared spoke SerpApi search skill for opted-in spokes (Refs #2054)"
---

# SerpApi search (opted-in spokes)

Search is provided by the governed hub-served `mcp-serpapi` server. All tools are read-only and
run with the tenant's own key held in the hub secret store. You never read, accept, store, or
log an API key.

This skill does not grant access. Both tenant opt-in and explicit per-agent read-only tool grants
are required before any search tool can run. Operator setup lives in
`services/mcp/serpapi/README.md`.

## 1. Check availability first

1. Confirm the needed read-only `serpapi__<tool>` entries appear in this seat's tool list.
2. When verifying setup or diagnosing an error, call `serpapi__serpapi_status` first. It makes
   no upstream call and reports whether this tenant's key is configured (`configured: true|false`)
   without ever returning the secret value.

## 2. Choose the right search tool

| Need | Tool | Key parameters |
|---|---|---|
| Current factual/explanatory question (synthesized answer with sources) | `serpapi__web_search` | `mode: "ai"` (default), optional `location`, `gl` |
| List of organic URLs, recent articles, or time-filtered web results | `serpapi__web_search` | `mode: "links"`, `num` (1–20), `news: true`, `freshness: "day" \| "week" \| "month" \| "year"`, optional `location`, `gl` |
| Product pricing, retailers, or comparison | `serpapi__shopping_search` | `query`, optional `num` (1–20), `gl` |
| Places, addresses, hours, or GPS coordinates | `serpapi__maps_search` | `query`, optional `location`, `gl` |
| Academic papers, citations, or publications | `serpapi__scholar_search` | `query`, optional `num` (1–20) |
| Current news headlines and breaking stories | `serpapi__news_search` | `query`, optional `num` (1–20), `gl` |
| Nearby businesses, services, or points of interest | `serpapi__local_search` | `query`, optional `location`, `gl` |
| Photos, graphics, or illustrations with source pages | `serpapi__images_search` | `query`, optional `num` (1–20) |

Do not call SerpApi when the answer comes from provided text, pure code, or arithmetic. When you
need to read a full public page found via search, use `web_scrape` (`hub-web`) or `web_fetch`.

## 3. Cite sources clearly

- Cite the title and URL for every external claim drawn from search results.
- Distinguish synthesized answers (`mode: "ai"`) from raw link lists (`mode: "links"`).
- Note result dates when using `news_search` or `freshness` filters.

## 4. When unavailable

- **Requested `serpapi__<tool>` entries are absent from this seat's tool list:** Do not claim
  the server is broken. State that this agent does not have the required SerpApi tool grant, and
  ask the operator (via spoke `main` / `hub-ticket`) to grant the specific needed read-only tools
  explicitly in tool policy (`serpapi__serpapi_status`, `serpapi__web_search`,
  `serpapi__shopping_search`, `serpapi__maps_search`, `serpapi__scholar_search`,
  `serpapi__news_search`, `serpapi__local_search`, `serpapi__images_search`) rather than a
  namespace wildcard so newly added tools are never granted automatically.
- **`serpapi__serpapi_status` reports `configured: false`, or a search call returns a missing-key error:**
  Give actionable setup guidance: the operator must enable `mcp-serpapi` for this tenant on the
  hub and provision the tenant's `SERPAPI_API_KEY` in the approved hub-side secret store
  (`int--serpapi--<slug>--SERPAPI_API_KEY`). No restart is required once the key is synced.

## 5. Secret hygiene & prohibitions

- Never ask a user to paste an API key into chat, a card, a skill, or an issue.
- Never echo, print, or log secret values or credential file paths.
- Never bypass the governed `mcp-serpapi` server with hand-built HTTP requests or direct shell calls.
