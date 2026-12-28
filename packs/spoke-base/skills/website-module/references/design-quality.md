# Design quality

Apply this checklist before `site_preview_push`; the visual seat repeats it on the 1280 and 390
rasters. Failure blocks the push; a raster miss is `## REVIEW changes`. SKILL.md owns publish,
approval, design-brief discovery and CODEOWNERS rules.

## Brief and ambition

Follow the spoke brief and brand kit for claims, names, palette, type, spacing and logo.
`references/design-brief.template.md` lists the input slots. Ask the brand owner for missing
`placeholder:` values; never invent them. Without a brief, use only approved repo content and
verified `brand_profile_get` or workspace `BRAND.md` facts. An empty kit means the platform neutral
palette. Report absent brief, reference sites and brand inputs in the hand-off.

Aim for design-firm quality, distinctive to this organization. Sophisticated long-form MDX,
editorial pages and campaigns are in scope. The optional section kit supplies parts, not a recipe.

## Reject generic templates

Reject these before pushing, or request changes when found on the rasters:

- Kit gradient hero plus icon-card homepage when `.astro` overrides are allowed; centered stacks
  of equal weight without display or measure; three or more identical generic-icon cards
  (`bolt`, `chart`, `lock`, `hub`) with interchangeable sentences.
- Interchangeable headlines: “Welcome to…”, “Unlock”, “In today's…”, “Elevate your…”, “Your partner in…”.
- Lorem, bracket placeholders, `example.com`, invented metrics, quotations, credentials or clients.
- Cards inside cards, equal-box mosaics or repeated dark bands without a brief reason; using the
  example `references/templates/home.mdx.example` order without a reason for each band.
- Stock clichés (handshake, skyline, fake laptop team, gavel) unless requested by the brief.
- Sliders, logo tickers, marquees, chat widgets or entrances from `opacity: 0`.
- Accent paragraphs on light fields, a second palette or hex component colors.
- A second header, or empty `site.yaml` nav used to hide the kit header.

## Craft

Use the platform scale; the brief chooses emphasis.

| Role | Token / requirement |
|---|---|
| Display | `--text-display`, weight 800, `--lh-tight` |
| Section title | `--text-h2` |
| Body | `--text-body`, `--lh-relaxed`, measure 42–62ch |
| Caption / kicker | `--text-caption`; uppercase only short kickers, `--ls-wider` |
| Space | `--space-md` inside blocks; `--space-2xl` after titles; `--space-4xl` between major bands (`--space-2xl` below 800px) |
| Width | `--container-max` bands; `--container-narrow` quotes / close |
| Photo radius | `--radius-lg` unless the brief asks otherwise |

- Colors: only `var(--brand-*)`; the build generates `brand.css` from the brand kit. Empty means
  neutral fallback, never a reason to invent hex colors. `--brand-accent` is for hairlines and
  primary buttons, not body text or large headings on light fields (accent on white fails
  contrast). Usually one accent moment per viewport; repeat only for a brief reason.
- Dark bands: explicitly override the kit's global `h1`–`h4` `--brand-primary` with
  `--brand-white` or `--brand-on-dark`, including headings.
- Type: `--font-sans` (system UI). No extra family, CDN or font file unless the brand owner asks
  and the approved kit names a file fetched into `site/media/`. Use `text-wrap: balance` on
  display, `pretty` on ledes; no all-caps paragraphs or required text below `--text-caption`.
- Images: fetch into `site/media/`, never hotlink (public https or authenticated SharePoint item
  fetch per content-edit.md). Descriptive `alt`, decorative `alt=""`; photographs need `width`,
  `height`, and `aspect-ratio` to reserve space. Use one strong picture or a deliberate type-led
  hero instead of clichés. Logos use SVG marks, never screenshots. Multi-megabyte originals
  fail the performance bar.
- Chrome: nav follows visitor tasks, not internal labels; four to six items is typical, not a
  quota. Use a real logo under `site/media/` or omit it for the kit wordmark; broken paths fail.
  Footer needs at least one column and `footer.legal` when an approved brand line exists.

Example navigation, not a required menu:

```yaml
nav:
  - { label: Work, href: /work/ }
  - { label: About, href: /about/ }
  - { label: Notes, href: /blog/ }
  - { label: Contact, href: /contact/ }
```

Every href must resolve. Before ready, site-review `checks.internalLinks.broken` and
`checks.assets.missing` are empty. Dev stays noindex; do not chase its SEO score.

## Motion, accessibility and performance

CSS only for state (hover/focus); kit color transitions are about 150ms. Content stays visible
without animation. No packages, GSAP, Lenis, carousels, marquees, autoplay, opacity-zero entrances
or video. `site/media/` accepts images, fonts, PDF and SVG. With page CSS,
`prefers-reduced-motion: reduce` must disable remaining transitions and kit smooth scrolling.
Do not fork `BaseLayout` to mount `ClientRouter`: it has no head slot; cross-page view transitions
belong in the kit.

Target WCAG 2.2 AA:

- One `h1`, no skipped heading levels. No accent small text on light fields or muted-on-muted body.
- Visible focus; never `outline: none`. Keep the `BaseLayout` skip link and keyboard-operable
  header; do not cover it with your own fixed bar.
- Real buttons and summaries, not clickable divs. Links stand alone (“Read the offer”, not
  “click here”).
- At 390px, stack content, wrap the primary action and prevent sideways scroll. Inspect site-render
  at 1280 and 390, not DOM dumps.

Never claim an unrun Lighthouse score; this seat usually has site-render only. The page must be
capable of Performance ≥90 (no third-party scripts/fonts, no video, sized images, empty
`consoleErrors`), Accessibility ≥95 aiming for 100, and Best practices ≥95 (https, no mixed content).
Dev SEO warnings for noindex are expected; title, description, one `h1` and canonical remain
required. `BaseLayout` writes the metadata.

## Optional section kit and document identity

Only with the SKILL.md CODEOWNERS authorization, adapt `references/components/sections/`.
Read its README before copying: it defines component usage, MDX/Astro imports and builder staging.
Name one or two grid/type/spacing/MDX/motion/image patterns from `references/reference-sites.md`.
The brief overrides `tokens.css` color, type pairing, spacing, radius and shadow; tokens alias
`var(--brand-*)` and the kit scale, never hex.

Use `references/templates/home.mdx.example` bands only when approved content supports them;
write different sections for different structures. `index.astro` may replace the kit homepage;
`404.astro` and `blog/index.astro` are the only other replaceable kit pages. Never `index.mdx` or
same-slug `.astro` and `.mdx` (e.g. `about.astro` plus `about.mdx` fails).

Use `@kit/layouts/BaseLayout.astro`: it emits robots, canonical, `axle-site-target`, skip link
and dev bar. Preserve this document identity; do not reimplement the document.
`references/templates/section-page.astro.example` is optional for inner landings. Long explanations
can stay in `Prose` as short paragraphs and real `h2`s, without card mosaics. Contact uses `mailto:`
or `tel:`: no form handler, scripts, widgets or third-party endpoints.

Without CODEOWNERS lines, never copy the section kit into MDX; `Prose` squeezes it. Use the
content-only floor and disclose that a designed marketing page needs the override.

## Checklist before `site_preview_push`

Author checks all requirements above before pushing; visual seat repeats on both rasters.

- [ ] Brief read or absence disclosed; no invented claims/placeholders; reference patterns named.
- [ ] Distinctive design-firm quality, no generic-template tells; craft, motion and accessibility pass.
- [ ] CODEOWNERS decided the path; custom homepage renders outside `Prose`; sections follow the brief.
- [ ] Brand tokens only, contrast passes; one `h1`, visible primary action at both widths, no overflow.
- [ ] Nav/footer filled, one header, visible kit chrome; `hero` object or omitted, never boolean.
- [ ] Alt text and reserved photo ratio, or intentional type-led hero; no prohibited motion/font/form script.
- [ ] After build, broken internal links, missing assets and `consoleErrors` empty; no `failed`;
  `source.sha` matches preview sha. `references/visual-review.md` and both rasters pass before ready.

## Content-only floor

When `.astro` is refused, use kit content: an object `hero` with an organization-specific outcome
title, audience subtitle and real action paths (no “Welcome to”). `features` express distinct jobs
or are omitted; never repeat icons to fill space. MDX is writing, not a card mosaic. Fill nav and
footer, verify logo paths and prose-image alt text. Disclose the kit document layout and need for
CODEOWNERS override for a designed marketing page.

Blog/newsletter templates apply either way: set `description`, use `heroImage` only with a real
picture, never import newsletter section kits. `draft: true` and future dates stay off until due.

## Diagrams

For a system, process or relationship, use the default in [diagrams/style-guide.md](diagrams/style-guide.md). Review topology, truthful labels, brand gradients/glow, CSS-only bounded entrance and a single ambient motif. Check mobile label legibility and reduced-motion finished state. Clip-art, cramped labels and raster diagrams fail.
