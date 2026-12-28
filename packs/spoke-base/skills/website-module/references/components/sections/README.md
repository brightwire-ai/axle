# Section kit

Optional. Adapt these components when the spoke design brief needs them and section 1 of `website-module` allows `.astro`. They are not a required homepage and not a fixed section order. Copy this directory to `site/components/sections/` only when you are using it. Do not rename files onto kit component names (`Hero.astro`, `Button.astro`, `FeatureGrid.astro`, `Section.astro`, `Prose.astro`, `PostList.astro`).

From `site/pages/*.mdx`, import `@kit/components/sections/<Name>.astro`. A relative `../components/...` import breaks after the builder moves MDX into the content collection.

From `site/pages/<slug>.astro`, import `../components/sections/<Name>.astro` or `@kit/components/sections/<Name>.astro`. That relative path is the same before and after staging. The builder stages `site/pages/*.astro` to `src/pages/` and keeps `site/components/sections/` as a directory at `src/components/sections/` (`@kit` is `src`).

`sections.css` loads `tokens.css`. Both use `var(--ax-*)`, which alias `var(--brand-*)` and the kit type and space tokens. A design brief overrides `tokens.css` only. Do not add hex, a second type scale, or a package.

| Component | One way to use it |
|---|---|
| `PageHero` | First screen. `variant`: `statement`, `split`, `band`, `compact`. One `h1`. |
| `FeatureBand` | Unequal features. `wide` on one lead. No icons. |
| `CaseStudy` | One approved case and one image. |
| `TestimonialRow` | One to three approved quotations. Not a carousel. |
| `Callout` | MDX aside (`note` or `caution`). |
| `PullQuote` | Quotation inside a post. Not a full band. |
| `ServiceList` | A short list of different jobs. |
| `SplitBand` | One image and one point. `flip` swaps sides on wide screens. |
| `ProofRow` | Approved figures only. Omit when you have none. |
| `QuoteBand` | One approved quotation as a band. Omit when you have none. |
| `FaqList` | Questions a reader would actually ask. |
| `CtaBand` | One closing action. |

Read `references/design-brief.md` first, then `references/design-quality.md`, before the preview push.
