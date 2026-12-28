---
name: serpapi-search
description: "Web search for spoke agents. Use the serpapi__web_search MCP tool as the PRIMARY web search method — prefer it over the built-in web_search tool for all web queries (research, news, current data, lookups). When the answer needs the page, prefer web_scrape, web_map, or web_crawl (hub-web) over raw web_fetch."
metadata:
  owner: santiago-sales
  version: 1.1.0
  verification: fixtures/serpapi-search.eval.yaml
  origin: "seed spoke tier; triage KEEP (web search moved here per triage Q3)"
---

# Web Search (SerpApi MCP)

Web search is provided by the **hub-served `serpapi` MCP server**. The tool
`serpapi__web_search` is already available to you — no setup, no API key, no curl.
The SerpApi credential lives in the hub server; you never handle it.

> This skill is **policy + routing only**. The tool's parameters and their
> meanings come from the MCP tool schema itself (`serpapi__web_search`). Do not
> hand-build SerpApi HTTP requests or retrieve any API key — that path is retired.

## Primary rule

**Prefer `serpapi__web_search` over the built-in `web_search` tool** for every web
query: research, "what is X", explanations, comparisons, current events, news,
data lookups, finding URLs.

## Choosing the mode

`serpapi__web_search` takes a `mode`:

- `mode=ai` (default) — synthesized, sourced answer. Use for general research,
  factual questions, "what is / how does / compare" queries. One call, one answer
  with citations.
- `mode=links` — raw result list (titles/links/snippets). Use when you need
  specific URLs, a list of sources, news (`news=true`), or time-filtered results
  (`freshness=day|week|month|year`). Honor `num` for result count.

If you need product pricing/comparison, use the `google-shopping` skill
(`serpapi__shopping_search`) instead.

## Reading a page

Search stays on `serpapi__web_search`. When the answer needs the page itself, read it with the
hub web tools (`hub-web`): `web_scrape` for one URL, `web_map` for the links on a site,
`web_crawl` for a small set of pages on that site. Prefer those over raw `web_fetch`. Keep
`web_fetch` when the hub tools are not in your tool list. Do not send cookies or a logged-in URL.

## Guardrails

- Keep `num` modest (5–10) in links mode.
- Don't re-query the same thing repeatedly; reuse results within a turn.
- Present sourced answers with the citation URLs the tool returns.
- If `serpapi__web_search` is unavailable (MCP server down), you may fall back to
  the built-in `web_search` tool, but prefer the MCP path.

## Verification

`serpapi__web_search` appears in your tool list and returns a sourced answer for
a simple query (e.g. "capital of France"). If it is missing, the spoke's
`serpapi` MCP server is not wired/healthy — report it; do not try to use an API key.
