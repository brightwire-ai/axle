# Visual self-review

Do this before anyone is told the preview is ready, and before requesting publish. A `fail` or an open row blocks both.

## Screenshots

Raster: `GET /api/tenants/<slug>/site-render?env=dev&path=<route>&width=1280`, then width `390`, for each changed route. The text result names `imageFile`. Call `view_image` on it when this turn cannot see the pixels.

Playwright, Puppeteer, and a local Astro server are not available. Do not add `package.json`. The `browser` tool is a fallback only on this seat, and only on this spoke's dev host: resize to 1280 and 390, then screenshot. A DOM snapshot is not a screenshot.

A site-render 403 whose body lists `runners/reviews/requests` and omits `site-render` means the route is not forwarded. Say so. Leave the visual rows open. Do not request publish.

## File checks

`references/visual-review/score_preview.py` checks the tree you are about to push. It does not take screenshots.

```
python3 <this-skill>/references/visual-review/score_preview.py <site-dir>
```

Seats that deny `exec` cannot run it. They apply the same checks by reading the files:

- No `placeholder:` line, no lorem, no `example.com`.
- `hero` is an object or omitted, never a boolean.
- No hex in site CSS or component markup. Color is `var(--ax-*)` or `var(--brand-*)`.
- No "Welcome to", "Unlock", "Elevate your", "Your partner in", or "In today's".
- No icon named `bolt`, `chart`, `lock`, or `hub`.
- Every `img` has an `alt`.
- If `site/pages` or `site/components` has `.astro`, the homepage imports `@kit/components/sections/` or `components/sections/`. A hand-written `hero`, `cards`, or `feature-grid` class without that import fails.
- If there is no `.astro`, this is the content-only floor. Say so. The kit is not required.

After the rasters, score the rows. With python3:

```
python3 score_preview.py <site-dir> --scores review.json --require-visual
```

`review.json` maps each id to `pass` or `fail`. A missing id stays open, and `--require-visual` fails on an open row. Without python3, write the same eight lines in the hand-off.

## Rubric

Score from the 1280 and 390 rasters.

| Id | Pass |
|---|---|
| distinctive | Not a generic AI template and not the kit gradient plus icon cards. The headline is this organization's. Patterns used are named. |
| rhythm | Display, then bands. Body about 42–62ch. Band space is the band token, tighter below 800px. No equal filled cards. |
| actions | One `h1`. Primary action visible at 1280 and at 390. |
| mobile | At 390 the page stacks and nothing scrolls sideways. |
| imagery | Alt text and a reserved ratio, or a type-led hero on purpose. No stock cliché the brief did not ask for. |
| contrast | Accent is not small text on a light field. Dark-band text is light. |
| motion | No carousel, marquee, autoplay, or entrance from opacity 0. |
| chrome | One header. Kit chrome visible. Nav and footer filled. |

A `fail` is `## REVIEW changes`. Fix, push, and score the new rasters. Two unsuccessful rounds escalate.
