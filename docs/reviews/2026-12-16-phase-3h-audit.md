# Task 3h audit: the living graph (agent trails, afterglow, flash on save and zero gravity)

Date: 2026-12-16. Scope: issue #44's changes on `phase-3-hub-ui`, uncommitted on top of `d66f188`, increments 1–5
and the live check's fixes for Findings 1 and 2 (increment 6):
- the engine: `src/praetorium/api.py` (`active` on `GET /graph` nodes) and `tests/test_api.py`;
- the UI:
  - new: `ui/src/graph/drag.ts`, `focus.ts`, `regions.ts` and their tests;
  - changed: `renderer.ts`, `presence.ts`, `overlay.ts`, `model.ts`, `refresh.ts`, `GraphScreen.tsx`, `hooks.ts`
    (`useReducedMotion`), `api.ts`, `vite.config.ts` (`d3-force` in `LAZY`), `package.json`, and the tests beside
    them;
  - `ui/e2e/smoke.spec.ts`, `ui/e2e/performance.spec.ts`, `ui/e2e/generated-vault.ts`, `ui/e2e/fixtures/graph.json`;
- the specs: `docs/events.md` ("The live graph"), `docs/http-api.md` (`GET /graph`), `ui/README.md`, `PLAN.md`;
- the rebuilt `src/praetorium/ui_dist/`.

Every `file:line` refers to the working tree as reviewed.

**Method.**
- I read `CLAUDE.md`, `docs/engineering/workflow.md` (section 3), and issue #44 with every comment: the approved
  plan, increment reports 1–5, the live check comment, and the comment on the fixes for Findings 1 and 2. I also
  read the live check report `local/task3h/report/report.md` and the 3g audit, for the format.
- I read every new file in full, and the diffs of the changed ones. I also read the code they rely on:
  - sigma 4.0.6's drag manager, its mouse captor's click suppression, and `kill` (`node_modules/sigma/dist/sigma.esm.js`);
  - `layout.ts` (`pinnedCopy`, `mirrorMoving`) and `refresh.ts` (`mergeGraph`);
  - the engine's other "active" rules (`api.py` `/agents`, `search.py` `_allowed`).
- **Gates**, run as `CLAUDE.md` gives them:
  - **Python:**
    - `ruff check`: clean;
    - `ruff format --check`: 151 files formatted;
    - `mypy`: no issues in 38 files;
    - `pytest --cov -p no:cacheprovider --basetemp <scratch folder outside the repo>`: **1108 passed, 9 skipped,
      coverage 95.89%** (floor 88%).
  - **UI** (in `ui/`):
    - `npm run lint`, `npm run typecheck`: clean;
    - `npm run test` (Vitest): **40 files, 635 tests passed**.
  - **The build:** `vite build --outDir <scratch>`, then `diff -r` against `src/praetorium/ui_dist`: **byte-identical**.
    The committed build is what this source makes.
  - `check:licences`: 432 packages, all allowed.
  - `check:size`: every page loads **1479.9 KB of 1536 KB**; `ui_dist` is 7018.9 KB of 8192 KB.
  - **Playwright** against the committed build: **48 passed** (4.6 min, results written outside the repo).
    No heavy program was using the GPU.
    - The 5,000-note tests reported: first draw 264 ms, frames p95 16.7 ms;
    - the drag: start 12.1 ms, 244 ticks, p95 6.0 ms, worst 6.9 ms;
    - hover restyles 12.1 and 12.8 ms, zoom restyles 8.0–10.7 ms;
    - 92 region builds, the worst 6.6 ms.
- **Probes.** All were run from a scratch copy of `ui/`, with `node_modules` linked and its own build and fake engine,
  so the tree was never touched:
  - **Mutation runs:** 18 single-line undos of a rule or a fix, each against the test file that claims to cover it
    (table under "What holds"). Three survived: L5.
  - **Region placement under a new zoom** (Vitest, M1): ten scattered layouts, labels placed at one zoom and checked
    at another with the F1 tests' own `covers`.
  - **Undoing the F2 fix in the browser:** the `eachNodeAttributesUpdated` listener removed, the copy rebuilt, and
    the "live check F2" Playwright test run 3 times.
  - **Browser probes** against the copy's build:
    - a reload 2–3 s after a save (L1);
    - a click with a 1 px jitter (L2);
    - a 5,000-note drag with a long-task observer and a frame recorder, in software GL and then on the real GPU
      (`--use-angle=d3d11 --enable-gpu`, AMD Radeon RX 9070 XT), with a pan as the GPU baseline (L5).
- I changed nothing in the repository but this file. The probe files lived only in the scratch copy.

**Summary.** 6 findings: **0 high, 1 medium, 5 low**.
- **The motion is right.**
  - Trails, the hop queue, afterglow, flash on save, zero gravity, hover focus and the label fade follow their spec.
    Their tests fail when the rule they name is undone.
  - On the real GPU, a 5,000-note drag holds 60 fps.
- **Both live check fixes are real.** Each one's test fails without it: the F2 test failed 3 of 3 times. But
  Finding 1's fix only holds at the zoom, window size and pick the regions were made at. Nothing makes them again when
  those change, so after a zoom out or a smaller pane, region names sit on notes again (M1).
- **Smaller gaps:**
  - a reload replays the last 5 s of flashes and hops (L1);
  - a click with any pointer movement also runs a full drag (L2);
  - a note's dot size isn't counted in a label's room (L3);
  - a note with no status is "active" by a different rule on `/graph` than in search (L4);
  - some tests prove less than their names say (L5), and a few spec lines are loose (L6).

**Verdict: ready once M1 is fixed or answered.** The fix is local (below) and should get a regression test named
after it. The Lows can be fixed or go to the Backlog.

Severity, as in the earlier audits:
- **High:** a documented guarantee fails under ordinary use.
- **Medium:** wrong behaviour in plausible cases.
- **Low:** edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:

- **Mutation runs.** Each undo below made a test fail unless marked "survived". The undo is applied to the scratch
  copy, never the tree.

| Rule or fix undone | File it is in | Fails |
|---|---|---|
| F1: a label's box no longer avoids taken cells | `regions.ts:229` | all 3 "live check F1" tests |
| F1: every note's label taken as a flat 40 px | `regions.ts:164` | "a note's own label is as wide as…" |
| F2: no rebuild on `eachNodeAttributesUpdated` (rebuilt, Playwright ×3) | `renderer.ts:356` | "live check F2" (builds at 181–186 ms, settled at 2831–2839 ms) |
| `active` left out of `sameNote` | `refresh.ts:77` | "a note that goes out of use…" |
| no rest-length reset on release | `drag.ts:156` | "a note let go while moving…" |
| neighbours move while held under reduced motion | `drag.ts:174` | the reduced-motion drag test |
| a refresh no longer waits for a drag | `GraphScreen.tsx:409` | the GraphScreen zero-gravity test |
| no save when the drag comes to rest | `GraphScreen.tsx:338` | the same |
| a drag allowed while a layout runs | `GraphScreen.tsx:335` | the same |
| a flash under reduced motion | `presence.ts:339` | "a revision flashes once…" |
| hops don't speed up to catch up | `presence.ts:198` | both acceptance tests |
| trail not cut to 5 | `presence.ts:252` | "a trail keeps only the last TRAIL_HOPS hops" |
| crowded trails not dimmed | `presence.ts:276` | "crowding…" |
| focus not instant under reduced motion | `focus.ts:38` | "it comes on, and goes, over FOCUS_MS…" |
| anchors not held still | `drag.ts:95` | **survived** (L5) |
| the 2,000 cap not checked inside a ring | `drag.ts:56` | **survived** (L5) |
| a write folded after a newer read loses `wrote` | `presence.ts:303` | **survived** (L5) |
| the future-clock clamp on a glow | `presence.ts:312` | **survived** (L5) |

- **Trails and the queue** (`presence.ts:153-204`).
  - A step needs the same agent and session within `PRESENCE_S`.
  - A hop's duration counts only the steps that had arrived by its start.
  - The schedule is a pure function of arrival times, so a hidden tab comes back with the queue played.
  - The overlay hides a trail step or badge at a filtered-out note (`renderer.ts:373`), as `events.md` says.
- **Afterglow** keeps its own record (`recordTouches`), folded once per new seq. `glows` drops the notes that went out,
  so the record doesn't grow for the life of the page.
- **Zero gravity.**
  - Sigma's own drag keeps the held note under the pointer.
  - `drag.ts` moves the others and never writes the held note while it is held (`drag.ts:131`).
  - A note removed mid-drag is skipped.
  - A top-up layout that lands during a drag writes back only the new notes (`layout.ts:59`), so the two never pull
    the same note.
  - Grabbing a note while the last drag still floats stops that one.
  - d3-force failing to load leaves a plain sigma drag, and positions are still saved (`renderer.ts:604`, `:615`).
- **Performance.**
  - Everything within budget, as listed under Method.
  - **On the real GPU** (my probe, 5,000 notes and 20,000 links, a hub dragged 150 × 80 px): 204 frames, median
    16.7 ms, p95 16.8 ms, worst 50.0 ms (one long task), drag ticks p95 2.8 ms. A pan of the same graph: median
    16.7 ms, worst 33.4 ms.
  - So the drag costs no more than a pan where it matters. The live check measured its GPU drag on 22 notes only;
    this covers the big vault.
- **Teardown** (`renderer.ts:741-755`).
  - The five graph listeners are removed.
  - The overlay, physics and focus frames are cancelled, and the regions timer is cleared.
  - The d3 import checks `killed`.
  - `sigma.kill()` empties the container, which removes the presence and regions canvases too (sigma removes every
    child of the container).
  - `useReducedMotion` removes its `change` listener.
  - One nit is in L6.
- **Reduced motion.**
  - Badges jump.
  - Nothing flashes.
  - The focus is instant.
  - The neighbours of a dragged note wait for the release, then settle at once.
  - Trails and glows are drawn still.
  - Covered by unit tests and two Playwright tests.
  - Both new canvases are `aria-hidden`. The agents list and legend still carry presence in text.
- **The engine side.**
  - `active` uses the rule `/agents` already uses (`api.py:478`, `:639`).
  - It imports nothing new, so the engine stays standard library only.
  - It is tested with the default schema and with a schema that counts `draft` as active.
- **Rules from `CLAUDE.md`.**
  - No personal paths or names: I grepped the diff, the new files and the built index chunk for the vault's and the
    machine's names and found none. The fixtures' agents (`scout`, `scribe`) are invented.
  - d3-force is ISC, in its own 15 KB lazy chunk, outside the opening page's budget.
  - Every bug fix (F1, F2, and the `active` merge) has a test that fails without it.
- **Specs.** `events.md` describes every new behaviour with its numbers, and `http-api.md` gives `active`. The gaps
  I found are in L1 and L6.

---

## Findings

### M1. Region names are placed for the zoom, window size and pick of the moment the grid was made, and nothing makes them again when those change: after a zoom out or a smaller pane, Finding 1 is back. CONFIRMED (probe)
`ui/src/graph/renderer.ts:281-291` (what a build measures), `:350-359` (what remakes it), `:676-681` (the camera
handler), `:707-711` (`resize`), `:717-723` (`setSelected`); `ui/src/graph/regions.ts:136`, `:164`, `:219`.

Finding 1's fix measures a name's room in screen pixels at build time:
- `pxPerUnit` comes from the camera (`renderer.ts:291`);
- which note labels show is decided from `ratio` and `selected` (`:286`).

A build is triggered only by graph events (`x`, `y`, `hidden`, `path`, nodes added or dropped,
`eachNodeAttributesUpdated`). Nothing triggers one when these change:
- **the zoom:** the camera's `updated` handler restyles labels, but doesn't touch the regions;
- **the pane's size:** `resize` refits sigma, and the regions are only redrawn, with the old grid;
- **the pick:** `selected` isn't in `PLACE`, and a picked note's label always shows;
- **the first build in a pane with no size yet** (`allowInvalidContainer`, a background dock tab): `pxPerUnit` is 0,
  so `labelRoom` falls back to `CELL_PX`, and the next build waits until a note moves.

With saved positions and no drag, the grid made when the screen opened is the one used for the rest of the visit.

**Probe** (Vitest in the scratch copy): ten scattered two-folder layouts, as in the "live check F1" tests, each with
all note labels hidden. The labels were placed at 10 px a cell and then checked at 5 px a cell, which is a 2× zoom
out, or a pane half the size. The check used the F1 tests' own `covers`.
- **The stale labels:** 18 of the 20 labels cover 1 to 4 notes.
- **The same notes rebuilt at 5 px a cell:** 0 of 20.

```
seed 47: stale Knowledge:3 Projects:4 | rebuilt Knowledge:0 Projects:0
seed 101: stale Knowledge:3 Projects:2 | rebuilt Knowledge:0 Projects:0
```

**Probe: a 2× zoom in.** Note labels that were hidden at build time now show at 100 px. 2 of the 20 stale labels
then sit on a note label; rebuilt, none do.

The live check's recheck ran "zoomed in" (no region name in view), but not zoomed out or resized after the fit. The
F1 comment on the issue says the room "holds at any window size", and `events.md:164` hedges that it is measured "at
the zoom the regions were made at". A reader zooms out and resizes panes in ordinary use, and the dock and fullscreen
both resize the pane.

**Fix.** Make the regions again when the screen geometry changes, under the existing 250 ms throttle:
- call `regionsChanged()` in the camera handler when `zoomStep(ratio)` changes (it already restyles there, so this
  adds at most one build per step), and in `resize`;
- add `selected` (and `hub`, which a refresh can change) to `PLACE`.

The grid itself doesn't depend on zoom; only `placeLabels` does. If the builds cost too much at 5,000 notes, keep the
density grid and redo only `placeLabels` at the new `cellPx`.

**Tests** (`m1_…`):
- **unit:** labels placed at one `pxPerUnit` and re-placed at half of it stay clear (the probe above, inverted);
- **Playwright:** zoom out two steps after the layout settles, and expect a `praetorium:regions` build after the zoom,
  as the F2 test does for the layout.

### L1. A page reloaded within 5 s of a save flashes it again and replays the last hops, though `events.md` says the backlog never flashes and is drawn still. CONFIRMED (probe)
`ui/src/graph/presence.ts:72`, `:88`; `docs/events.md:106`, `:119`.

`arrived` treats any item within `ARRIVAL_WINDOW_MS` (5 s) of now as newly arrived. That window exists for clock
skew, and it is the right call for live events. But a reload brings the stream's backlog, so the last 5 s of it
replay.

**Probe:** two reads and an `append` to `Knowledge/Git.md`, then a reload about 2–3 s later.
- After the reload, `data-flashes` went `Knowledge/Git.md` → `""`, so it flashed again.
- `data-badges` went `scout@Home.md>Knowledge/SQLite.md` → `scout@Knowledge/SQLite.md~Knowledge/Git.md` →
  `scout@Knowledge/Git.md`, so it rode both steps again.

This is harmless, and arguably pleasant, but it contradicts two sentences of the spec.

**Fix:** say it in `events.md` ("… never for events more than 5 s old when the page loads"), or seed `seen` with the
backlog's seqs at their own time on the first call.

### L2. A click with any pointer movement on a note also starts a drag: the note is picked and a full simulation runs to rest, holding refreshes for about 2.5 s. CONFIRMED (probe)
`ui/src/graph/renderer.ts:584-618`; sigma `DragManager` (`sigma.esm.js:1984-1990`: the drag starts on the first
pointer move after a press on a node, with no distance threshold).

Sigma still emits the click when the press moved less than `draggedEventsTolerance`, so the note is picked. But by
then `nodeDragStart` has fired:
- `onDragging(true)` holds refreshes;
- d3-force is loaded;
- in a vault of up to 2,000 notes, every note goes into the simulation, which runs about 150 frames before `still()`
  saves positions.

**Probe** (the fixture graph, a press on Git, a move of 1 px, a release): `data-drag` went
`idle → held → settling → idle` and `data-selected` became `Knowledge/Git.md`. Positions came out identical, so
nothing visible went wrong.

The cost is the simulation and the delayed refresh on every slightly shaky click, on a trackpad or a touch screen. At
2,000 notes that is 2.5 s of physics frames for a click.

**Fix:** in `nodeDragEnd`, if the note moved less than a few pixels on screen since `nodeDragStart`:
- drop the drag without settling;
- call `onDragging(false)` and don't save.

Or defer `startDrag` until the pointer has moved past that distance.

**Test** (`l2_…`): a 1 px press-and-release picks the note and leaves `data-drag` at `idle` (never `settling`).

### L3. A region name's room counts each note's dot as one cell wide, so in a small pane a hub's dot can touch the name. From reading the code
`ui/src/graph/regions.ts:164`, `:220`.

A note takes its own cell and one to its left, plus its label to the right. Its drawn radius isn't counted:
`RegionNote` has no size. A hub is drawn up to 14 px across its radius (`nodeSize`), plus 2 px when picked.

At 5 px a cell (the "small window" case F1's own test uses):
- the name's box ends at least one margin cell before the note's taken cells;
- that leaves 10–15 px between the end of the text and the hub's centre;
- so the dot can overlap the last letters by up to about 4 px.

At the default 10 px a cell the margin covers it.

**Fix:** pass each note's drawn radius in `RegionNote` and take `ceil(r / cellPx)` cells either side of it, above and
below too. Add a hub to the F1 unit tests.

### L4. A note with no `status` is drawn active by `/graph`, while search treats it as status `active`: in a vault whose `active_statuses` leave out `active`, the two disagree. From reading the code
`src/praetorium/api.py:639`; `src/praetorium/search.py:262`.

`/graph` (like `/agents`) says `status is None or status in active`. Search's default filter says
`(m.prop("status") or "active") in active`.

With `active_statuses = ["current"]`, a note with no status:
- is hidden from search by default as inactive;
- is drawn at full strength on the graph.

The default schema hides this, since it lists `active`. `http-api.md` documents the `/graph` rule correctly, so this
is a consistency gap rather than a wrong spec.

**Fix:** pick one rule and use it in both places; `Schema` is a natural home for an `is_active(status)` helper. Test
it with a schema without `active`.

### L5. Test gaps: some tests prove less than their names say.
- **Anchors** (`drag.test.ts:101`, "the notes past the moving part are held still, and pull it back toward them"):
  - it passes with the anchors left free in the simulation (mutation survived);
  - `write` never writes an anchor (`drag.ts:130`), so a moved anchor can't show in the graph;
  - the "keep pulling" half is untested. A check on the simulation's own anchor positions, or on how far `C` moves
    with and without them, would pin it.
- **The 2,000 cap inside one ring** (`drag.ts:56`): undoing the inner `break` passes every test, because no test
  has a ring larger than the cap. That matters in exactly the case the cap is for: a hub with thousands of
  neighbours.
- **The browser drag test** (`smoke.spec.ts:605-607`): it says "Git moved most", but it takes whichever note moved
  most and never checks that it is `Knowledge/Git.md`. It also doesn't check that the note glides after release:
  its position at `up` against its position at rest.
- **Afterglow branches:**
  - a write folded after a newer read keeps `wrote` (`presence.ts:303`);
  - an engine clock ahead doesn't brighten a glow (`presence.ts:312`).

  Both can be undone with every test passing.
- **The 5,000-note drag budget** (`performance.spec.ts:116`): the test is named "each frame's main-thread work within
  budget", but it times only `drag.tick()` (physics and graph writes, `renderer.ts:574`), not sigma's redraw of the
  moved notes.
  - In headless Chromium (software GL) my probe saw median frames of 166.7 ms and 243 long tasks during the drag,
    while ticks stayed under 3 ms.
  - On the GPU it is 60 fps (What holds).
  - The test therefore can't catch a regression in sigma's share. Rename it (the README already says "each frame of
    the physics"), and record the GPU number in the README with the others measured by hand.

### L6. Spec and small code gaps.
- **Hidden tabs** (`events.md:175`): "nothing is drawn while the tab is hidden". The regions are remade and drawn by
  a `setTimeout` (`renderer.ts:344-348`), which runs in a hidden tab, throttled to once a second, whenever a layout
  moves notes there. The cost is small, but the sentence should say "the overlay", or the timer should skip while
  `document.hidden`.
- **Unresolved link targets** count against folders' tint, as root notes do: `folder: null` for `path === null`
  (`renderer.ts:288`). `events.md` mentions only "notes at the vault's root".
- **A refresh during a drag** (`events.md`, Refresh): "never while … a drag hasn't come to rest". A request already
  out when the drag starts is still merged mid-drag: its answer is applied whatever `dragging` says (`GraphScreen.tsx:223-235`), and the merge
  effect runs on it. It's harmless: `mergeGraph` keeps
  every placed note's position, and `drag.ts` skips dropped notes. Say "a new request waits".
- **An avatar loading after unmount** (`renderer.ts:388-391`): its `onload` calls `animate()` after `kill()`. That
  starts an overlay frame loop on the detached canvas, which draws nothing (`getNodeDisplayData` is empty after
  `kill`) and runs only until the queued hops end. It's a nit: check `killed` in `animate`.

---

## Not covered, for the owner
- **Touch.**
  - Zero gravity on a touch screen wasn't tried: sigma's touch captor drives the drag, and the tests use a mouse.
  - L2 is likelier there.
- **Keyboard.** Drag and hover focus are pointer-only, as the graph was before 3h; the active-notes list remains the
  keyboard path.
- **The feel.** The tuning numbers, such as `FLOAT_DECAY`, `FOCUS_DIM`, `REGION_ALPHA` and the strength floor, are
  the owner's call at review. I checked only that each one does what its comment says.
- **Live-check observations** the report already lists without proposing a change (a name near the legend; regions
  as halos on a vault whose links cross folders): I have nothing to add, except that M1's fix also changes where
  names land after a zoom.

## Summary of findings by severity
No high findings. One medium:
- **M1:** region names are placed for the zoom, pane size and pick of the moment the regions were made, and nothing
  makes them again when those change. So after a zoom out or a smaller pane they cover notes again: 18 of 20 in the
  probe, 0 when rebuilt. Finding 1's fix holds only until the reader zooms out.

Five low ones:
- **L1:** a reload within 5 s replays the last flashes and hops, contrary to `events.md`.
- **L2:** a click with any pointer movement also runs a full drag simulation and holds refreshes.
- **L3:** the room for a region name ignores a note's dot size.
- **L4:** `/graph` and search disagree on whether a note with no status is active, under a schema without `active`.
- **L5:** test gaps. Four mutations survived: the drag's anchors, the cap inside a ring, and two afterglow branches.
  The browser drag test doesn't check which note moved most, and the 5,000-note "frame" budget times only the
  physics.
- **L6:** small spec and code gaps: regions drawn in a hidden tab, unresolved targets counted as root notes, a
  request already out merged mid-drag, and an avatar load re-arming the overlay after unmount.

The gates pass:
- the Python gate: 1108 passed, 95.89% coverage;
- the UI: 635 Vitest tests and 48 Playwright tests;
- the build is byte-identical to `ui_dist`;
- licences and size pass.

Both live check fixes are proven by tests that fail without them, and the 5,000-note drag holds 60 fps on a real
GPU. The task is ready once M1 is fixed or answered.
