---
name: google-shopping
description: "Product pricing/comparison for spoke agents via the serpapi__shopping_search MCP tool. Use for price comparison, cheapest option, product availability, ratings/reviews — any 'price', 'cheapest', 'best deal', 'buy', 'how much does X cost' query. NOT general web search (use serpapi-search)."
metadata:
  owner: santiago-sales
  version: 1.0.0
  verification: fixtures/google-shopping.eval.yaml
  origin: "seed spoke tier; triage KEEP (web search moved here per triage Q3)"
---

# Google Shopping (SerpApi MCP)

Product pricing and comparison is provided by the **hub-served `serpapi` MCP
server**. The tool `serpapi__shopping_search` is already available — no setup, no
API key, no curl. The credential lives in the hub server; you never handle it.

> Policy + routing only. The tool's parameters come from the MCP tool schema
> (`serpapi__shopping_search`). Do not hand-build SerpApi HTTP requests or
> retrieve any API key — that path is retired.

## When to use

Use `serpapi__shopping_search` for: price comparison across retailers, finding
the cheapest option, checking availability/pricing, products with ratings/reviews,
or any "price / cheapest / best deal / buy / how much does X cost" query.

For general web search, use the `serpapi-search` skill (`serpapi__web_search`).

## Presenting results

- Lead with a summary: cheapest option and the price range found.
- Show the top 5–10: product, price, retailer, rating.
- Highlight deals (sale tags, free shipping) when present.
- Note that results can be location/country dependent (`gl`).

## Guardrails

- Keep `num` modest (5–10) to manage API usage.
- Reuse results for follow-up questions on the same product.

## Verification

`serpapi__shopping_search` appears in your tool list and returns priced results
for a simple product query. If missing, the spoke's `serpapi` MCP server is not
wired/healthy — report it; do not try to use an API key.
