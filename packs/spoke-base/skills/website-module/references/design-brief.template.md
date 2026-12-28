# Design brief

`website-module` reads `references/design-brief.md` first. Copy this file there when the brand owner is filling the slots. A tenant pack overlays that path. Do not invent the owner's answers. A line that starts with `placeholder:` is not a brand fact. Do not publish it.

## Personality

placeholder: mood in the owner's words. Do not add a voice they did not use.

## Audience

placeholder: who the public site is for, in the owner's words.

## Reference sites the owner likes

placeholder: sites the owner named, and what to take from each. Do not pick sites for them. `references/reference-sites.md` is a pattern library, not this spoke's taste.

## Do

- Follow only what the owner supplied.
- Use approved claims, names, and images.
- Assemble the section kit when `.astro` is allowed, and name the reference pattern for each band.

## Don't

- Do not look like a typical AI site builder.
- Do not invent claims, clients, metrics, or a tagline.
- Do not fill every kit component because it exists.

## Palette

placeholder: colors the owner named. Prefer the brand kit (`var(--brand-*)`). Map a supplied palette onto `--ax-color-ink`, `--ax-color-kicker`, `--ax-color-muted`, `--ax-color-accent`, `--ax-color-band`, and `--ax-color-on-dark` in the copied `tokens.css`. Do not type a hex the owner did not supply.

## Type pairing

placeholder: display family and text family. Default is the kit system face for both (`--ax-font-display`, `--ax-font-text`). Another family only when the owner asked and the files are in `site/media`. No CDN.

## Spacing, radius, shadow

placeholder: leave the kit scale unless the owner asks. Overrides: `--ax-space-block`, `--ax-space-stack`, `--ax-space-band`, `--ax-radius-media`, `--ax-radius-control`, `--ax-shadow-raise`.

## Still open

placeholder: logo, page list, and anything else unstated.
