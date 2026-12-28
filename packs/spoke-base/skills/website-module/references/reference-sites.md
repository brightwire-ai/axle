# Reference sites

Patterns, not files to copy. Do not copy markup, palettes, illustrations, fonts, or decorative art. A spoke brief may name other sites the owner likes. If that slot is still `placeholder:` or `TODO`, use at most two patterns that match the personality on file, and name them in the hand-off. Do not blend all six into one page.

## Starlight

<https://github.com/withastro/starlight> (MIT). Content column `45rem`, system type scale `0.75rem`–`4rem`, body line-height `1.75`, asides with a start border. Hover and color only. Take the measure, the scale, and the aside. Leave the docs sidebar unless the brief is documentation. Do not copy the accent scale.

## Astro Paper

<https://github.com/satnaing/astro-paper> (MIT). `max-w-app` is `max-w-3xl` (`48rem`), centered, `px-4`. One app face. Headings share the foreground. `h3` is italic. Links are dashed underlines with an offset, not a second body color. Images are bordered and centered. Figcaptions are quieter. A zoomable image keeps a dashed focus outline. Accent is selection, markers, and one hover. Take the measure and the single accent. Leave the theme hexes. Our color stays `var(--brand-*)`.

## Accessible Astro Starter

<https://github.com/incluud/accessible-astro-starter> (MIT). Utopia type `16px` at `320px` to `18px` at `1240px`, measure `70ch`, headings `text-wrap: balance`, local woff2 not a CDN. Content stacks, then two columns from `md`. Take the split, not its large margin; our bands stay `--space-4xl` (`8rem`), `--space-2xl` below `800px`. Take landmarks, the skip link, and the quote border. A local font only when the brief names a fetched file. Leave the demo palette and the icon font.

## Cactus

<https://github.com/chrismwilliams/astro-theme-cactus> (MIT). One column, `max-w-3xl`, `px-4` (`sm:px-8`), `pt-16`, skip link. One family at `text-sm`. Type-led, not a card grid. Admonition: `2px` border-inline-start, `1rem` padding. A few color tokens, not a new palette per band. Motion is `scroll-smooth` only. Take this when there is no approved photograph. Leave the mono face unless the type pairing says so.

## Sendit

<https://github.com/CloudCannon/sendit-astro-template> (MIT). Split hero: copy `max-w-2xl`, actions in a row, image drops below on small screens. One image is `object-cover`, rounded, capped near `600px` tall, `fetchpriority="high"` on the first. Take statement vs split, one reserved-ratio photograph, a copy column near `42rem`. Leave the masks, the multiply tint, the `1500px` canvas, and the absolute shapes.

## Brutal

<https://github.com/ElianCodes/brutal> (MIT). Two contrast roles and a local font. Structure is type size and hard edges, not soft shadow. Take the lesson that two roles and a display face can be distinctive. Leave the neobrutal skin, the custom scrollbar, and the black/white inversion unless the brief's mood asks for that.

## Where a pattern lands

| Pattern | Component |
|---|---|
| Type-led first screen | `PageHero` `variant="statement"` |
| Split hero | `PageHero` `variant="split"` |
| Dark field, light type | `PageHero` `variant="band"` or `CtaBand` |
| Inner page | `PageHero` `variant="compact"` |
| Unequal features, not icon cards | `FeatureBand` (`wide` on one lead) |
| One image and one result | `CaseStudy` or `SplitBand` |
| Up to three quotations | `TestimonialRow` |
| Aside in prose | `Callout` |
| Quotation in a post | `PullQuote` |
