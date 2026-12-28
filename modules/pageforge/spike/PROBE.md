# PageForge 2.0 phase 1a.1 — compiler/font/metadata probe

| Field | Value |
|---|---|
| Date | 2026-11-10 |
| Card | C01, PageForge 2.0 board (1905221677369787872) |
| Spec | [PageForge 2.0 PRD](../../../docs/prd/pageforge-2-prd.md) section 4.4 (first spike task and risks) |
| Run host | Mac Studio hub-admin workspace (runner sandbox has no network, so this probe ran locally; runner 2457d829 timed out on the same brief) |

## Pinned toolchain

| Tool | Version | Source | Note |
|---|---|---|---|
| Typst | 0.15.1 | Homebrew bottle `typst 0.15.1` (arm64) | CI must pin the matching release artifact from typst/typst and record its hash at workflow setup; the brew bottle is this probe's provenance, not the CI pin |
| D2 | 0.9.0 | Homebrew bottle `d2 0.9.0` (arm64) | Same CI-pin note |
| poppler (pdffonts/pdfinfo) | 26.02.0 | Homebrew bottle | Same CI-pin note |

## Font artifacts (committed under `fonts/`)

Source of record: `aaronbell/manrope` at commit `6f81ebecdf65e4463b798cc07b16a4f8d5216917` — the upstream the Google Fonts repo's own `ofl/manrope/upstream_info.md` names. License: SIL OFL 1.1 (`fonts/OFL.txt`, sha256 `e01b637272e0cbdfb240184dd98ea5cc671556d9894dae2668d92ab2c906787c`).

| File | SHA-256 |
|---|---|
| `fonts/manrope-regular.ttf` | `2d9a9960fd191a7f1d9060768818074dd2b76ba84a64a35efd2c22bf39030903` |
| `fonts/manrope-semibold.ttf` | `e80a2c37e47ec09bff5a9960257bf9001e87d5fb7bf35719ef4958763a0c70ac` |
| `fonts/manrope-bold.ttf` | `2da33eb378d59e6314ed7afdfa837cdcb60e41ac8b1f5d3c4909471b95fcf7d9` |

These are the upstream's own static TTF instances, not locally instanced or synthesized.

## RETURNED DECISION (Casey): Manrope has no italic

The Manrope family ships upright styles only — the upstream repo at the pinned commit has no italic source or binary, and the Google Fonts variable font has a single `wght` axis. Per PRD 4.4 this style is **stopped and returned**, not synthesized or substituted. Options: (a) drop italic from the collateral brand kit v2 (emphasis via SemiBold), or (b) name a licensed companion italic face as a separate decision. Until decided, templates must not request an italic, and the D2 italic fallback below is a brand-check `fail` for customer pieces.

## Metadata round-trip (verified on the pinned compiler)

`probe/probe-sample.typ` declares two labeled `#metadata(...)` regions. Both extraction paths returned the full region dicts byte-identically (`probe/query-all.json`):

- `typst query --font-path . probe-sample.typ "metadata" --field value` — works but **deprecated in 0.15.1** (compiler prints a deprecation warning).
- `typst eval 'query(metadata).map(it => it.value)' --in probe-sample.typ` — the supported path; PRD 4.4's "`eval` if supported" question is answered **yes**. The checker should use `typst eval`.

## Embedding proof

`typst compile --font-path . probe-sample.typ` then `pdffonts` (`probe/pdffonts.txt`): all three faces report `emb yes` as CID TrueType (`Manrope-Regular`, `Manrope-SemiBold`, `Manrope-Bold`). `pdfinfo` returns page count and page size, so the `pages` check row has its tool. `--font-path` was not taken as proof; `pdffonts` is the proof, per the PRD.

## D2 with brand TTFs

`d2 --font-regular/--font-semibold/--font-bold <ttf>` accepted the Manrope statics (`probe/probe.d2`) and compiled successfully; the SVG uses embedded font families. Two confirmations for the checker design:

- The output SVG contains `<marker>` arrowhead references — PRD 5.2 step 4's **marker bake step is required**, as specified.
- D2 emits an italic font slot that falls back (Source Sans) since no italic was supplied — consistent with the returned decision above; the brand check must fail a customer render that exercises it.

## Risks and follow-ups

- CI determinism (three identical PDF SHA-256 renders, fixed timestamps) is C08 scope, not proven here; this probe proves tool and font viability only.
- The runner sandbox cannot download tools or fonts (no network). Either pre-bake the pinned toolchain into the runner image, or keep toolchain-touching spike steps on the hub-admin host. Recorded on the C01 card.
