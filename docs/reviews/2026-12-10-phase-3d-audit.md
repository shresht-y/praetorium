# Task 3d audit: the Synapse palette, presets, type and mark

Date: 2026-12-10. Scope: issue #43's changes on `phase-3-hub-ui`, uncommitted on top of `3da1854` (Task 3c):
- the theme module `ui/src/theme/` (`color.ts`, `presets.ts`, `derive.ts`, `readability.ts`, `css.ts`, `apply.ts`,
  `theme.test.ts`), `ui/scripts/write-tokens.ts` and the `tokens` npm script;
- the styles: `ui/src/styles/tokens.css` (the derived block, three `@font-face`, `--font-display`), `base.css`,
  `shell.css`; `ui/src/main.tsx`;
- the mark: `components/Mark.tsx`, `Mark.test.tsx`, `Rail.tsx`, `SignIn.tsx`, `ui/public/favicon.svg`;
- housekeeping: `screens.ts`, `ActivityScreen.tsx`, `AgentsScreen.tsx`, `NoteDialog.tsx`;
- tests: `ui/src/units.test.ts` (drift, no colors by hand, fonts, old purple), `ui/e2e/smoke.spec.ts` (the preset
  test);
- `ui/package.json` and `package-lock.json` (three `@fontsource-variable` fonts), `PLAN.md` ("UI design" › Look),
  `docs/design/concept/README.md`, and the rebuilt `src/praetorium/ui_dist/`.

Every `file:line` refers to the working tree as reviewed.

**Method.**
- I read issue #42 (the idea and the preset table), issue #43 (the approved plan, the five increment reports, the
  live check comment), the live check report (`local/task3d/report/report.md` and its readability evidence), every
  changed source file, and the parts of `shell.css`, `renderer.ts`, `overlay.ts`, `GraphScreen.tsx`, `profiles.ts` and
  `server.py` that use the tokens.
- I checked the OKLab matrices and the sRGB transfer functions against Björn Ottosson's published reference code,
  coefficient by coefficient, and the WCAG luminance and contrast formulas against WCAG 2.2.
- Probes ran under Node 24 (type stripping) from a scratch folder outside the repo, importing this tree's
  `ui/src/theme/*.ts` read-only:
  - hex → OKLCH → hex on a grid of 636,056 sRGB colors (every third value per channel);
  - for each preset, contrast and distance on the pairs the stylesheets and the graph actually draw, beyond the 53
    checked (M2, M3), and the distance from every derived token to the old palette's purples (M1);
  - a sweep of 20,000 plausible dark custom themes (seeded, repeatable): ground at OKLCH L 0.08–0.30 and chroma up to
    0.04, text at L 0.85–0.98, accent at L 0.60–0.92 and chroma 0.05–0.25, the three presence colors at L 0.60–0.90
    and chroma 0.08–0.22, all hues. I counted which checks fail and, among the themes that pass all 53, which drawn
    pairs fall below the thresholds the module already uses (M2, M3, M4);
  - a light seed set (white ground, near-black text, darker accent and presence colors) (L1);
  - the bundled `.woff2` files, decompressed (WOFF2 table directory, then Brotli), for the copyright and licence
    records in their `name` tables.
- A fresh `vite build` into the scratch folder is byte-identical to the `ui_dist` in the tree (`diff -r`), so the
  committed build is what this source makes.
- `npx vitest run src/theme src/units.test.ts src/components/Mark.test.tsx`: 38 passed. `npm run typecheck`: clean.
  I did not rerun the full `npm run check` or the Python gate; increment 5 reports both green, and nothing in this
  audit depends on them.
- I changed nothing in the repository but this file.

**Summary.** 10 findings: **0 high, 4 medium, 6 low**.
- The color math is right: the matrices match Ottosson's to the last digit, the round trip is exact for every color
  of the grid, gamut mapping keeps lightness and hue as it says, and contrast is WCAG 2's. The drift guard between
  `tokens.css` and the derivation is real (it compares the whole block, comments included), and `?theme=` is applied
  before the first render through the CSSOM, which the CSP allows.
- The three presets pass all 53 checks, and the test runs them on every preset. But the checks are narrower than the
  module's own promise that Task 3l "will refuse to save a theme that fails them":
  - several pairs the UI draws are not checked (faint text on a panel, secondary text on a selected row, the accent
    as text on a selected chip, rings on a selected row) (M2);
  - the presence colors are never checked against each other or the accent, so two states can share a color and pass
    (M3);
  - in the other direction, 78% of plausible custom themes fail *only* on the derived color groups, which a person
    choosing seeds can't move (M4).
- The acceptance criterion "no color from the old palette remains" fails narrowly: initials badge 6 is the old
  purple accent to within about one just-noticeable step in every preset, and the guard test compares only literal
  hex strings (M1).
- The fonts are OFL, carry their copyright line and the licence's address in each file, stay well under the size cap, and only the
  preset's own face is fetched. The mark is named in the rail and hidden on the sign-in card, as it should be.

**Verdict: ready for the owner's review once M1 is decided.** M1 is the only finding against this task's own
acceptance criteria; it is a one-line change to the badge spread (or a sentence from the owner that a lavender badge
is fine). M2–M4 don't affect the three shipped presets, which pass every pair I measured, but they decide whether
`checkReadability` can be the gate Task 3l relies on. I'd fix M2 and M3 now (they are additions to one function and
its test) and either fix M4 now or carry it into 3l's plan explicitly. The Lows can be fixed or go to the Backlog.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **OKLab.** `color.ts:40-58`: both forward matrices (linear sRGB → LMS, LMS′ → Lab) and both inverses match
  Ottosson's reference coefficients exactly. `toLinear`/`toGamma` (`:34-35`) are the sRGB transfer functions; `toGamma` never raises a
  negative to a fractional power (negatives take the linear branch), so an out-of-gamut channel stays finite and
  `inGamut` sees it. Probe: all 636,056 grid colors round-trip to the same hex.
- **Gamut mapping** (`color.ts:78-90`): lightness is clamped to 0…1 and chroma is bisected at a fixed L and h,
  24 steps (chroma resolution below 1e-7), keeping the in-gamut side. That is the constant-lightness chroma reduction
  CSS Color 4 describes, without its just-noticeable-difference shortcut, which only matters for colors far outside
  the gamut; here every seed is a hex color and only the fixed groups, badges and status colors are built from
  OKLCH.
- **WCAG** (`color.ts:93-102`): relative luminance with the 0.2126/0.7152/0.0722 weights and `(L1 + 0.05) / (L2 +
  0.05)`. The linearisation threshold is 0.04045 (IEC 61966-2-1) rather than WCAG 2.0's 0.03928; WCAG 2.2's
  understanding notes say either, and the difference is below 1e-4 in luminance. The checks run on the hex tokens the
  page uses, after rounding, so a check can't pass on a value the screen never shows.
- **The drift guard** (`units.test.ts:81-83`): `replaceColorBlock(tokens.css, deriveTokens(Synapse))` must equal the
  file, so any change to a Synapse seed, the derivation, a section comment or the token order fails until
  `npm run tokens` is run. `replaceColorBlock` refuses missing, doubled or reversed markers (`css.ts:60-62`), and the
  "no color outside the block" test (`units.test.ts:85-88`) keeps hex, `rgb()`, `hsl()` and `oklch()` out of the rest
  of `tokens.css`. `--font-display` is pinned to `displayFont(Synapse)` (`:90-94`). `write-tokens.ts` writes only
  when the result differs.
- **`?theme=`** (`apply.ts:9-12`, `main.tsx:10`): `URLSearchParams` decoding, trimmed and lower-cased, matched with
  `find` against the three ids, so `__proto__`, an empty value or a display name fall back to Synapse (unit-tested).
  It runs at module evaluation, after the CSS imports and before `createRoot`, so the renderer's one read of the
  tokens at start sees the preset. Tokens go in through `style.setProperty`, a CSSOM call that CSP doesn't govern;
  the engine's `UI_CSP` (`server.py:131-135`) also allows `'unsafe-inline'` styles and `font-src 'self'`, and the
  fonts are served from `/app/assets/`. The browser test (`smoke.spec.ts:581-636`) proves the ground, a ring drawn in
  the preset's reading color, and the heading face loaded; the live check saw no CSP errors in any preset.
- **What a preset changes.** Every color the stylesheets use comes from the 44 derived tokens (the "colors are only
  written in tokens.css" test), the graph reads its colors from them at start (`renderer.ts:34-48`), and badges and
  walk pulses resolve `var(--color-badge-N)` through `getComputedStyle` (`overlay.ts:42-46`), so inline tokens on
  `<html>` reach the canvas too.
- **Fonts.** `@fontsource-variable/space-grotesk`, `fraunces` and `ibm-plex-sans` 5.3.1 are `OFL-1.1` in the lockfile,
  which the licence check allows for shipped packages. Each bundled `.woff2` carries its copyright line and the OFL
  URL in its `name` table (decompressed and read), which meets OFL condition 2 through the font's own metadata, as
  Inter and JetBrains Mono already did. The files are fontsource's, unchanged, so IBM Plex's reserved font name
  "Plex" isn't an issue for this repo. Sizes: 22.3, 36.6 and 45.7 KB; `ui_dist` is 1485 KB of the 4096 KB cap. The
  browser test checks that Synapse doesn't fetch Fraunces.
- **The mark** (`Mark.tsx`): with a label it is `role="img"` with `aria-label` (the rail, where it is the only name
  of the product); without, `aria-hidden` (the sign-in card, next to an `h1` that says "Praetorium"), which avoids a
  double announcement. It isn't focusable. The favicon draws the same shapes
  (unit-tested). As a logo it is exempt from WCAG 1.4.11, but its strokes are the text color and its cell body the
  accent, both well over 3:1 on the rail in all three presets (12.2, 8.5 and 15.9 for the accent).
- **Heading fonts.** `h1` and `h2` take `--font-display` (`base.css:33-36`); `.panel-title` (also an `h2`) is put back
  to the UI font (`shell.css:266`), as increment 4 says.
- **Housekeeping.** The task letters in `screens.ts`, the three components and the concept README match `PLAN.md`'s
  renumbered list. No personal paths, names or vault content in the diff or the new files.

---

## Medium

### M1. Initials badge 6 is the old purple accent in every preset. CONFIRMED (probe)
`ui/src/theme/derive.ts:33`, `:79`, `ui/src/units.test.ts:96-108`; acceptance criterion of #43 ("no color from the
old palette remains") and #42 ("no purple remains from the old palette").

The badges are spread round the hue circle at L 0.80, chroma 0.10 (`BADGE`), eight hues 45° apart, turned away from
the accent and the presence colors. One of the eight always lands near hue 290°, where the old accent `#b9a3f5`
(L 0.77, C 0.12, h 296) sits. Measured, as OKLab distance from the old accent (0.02 is about one just-noticeable
step):

| Preset | `--color-badge-6` | hue | distance to `#b9a3f5` |
|---|---|---|---|
| Synapse | `#b9b4fb` | 287° | 0.026 |
| Grey Matter | `#c4b0f7` | 297° | 0.022 |
| Brainbow | `#cbaef3` | 303° | 0.024 |

So one in eight agents without a profile color (`profiles.ts:52-58`, by a hash of the name) gets the old lavender
for its initials badge, and the same color for its walk pulses on the graph (`GraphScreen.tsx:349`). The old-purple
test passes because it looks for the literal hex strings of the old accent and its shades, and a derived color can
come within a step of them without matching. (Grey Matter's waiting seed, `#a9b8ff`, is 0.044 from the old accent
too, but that is the owner's seed from #42, so not a finding.)

Not High: it is one categorical color among eight, not the palette's identity, and nobody would read the hub as
Obsidian from it. But the criterion is written as an absolute and the guard can't see it.

**Fix.**
- In `spreadColors`, add the old accent to what badges and groups avoid (`marked` plus a fixed
  `RETIRED = ["#b9a3f5"]`), or exclude a hue band around 296° for categorical colors; or the owner decides that a
  lavender badge is fine and the criterion is narrowed to "the old accent and its shades".
- Make the guard perceptual: for every preset, every derived token stays at least 0.05 (OKLab) from each old purple
  (accent, hover, link, focus, selected row). Keep the literal-string test for the sources.

### M2. Pairs the UI draws are not checked, so a custom theme can pass with unreadable text. CONFIRMED (probe)
`ui/src/theme/readability.ts:36-63`; the pairs in `ui/src/styles/shell.css:152-154`, `:255-273`, `:1039-1043`,
`:1173-1178`, `:1208-1211`, `:1256-1259`, `:1278-1280`, `ui/src/graph/renderer.ts:137`.

`checkReadability` checks text and secondary text on the ground and on a raised surface, text on a selected row,
faint text on the ground and the rail, and so on (53 checks). The stylesheets put these tokens on other
backgrounds too, with the same meaning and the same thresholds the module already uses:

| Pair the UI draws | Where | Threshold | Synapse | Grey Matter | Brainbow |
|---|---|---|---|---|---|
| faint text on a raised surface | `.panel-empty` in a `.panel`; the note dialog's path and fact labels | 3 | 3.50 | 3.50 | 3.46 |
| secondary text on a selected row | `.active-note[aria-pressed]` › `.active-note-agents` | 4.5 | 5.92 | 5.95 | 6.25 |
| secondary text on a hovered row | `.active-note:hover`; sigma's hover label on `--color-graph-backdrop` | 4.5 | 6.75 | 6.40 | 7.15 |
| the accent as text on a selected chip | `.graph-chip[aria-pressed]` | 4.5 | 9.06 | 6.48 | 12.43 |
| the accent as text on the ground | `.crumb-current` | 4.5 | 11.80 | 8.18 | 15.57 |
| a presence ring on a selected row (lowest of the three) | `.active-note-ring` in a pressed `.active-note` | 3 | 5.53 | 7.82 | 5.36 |
| graph nodes on the ground | every note without a group | 3 | 3.46 | 3.50 | 3.31 |
| the focus outline on the ground (WCAG 1.4.11) | `:focus-visible`, `base.css:49` | 3 | 14.0 | 11.3 | 16.8 |

The presets all pass, some by a thin margin (faint text on a panel at 3.46–3.50). For custom themes they don't:
of the 3,061 sweep themes that pass all 53 checks, **1,847 (60%) fail at least one of these pairs**. Examples: faint
text on a panel at 2.91 and secondary text on a selected row at 3.97 (ground `#0f1d1e`, text `#cfd0c8`); the accent
as crumb text at 4.24 (ground `#1b1b1c`, accent `#8168f0`), and on a selected chip at 3.52; a ring on a selected row
at 2.40 (ground `#192e39`, editing `#ed3b55`, which is 3.59:1 on the ground). In each, `readabilityFailures` returns `[]`.

This doesn't touch the shipped presets, but the module's header says Task 3l "will refuse to save a theme that fails
them", so these checks are the contract 3l builds on, and the issue asks for "readability checks, enforced in code".

**Fix.** Add the pairs above to `checkReadability`, named as the others are ("faint text on a raised surface",
"secondary text on a selected row", "the accent as text on a selected row", "the accent on the ground", "presence
colors on a selected row", "graph nodes on the ground", "the focus outline on the ground"). Then a test that ties
the list to the stylesheet, so a new pair can't be added silently: for example a table in `readability.ts` of
(foreground token, background token) that `units.test.ts` checks against the `color`/`background` pairs it can find
in `shell.css` rules, or at least a comment there naming the rule each check stands for.

### M3. The presence colors are never checked against each other or the accent. CONFIRMED (probe)
`ui/src/theme/readability.ts:48-50`, `:57-63`; `docs/events.md` ("Presence"); the 3c audit's L7.

Each presence color is checked against the ground (3:1), and each color group is kept 0.1 (OKLab) from the presence
colors and the accent. Nothing checks reading against editing against waiting, or any of them against the accent
(the picked note's halo, drawn next to rings), or the initials badges against the presence colors (a walk pulse is
drawn in the agent's badge color, `GraphScreen.tsx:349`). Reading and editing rings differ only by color (the 3c
audit's L7), so a theme with two similar presence colors makes two states indistinguishable and still passes.

- Sweep: of the 3,061 themes that pass all 53 checks, 1,124 have two presence colors closer than 0.1 and 313 closer
  than 0.05 (reading `#fda87a` and editing `#f6b799`, 0.042 apart, passes); 274 have the accent within 0.05 of a
  presence color. 1,311 (43%) have one or the other.
- The presets: the closest presence pair is Grey Matter's reading and waiting, 0.135, so they're fine. Badges come as
  close as 0.039 to a presence color (Grey Matter's badge 3, `#7fd2aa`, and its reading mint `#8fd3c2`), the M1
  kind of near-miss in another place.

**Fix.** Add "reading apart from editing", "reading apart from waiting", "editing apart from waiting" and each
presence color apart from the accent, at `GROUP_SEPARATION` (or a stricter value, say 0.15, since these carry the
graph's main meaning), and add the badges to what `spreadColors` keeps them from with a check at the same distance.
A failing test: Synapse with `editing` set to `mix(reading, "#ffffff", 0.05)` must fail "reading apart from
editing".

### M4. Most plausible custom themes fail only on the derived color groups, which their seeds don't control. CONFIRMED (probe)
`ui/src/theme/derive.ts:32`, `:46-60`, `:78`; `ui/src/theme/readability.ts:57-63`.

The six graph groups are fixed at OKLCH L 0.66, chroma 0.10, and only their rotation is searched (60 whole-degree
turns) to keep them 0.1 away from the accent and the three presence colors. With four colors to avoid and groups
60° apart, any presence color or accent near L 0.66 and chroma 0.1 leaves no rotation that clears 0.1. The checks
then fail on tokens the theme's author never chose.

Sweep of 20,000 plausible dark themes: 16,939 fail at least one check, and **15,530 (78%) fail only on "color group N
apart from …"**; every other check passes. Synapse itself clears by 0.118 (increment 1 notes the first try, groups
at badge lightness, failed at 0.05). In Task 3l, where "a custom theme that fails can't be saved" (#42), most people
editing a seed would be refused with a message about group colors they can't see in the builder, and the only way
out is moving a presence color or the accent away from L 0.66.

Not a problem for this task's presets; it is the derivation's design, which 3l inherits. Raising it now because the
fix changes `tokens.css`'s groups, which is cheaper before more screens are built in them.

**Fix.** Make the derivation guarantee what it can, so the checks only fail on what the author chose:
- search lightness and chroma as well as rotation (for example L in 0.58…0.74, C in 0.07…0.12, keeping the groups'
  3:1 on the ground), and take the first combination that clears every marked color;
- if none does, fall back to the best and report it in seed terms ("the editing color is too close to the color
  groups' range; move it lighter or more saturated"), or let groups drop the constraint for the seed that blocks it;
- test: the sweep's seed generator, run over a few hundred themes in Vitest, never fails *only* on group checks.

---

## Low

### L1. The derivation assumes a dark ground, but the docs say a light theme is "one more preset". CONFIRMED (probe)
`ui/src/styles/tokens.css:1-5`, `:50`; `ui/index.html:6`; `ui/src/theme/derive.ts:31`, `:34-40`;
`ui/src/graph/renderer.ts:138`; `PLAN.md:256-257`.

`tokens.css`'s header says another preset sets the same tokens, "so a light theme (issue #32) is one more preset",
and `PLAN.md` says "A light theme is a later preset". The derivation can't make one:
- the letters on the accent and on badges are fixed dark ink (L 0.18), the badges and groups fixed at L 0.80 and
  0.66, the status colors at L 0.72–0.83, all tuned for a dark ground;
- `color-scheme: dark` is fixed in `tokens.css` and in `index.html`'s meta, so form controls and scrollbars stay dark;
- the rail is "darker than the ground", which on a light ground makes the rail grey, not the usual lighter or equal;
- the graph's hover-label shadow is a hard-coded black (`renderer.ts:138`), outside the tokens.

Probe: white ground, `#1b1d22` text, `#0f766e` accent, darker presence colors: five checks fail (text on the accent
3.46, ok 1.77, warn 1.71, error 2.66, group 3 on the ground 2.96). The checks catch it, so nothing unreadable ships;
the docs just promise more than the code does.

**Fix.** Either say in both places that a light preset needs the derivation to know the ground's polarity
(on-accent ink, groups, badges, status and the rail flip with it; `color-scheme` and the label shadow become tokens),
or make `deriveTokens` choose those from `toOklch(ground).l < 0.5` now, with a light seed set in the tests that
passes every check.

### L2. `?theme=` and `npm run tokens` are documented only in the code; one comment misstates the CSP. CONFIRMED (by reading)
`ui/src/theme/apply.ts:16`; `ui/README.md:13-15`; `docs/http-api.md:128-144`; `server.py:131-135`.

- `?theme=<id>` is a user-facing address parameter (the live check and the owner's screenshots use it), but no spec
  or README names it, its ids or its fall-back. The repo's rule is that interfaces are specified in `docs/`; the hub
  UI section of `docs/http-api.md` or `ui/README.md` is the natural place.
- `ui/README.md`'s command list has `check`, `e2e` and `dev`, not `tokens`. Someone changing a preset meets a failing
  drift test whose name mentions `npm run tokens`, but the README is where the commands are looked up.
- `applyTheme`'s comment says it uses the CSSOM "so the engine's Content-Security-Policy (no inline styles in markup)
  allows it". The CSP allows inline styles (`style-src 'self' 'unsafe-inline'`), and `docs/http-api.md:141-143`
  says so. The CSSOM route is fine either way; the stated reason is wrong and would mislead whoever tightens the CSP
  later.

**Fix.** A line in `ui/README.md` (and the hub UI section of `docs/http-api.md`) for `?theme=`: the three ids, any
case, anything else is Synapse, not saved, dropped on rail navigation until Task 3l. `npm run tokens` in the README's
command list. Reword the comment: "through the CSSOM, which no CSP governs, so it keeps working if inline styles are
ever disallowed".

### L3. The favicon is Synapse's teal in every preset and faint on a light tab bar. CONFIRMED (by reading and probe)
`ui/public/favicon.svg`; `ui/src/components/Mark.tsx:2-3`; `ui/src/units.test.ts:107`.

The favicon is all `#3ee0c3`, and the comment says that's because "a tab bar may be light or dark". On a light tab
bar the teal is 1.6:1 against white, the weakest choice for that case; on Grey Matter or Brainbow it doesn't match
the page's accent either (the concept README now says every color comes from the built UI).

**Fix.** Keep the teal on dark tab bars and give the SVG a `@media (prefers-color-scheme: light)` rule (inside the
SVG's own `<style>`, which browsers honour for SVG favicons) that draws it in Synapse's ground color; optionally
`applyTheme` swaps the `<link rel="icon">` for a preset's own color. Adjust the test that expects the accent string.

### L4. A near-grey ground gives the letters on the accent an arbitrary tint. CONFIRMED (probe)
`ui/src/theme/derive.ts:40`, `:103`.

`--color-on-accent` is L 0.18, chroma 0.03, at the ground's hue. The chroma is fixed, not the ground's, so a ground
with almost no hue gets a visible one: Brainbow's ground has chroma 0.0037, so its letters are tinted violet at eight
times that (`#100f1e`); a pure grey ground (chroma 0, where `toOklch` reports hue 0) gets maroon letters (`#1c0c11`
for `#000000`, `#121212` and `#1e1e1e` alike). Readable, but not the "dark ink, in the ground's hue" the comment
describes.

**Fix.** `c: Math.min(ON_ACCENT.c, g.c)`, so a neutral ground gives neutral ink. Synapse's ink would stay the same
(its ground has chroma 0.017, so it would go from 0.03 to 0.017: rerun `npm run tokens`).

### L5. The heading fonts are latin-only, and headings show vault note titles. CONFIRMED (by reading)
`ui/src/styles/tokens.css:25-47`; `ui/src/components/GraphPanel.tsx:122`, `:190`; `NoteDialog.tsx:70`.

Each heading face is the `latin` subset only, with no `unicode-range`. `h2` holds note titles in the graph panel and
the note dialog, and a title with a letter outside Basic Latin and Latin-1 (ł, ő, ș, ğ, Vietnamese) gets that glyph
from the generic fallback: in Grey Matter a Fraunces title with one `serif` letter from the system's default face in
the middle of a word. Inter and JetBrains Mono are latin-only too, so this is the existing pattern, but body text
falls back to similar sans faces while a display serif shows the seam.

**Fix.** Add the `latin-ext` subset of each heading font as a second `@font-face` with fontsource's
`unicode-range`, so it is fetched only when such a letter is on screen (19, 34 and 31 KB; `ui_dist` stays far under
the cap), or accept it and note it beside the `@font-face` rules.

### L6. Small things
- **The check count isn't pinned** (`theme.test.ts:146`): "every preset passes every check" asserts more than 40
  checks. A loop that silently stopped producing checks (a changed `GROUPS`, a renamed token in `PRESENCE`) would
  still pass as long as 41 remain. Assert the exact count (53, or after M2/M3 the new number), or snapshot the list
  of names.
- **Dockview defaults left in the dark theme** (`shell.css:436-457`): the map sets the tab, separator, outline and
  drag colors, but dockview's own `--dv-tabs-container-scrollbar-color: #888`, `--dv-floating-border` (white at 10%)
  and `--dv-floating-box-shadow` still apply. They're neutral and from Task 3a, not purple, but they're the only
  colors on screen that don't follow a preset. Map them to `--color-border-strong` and `--color-scrim`.
- **"Five seed colors"** (`PLAN.md:422-423`) while `Seeds` has six (text included) and #43 says "five seeds plus
  text". Say "six seed colors" or "five seed colors and the text color" so the plan matches `presets.ts`.
- **Neighbouring groups sit exactly at the separation distance** (0.099–0.100 between adjacent groups in every
  preset): groups are only checked against presence and the accent, so that's not a failure, but it means two
  adjacent groups are as close to each other as a group may be to a state. If group-to-group separation is meant to
  hold too, check it; if not, a comment saying so.
- **Noticed, not from this task:** the 3c flake in `GraphScreen.test.tsx` that increment 4 reported is a real race
  (the test reads `renderer.graph` after the "2 notes" text, before the stand-in renderer is guaranteed set). It
  belongs in the Backlog, as increment 4 suggested.
