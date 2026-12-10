# Task 3c audit: the live graph with presence

Date: 2026-12-09. Scope: issue #26's changes on `phase-3-hub-ui`, uncommitted on top of `e49817e` (Task 3b):
- engine: `api.py` (`_node` gives `updated` and `tags`), `identity.py` (`OBSERVER_KINDS`, `observing()`,
  `observed()`), `history.py` (`record_event` drops watcher kinds while observing), `server.py` (`_observer`, set in
  `_authorize` for the browser sign-in and applied around the handler in `_dispatch`);
- UI: `ui/src/graph/` (`model.ts`, `layout.ts`, `refresh.ts`, `presence.ts`, `overlay.ts`, `renderer.ts`, `view.ts`,
  `positions.ts`), `components/GraphScreen.tsx`, `GraphPanel.tsx`, `GraphDisplay.tsx`, `ActiveNotes.tsx`,
  `NoteDialog.tsx`, `ScreenView.tsx`, `api.ts`, the styles and tokens;
- tests: `tests/test_api.py`, `test_server.py`, `test_signin.py`, `test_ui_fixtures.py`, the Vitest files,
  `ui/e2e/smoke.spec.ts`, `performance.spec.ts`, `generated-vault.ts`, both fake engines, the fixtures
  (`graph.json`, `summaries.json`, `events.json`) and `tools/record_events/`;
- specs: `docs/events.md` ("The live graph (UI rules)"), `docs/http-api.md` (the `/graph` row, "Not logged"),
  `PLAN.md`, `ui/README.md`.

The rebuilt `ui_dist` was compared with a fresh build, not read. Every `file:line` refers to the working tree as
reviewed.

**Method.**
- I read issue #26 (the approved plan and the seven increment reports), the live check report
  (`local/task3c/report/report.md`, F1 and the rename evidence), every changed source file, and the library code the
  design leans on: sigma 4.0.6's graph listeners and `refresh` (`node_modules/sigma/dist/sigma.esm.js`), its
  `computeNodeExtent`/auto-rescale, and graphology-layout-forceatlas2's worker supervisor and `assignLayoutChanges`.
- Probes ran from a scratch folder outside the repo, against this tree's code:
  - a real daemon (the repo's test fixtures, loaded as a plugin) signed in through `POST /session` with an agent's
    token, then reading with `X-Praetorium-Agent` headers and the cookie (L1);
  - the pure graph modules under Node 24 (type stripping): `mergeGraph` dropping several edges at once,
    `layoutBudgetMs` at small sizes (M2), `isStale` on date shapes (L6), `loadView` on damaged settings, and the main
    thread's cost of one changed `/graph` answer at 5,000 notes and 20,000 links (M3);
  - ForceAtlas2 (synchronous, the screen's settings: gravity 0.5, no edge weights) on the recorded `eval/vault` graph,
    then a top-up for one new note without links, as `layout.ts` runs it, comparing the graph's extent before and
    after (M1).
- Gates: `ruff check`, `ruff format --check`, `mypy` clean; `pytest --cov`: 969 passed, 9 skipped, coverage 95.31%
  (run with `--basetemp` in a scratch folder: this machine's default pytest temp folder refused access, which is the
  environment, not the code). `npm run check` in `ui/`: lint, types, 192 Vitest tests, build, licences (258
  packages), size (1372.8 KB of 4096 KB), 18 Playwright tests; the performance test printed "first draw 254 ms; 481
  frames, 95th percentile 16.8 ms, worst 16.8 ms". `ui_dist` hashes the same before and after the check, so the
  build in the tree is what the source makes.
- I changed nothing in the repository but this file.

**Summary.** 11 findings: **0 high, 3 medium, 8 low**.
- Presence is right against the rules in `docs/events.md`: rings, the strongest state, the count, live over fading,
  the one-second fade, walks (same agent and session, within 20 s, either direction, not a lease), and the legend
  counting only rings drawn. The clock skew is applied the same way as in the Agents list.
- The sigma 4.0.6 crash cannot come back through the current code: nothing in `ui/src` issues a bulk attribute
  update with hints, and the layout worker's own bulk write carries none, which sigma treats as a full re-index.
- The live merge is sound under the races asked about (a layout's cleanup always runs before the next merge; a note
  removed mid-top-up is skipped by `mirrorMoving`; StrictMode's double fetch and double effects are covered by a
  test). Where it falls short is the picture on screen: a new note without links, or a note leaving the edge, makes
  sigma rescale the whole picture (M1), and a change that adds a fifth or more of the notes re-lays out every note
  (M2); both contradict the spec's "every other note is held still".
- The engine change does what it says for the hub, but it keys on the credential, not on who is reading: any token
  holder can sign in like a browser and read as an agent without leaving an event (L1).
- The performance numbers hold for what the test runs (presence only, refetches that come back unchanged). The case
  that costs most, a write that changes the graph, is outside the test, and its main-thread cost alone is about 45 ms
  on a desktop CPU before sigma redraws, so a phone will not meet the 50 ms frame (M3).

**Verdict: ready for the owner's review once M1 and M2 are decided; neither is a crash or data risk, but both break
a sentence of the spec that the live check didn't exercise** (its new notes all had links, and the vault had 20
notes). I'd fix M1 (one sigma setting plus a better first guess) and M2 (always pin placed notes on a merge) before
the gate commit, and either extend the performance test or narrow the acceptance wording for M3. The Lows can be
fixed or go to the Backlog; L1 deserves a sentence in the spec at least.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **`/graph` fields.** `_node` (`api.py:565-566`) adds `updated` through `Props.prop` (a list or number becomes
  `None`, never an exception) and `tags` from the index's record, so no query is added; unresolved targets keep
  `{path: null, target}` (asserted in `test_server.py`). The spec row matches.
- **The unlogged hub reads, for the hub.** `_authorize` resets `_observer` at the start of every request
  (`server.py:1021`), so a keep-alive connection can't carry it from a cookie request to a bearer one; the only
  path that applies it (`server.py:1234`) is reached after `_authorize`. The flag is a `ContextVar` set per request
  thread and reset in `finally`. Only `read`, `search`, `neighbors`, `backlinks` and `wait` are dropped
  (`identity.py:36`); a write can't be made with the cookie, and an `external_change` or a lease `expire` found
  during a hub read is still recorded (`test_only_what_a_watcher_does_goes_unlogged`). A reader's `--wait` never
  joins the lease queue (`leases.py:584-612`), so an unlogged hub wait holds no one up. Agents' bearer reads are
  logged as before (`test_the_hub_watching_is_not_logged_but_agents_reading_are`).
- **Presence rings** (`presence.ts:41-62`): `age = now − (Date.parse(ts) + skew)`, the same as `presenceOf`
  (`presence.ts` at the root), so a ring and the agents list agree; a note's ring takes the live agents when there
  are any, else the fading ones; strongest state by `RANK`; `since` is the newest event among them, so the fade
  starts when the last of them goes idle; rings past 21 s are dropped. The legend and the Active notes list use only
  live rings, and the legend skips notes the view hides (`GraphScreen.tsx:282`, `:360-361`).
- **Walks** (`presence.ts:75-99`): oldest first, keyed by agent and session; only `read` and writes update the
  previous step (`WALK_KINDS` is `EDITING` minus `lease`, plus `read`), so a lease, wait or search between two reads
  doesn't break a walk, as the spec says; `linked` checks both directions against the latest answer's graph.
  `arrived` times a new walk from when the browser first saw it and leaves backlog walks at their own (old) time, so
  they never replay.
- **No bulk update reaches sigma.** `ui/src` has no `updateEach*`, `replaceAttributes`, `mergeAttributes` or
  `updateAttributes` (grep). `applyView` (`view.ts:240-255`), `mergeGraph` (`refresh.ts:64-97`), `mirrorMoving`
  (`layout.ts:49-56`) and `setSelected` (`renderer.ts:281-287`) write one node or edge at a time, which sigma
  handles with `skipIndexation: false`. The full layout runs FA2 on the graph on screen, and the supervisor writes
  through `updateEachNodeAttributes` with no hints (`graphology-layout-forceatlas2/helpers.js:183`); sigma reads
  missing hints as "layout changed" and re-indexes (`sigma.esm.js:2119-2131`), so it cannot throw "can't be repaint".
  The top-up's writes go to the pinned copy, which sigma never sees.
- **Merge and layout under races.** The merge-and-layout effect (`GraphScreen.tsx:206-227`) stops a running layout in
  its cleanup before React runs the next effect's `mergeGraph`, so a merge never lands under a running worker;
  `mirrorMoving` skips a note missing from either graph. The refetch effect (`:234-254`) doesn't arm its timer while
  a layout runs and keeps `pending`, so the fetch follows the layout. An answer older than one already applied is
  dropped (`:129`). `mergeGraph` dropping several edges during `forEachEdge` left none behind in the probe. StrictMode
  is on in `main.tsx`, and "an answer that arrives mid-layout doesn't cut the first layout short (StrictMode asks
  twice)" covers the double fetch; merging the same answer twice is a no-op (`refresh.test.ts`).
- **Stored settings.** `loadView` falls back field by field: a non-integer or infinite color drops the group, a
  negative one wraps, `hops` 2.5 becomes the default, a type the vault no longer has stays and is offered as a chip
  so it can be turned off (`GraphDisplay.tsx:36-39`). `loadPositions` ignores non-finite numbers and damaged JSON.
- **Unchanged answers are free.** `decodeGraph` (`api.ts:84-89`) hands back the same object for the same text, so the
  `incoming` memo and the merge do nothing.
- **Repository rules.** No personal paths, names or vault content in the diff or the new files (the only hits for
  "legion" and "tailnet" are existing `PLAN.md` context); fixtures come from `eval/vault` and a seeded generator. The
  runtime engine is still standard library only; the UI adds sigma, graphology and the FA2 layout (MIT, in the
  licence check).

---

## Medium

### M1. A new note without links, or a note leaving the edge, rescales the whole picture. CONFIRMED (probe)
`ui/src/graph/renderer.ts:100-112`, `ui/src/graph/model.ts:100`, `:144-147`, `docs/events.md:98-100`.

sigma 4 rescales the drawing to the graph's extent by default (`autoRescale: true`; `sigma.esm.js:4759-4793`
recomputes `nodeExtent` from every node on each re-index). The renderer doesn't change that setting. So any change to
the bounding box of the notes moves every note on screen, even though their graph coordinates are held still:
- **A new note without links** starts at `SPREAD = 100` units around the origin (`model.ts:144-147`), a scale fixed
  in code while the layout's own scale depends on the vault. On `eval/vault` the settled graph spans about 28 × 27
  units, so the new note starts up to three or four times outside it: at the merge the picture shrinks to a third or
  a quarter, then grows back as the top-up pulls the note in. Probe (FA2 with the screen's settings, 2,500 iterations,
  then a top-up of 1,000 iterations with every other note fixed): the extent after the top-up was still 21–32% wider
  than before for three different paths ("Inbox/Loose idea.md" 28 → 38, "Scratch.md" 27 → 37 high,
  "Daily/2026-12-09.md" 28 → 34), so the picture ends about a quarter smaller than the reader left it.
- **A note on the edge deleted or renamed** shrinks the extent, and the picture grows.

A small vault is where this shows most (the owner's has about 20 notes), and a note created with only a summary has no
links yet, which is the normal way `prae create` starts. The live check didn't see it: each "Live check note N" was
created with links to Serena and Vault recall, and the browser test's new note links to Git. Neither test asserts that
other notes keep their place on screen (the rename check measured only the renamed note).

**Fix.**
- Freeze the frame once the first layout has settled: `autoRescale: "once"` in the sigma settings (4.0.6 supports it,
  `autoRescaleFrozen`), or a `customBBox` set from the extent after the first layout and updated only by a full layout.
  New notes outside it then draw outside the view instead of shrinking everything; the camera is the reader's.
- Place a note without placed neighbours relative to the current graph: on a ring just inside the extent of the placed
  notes (or at the extent's scale), not at a fixed `SPREAD`.
- Test (Playwright, using the `data-points` the overlay already publishes): put an agent on two notes, add a note with
  no links through `/__fake/graph` and a `create` event, wait for `settled`, and assert the two ringed notes are within
  1 px of where they were. Same for a deleted outer note.

### M2. A change that adds a fifth or more of the notes re-lays out the whole vault, and a vault under six notes does it for every new note. CONFIRMED (probe)
`ui/src/graph/layout.ts:18-22`, `ui/src/components/GraphScreen.tsx:211`, `docs/events.md:98-100`.

`layoutBudgetMs` returns a top-up only when `unplaced < order × 0.2`; otherwise a full run of 2.5 s plus 1 ms per
note. The screen passes `moving` only for a top-up (`GraphScreen.tsx:211`), so a full run lays out the graph on screen
with nothing pinned, and every note moves. Probe: `(order 3, 1 new)` → 2,503 ms full run, `(5, 1)` → full, `(6, 1)` →
top-up, `(20, 4)` → full, `(21, 1)` → top-up. So:
- a new vault (up to five notes) re-lays out everything on each note added;
- a burst that adds several notes before one refetch (an import, a `git pull` reported as `external_change`, an agent
  creating a few notes inside the 1–5 s debounce) re-lays out any vault where they come to 20%: three new notes on the
  ten-note `eval/vault`.

The spec says "New notes settle in a short layout in which every other note is held still". The 20% rule is right for
the *first* layout (when most notes have no saved place), but on a merge the placed notes are the reader's picture.

**Fix.** On a merge (`incoming !== base` and the first layout done) always run a pinned top-up, whatever the share of
new notes, with a budget that grows with the number of new notes (`TOP_UP_MS` up to `FULL_RUN_MS`). Keep the 20% rule
for the first layout only. Vitest: a merge that adds 3 notes to a 10-note graph passes `moving` to `runLayout`.

### M3. The performance test leaves out the case that costs most: a write that changes the graph. CONFIRMED (probe)
`ui/e2e/performance.spec.ts:45-55`, `ui/README.md:36-41`, `ui/src/components/GraphScreen.tsx:165-171`, `ui/src/api.ts:84-89`.

The approved criterion is "frames under 50 ms while 50 events a second arrive". The test's burst has writes, but the
fake graph doesn't change, so every refetch comes back byte-identical and `decodeGraph` returns the old object: no
parse, no `buildGraph`, no merge, no sigma re-index. The README says why (SwiftShader makes a sigma redraw of 20,000
links take about 200 ms), and increment 7 reports a hand measurement of one ~217 ms frame with the CPU throttled 3×.

The main-thread work for a changed answer doesn't depend on WebGL, and it is already near the budget before sigma
does anything. Probe in Node 24 on a desktop CPU, the generated 5,000/20,000 vault plus one new note: `JSON.parse` of
the 2.6 MB answer 5–6 ms, `buildGraph` 26–34 ms, `mergeGraph` 8–9 ms; about 45 ms, plus `loadPositions` (parsing the
saved positions again, `GraphScreen.tsx:168`) and sigma's per-node refreshes. A phone's CPU is several times slower,
so on the phone the plan names as a client, each write that changes the graph will cost a frame of a few hundred ms.
Also, each such write moves the whole 2.6 MB answer again (there is no `ETag`/`304` on `/graph`), which matters on a
phone over the tailnet when agents write every few seconds.

The rest of the claims hold as measured: first draw 254 ms (it is the draw of the first guesses; the settled picture
comes after the full run, 2.5 s + 5 s at this size, which nothing bounds), and presence-only frames at 16.8 ms.

**Fix.**
- In the test, change the graph during the burst (a new note every second) and measure main-thread long tasks
  (`PerformanceObserver` with `longtask`, or the time of the merge itself, published as a `data-` attribute)
  separately from rAF intervals, so SwiftShader's GPU cost doesn't decide the result; hold the JS cost to a budget
  (say 50 ms) and keep the rAF check for presence.
- Cheaper merges: send `ETag` on `/graph` and revalidate (`If-None-Match`), build only the changed nodes from the
  answer rather than a whole second model, and keep the positions map from the last save instead of re-reading
  localStorage on every answer.
- Or narrow the acceptance wording in the issue and the README to what is measured, and record the phone number from a
  real device.

## Low

### L1. Any token holder can read as an agent without leaving an event. CONFIRMED (probe)
`src/praetorium/server.py:1028-1034`, `:1234`, `docs/http-api.md:163-169`.

The "not logged" rule follows the credential: a cookie request is observed, whoever it says it is. Requests the
cookie opens still "run as the identity headers say" (`http-api.md:164`). Signing in needs only a token in
`POST /session`, no browser. Probe on a real daemon: sign in with the token, then `GET /notes/SQLite?tier=full`,
`/search?q=sqlite` and `/notes/SQLite/neighbors` with the cookie and `X-Praetorium-Agent: moss`: all `200`, zero events
before and after, and `/agents` lists no one. An agent (or a script acting for one) that uses this route reads the
vault with no presence, no ring, nothing in the Logs screen or the retrieval eval's data. Ordinary agents use the
bearer token, hence Low; but the task asked that this change hide nothing an agent does, and the project's rule is
that limits on agents are enforced in code.

**Fix.** Make the observed identity fixed: under the cookie, ignore `X-Praetorium-*` and run as a reserved `hub`
identity (the UI sends none anyway), or log observer kinds normally when identity headers are present. Add the probe
above as a test. Say in the spec that the cookie's reads run as the hub, not as the headers say.

### L2. A refresh that fails, or a first load that fails, is never tried again. CONFIRMED (by reading)
`ui/src/components/GraphScreen.tsx:124-147`, `:233-235`.

`load` advances `fetchedThrough` to the newest change *before* the request (`:126`). If the answer fails (the engine
restarting, a `503`, a dropped phone connection), the change it was for is counted as fetched: the graph stays without
it until another write arrives, which on a quiet vault may be never. Events replayed after the stream reconnects have
seqs at or below `fetchedThrough`, so they don't help. If the *first* load fails, `loaded` is `failed`, `ready` is
false, and the refetch effect returns at once (`:235`) for the life of the screen: "The graph didn't load" stays until
the reader navigates away and back. The 3b audit's L2 found the same pattern for profiles.

**Fix.** Set `fetchedThrough` only when an answer is applied (pass the seq through the request), retry a failed load
after the stream's retry delay, and refetch once when the stream reopens after a drop. Vitest: a failing `/graph` then
a succeeding one shows the new note without another event; a failed first load recovers on its own.

### L3. An answer already in flight when a top-up starts ends it early, and the new notes stay unsaved. CONFIRMED (by reading)
`ui/src/components/GraphScreen.tsx:165-171`, `:206-227`, `docs/events.md:97-98`.

"Never while a layout is running: the request waits for it" holds for requests not yet sent. Two requests can be in
flight (a change fires the timer, a second change a second or more later fires another before the first answers; a
5,000-note answer over a phone link takes long enough). The first answer starts a top-up; the second lands during it,
`incoming` changes, the cleanup stops the run without `onDone`, and the next `incoming` counts the half-settled notes as
placed (it takes positions from the graph on screen once `placedOnScreen`). If the second answer adds nothing new, the
budget is 0: the notes stay where the run stopped, `savePositions` isn't called, and a reload lays them out again.

**Fix.** Don't arm a new fetch while one is in flight (keep the pending change for when it answers), or treat the
notes of an interrupted top-up as still unplaced in the next `incoming` (remember the `moving` set until `onDone`).

### L4. A rename drops the pick and the local graph's centre, and a note without an id loses its place. CONFIRMED (by reading)
`ui/src/components/GraphScreen.tsx:97`, `:293-299`, `ui/src/graph/model.ts:49-61`, `docs/events.md:98`.

Nodes are keyed by path, and `selected` holds a path. When the picked note is renamed (which the live check did to
notes agents were on), the merge drops the old key: the focused panel falls back to the agents list, local mode falls
back to the whole graph, and the summary's "around …" disappears. The live check's row 10 picked the note after the
rename, so it didn't see this. Separately, positions are kept by note id "so a rename keeps a note's place", but a
note without an `id` (any note made outside Praetorium and not migrated with `prae migrate note-ids`) is keyed by path
and starts again as unplaced after a rename.

**Fix.** On a merge, carry the pick across a rename: if `selected` is gone and a node with the same `noteId` exists,
pick that one (and the same for `centreOn`). For notes without an id, map the old path to the new one from the
`rename` event's `renamed_from` before the merge. Say in the spec that the place is kept by id.

### L5. An edit made outside Praetorium shows on the graph as an agent named "external" reading. CONFIRMED (by reading)
`ui/src/events.ts:89-90`, `:182`, `ui/src/presence.ts` (`presence`), `src/praetorium/history.py:31`.

`external_change` is recorded under the reserved agent `external`, role `watcher`. The presence rule makes any kind
not in `EDITING` "reading", so an Obsidian edit, or a `git pull`, puts a green reading ring on the note for 20 s and
lists "external — Reading" under "Agents at work" and in the focused panel. The rule came with Task 3a; on the graph it
reads as "an agent is on this note", which it isn't, and the reading/editing distinction is the wrong way round.

**Fix.** Either leave reserved agents (`external`, `praetorium`) out of rings and the agents-at-work list, or draw an
outside change as its own short mark (a flash on the note, which 3h plans anyway). Add a case to
`tests/fixtures/presence/cases.json` if the rule changes on both sides.

### L6. Freshness ignores some date shapes and depends on the browser for others. CONFIRMED (probe)
`ui/src/graph/view.ts:146-151`.

A 10-character `updated` gets `T00:00:00Z` appended, so only `YYYY-MM-DD` works at that length: `01/06/2025`,
`2025/06/01` or `06.01.2025` become `NaN` and are never judged old (probe: `isStale("01/06/2025", 2026-12-09)` is
false). Other lengths go to `Date.parse` as written, which is implementation-defined for non-ISO strings: `2025-6-1`
and `June 1, 2025` are old in Chromium but may be `NaN` in Safari, so a phone and a desktop can tint different notes.
The engine passes `updated` through as written (`http-api.md`).

**Fix.** Accept `YYYY-MM-DD` (optionally with a time) by a regex and treat everything else as undated, the same in
every browser; say so in `docs/events.md`. Vitest cases for the shapes above.

### L7. Accessibility: notes can't be picked from the keyboard, and the dialog and panel lose focus. CONFIRMED (by reading)
`ui/src/components/GraphScreen.tsx:462-467`, `GraphPanel.tsx:98-144`, `:163`, `NoteDialog.tsx:62`, `overlay.ts:110-112`.

- The graph is a `role="img"` canvas. A keyboard or screen-reader user can reach only notes an agent is on (Active
  notes, Agents at work) and, from there, their links. There is no way to pick any other note (no search box or list of
  notes), so the side panel, Open note and local mode are out of reach for most of the vault.
- Picking a note from the agents list unmounts the focused button: focus falls to `<body>`, and nothing announces that
  the panel now shows the note. The back button does the same in reverse.
- `NoteDialog` says `aria-modal="true"` but doesn't trap focus: Tab from its Close button leaves the dialog for the page
  behind it.
- Reading and editing rings differ only by color (green and amber, both solid); waiting has a dash and an hourglass.
  The legend shows the same colors. WCAG 1.4.1 asks for a second cue.

**Fix.** A "find a note" field in the panel or the Display panel (a filtered list of titles that picks); move focus to
the focused note's heading on pick and back to the triggering control on clear; a focus trap in the dialog (or the
native `<dialog>` with `showModal()`); a second cue for editing (a thicker or double ring, or a pencil glyph as waiting
has its hourglass).

### L8. Small things
- **The walk memory grows for the life of the page** (`GraphScreen.tsx:260`, `presence.ts:107-116`): `seenWalks` keeps
  every walk's seq forever. At a walk a second that's tens of thousands of entries a day on a wall display. Prune
  entries older than `ARRIVAL_WINDOW_MS + PULSE_MS` on each call.
- **Local mode with neither direction** (`GraphDisplay.tsx:291-304`, `view.ts:165-182`): "Links out" and "Links in"
  can both be off, which shows the picked note alone with no hint why. Disable the second checkbox when the first is
  off, or say so in the help line.
- **The last `/graph` text outlives sign-out** (`api.ts:82`): the module keeps the 2.6 MB answer (and its object) after
  the reader signs out. Clear `lastGraph` on sign-out.
- **A trap for later edits** (`view.ts:237-239`): sigma 4.0.6 treats `eachEdgeAttributesUpdated` *without* hints as
  "layout unchanged" (`sigma.esm.js:2133-2145`, `skipIndexation: true`), the opposite of nodes, so a future
  `updateEachEdgeAttributes` after an `addEdge` would throw "can't be repaint" for the new edge. Add that to the comment,
  and extend the "never issues a bulk update" test to edges.
- **`PLAN.md` carries the 2026-12-09 renumbering** (3d–3l, issues #43–#45) and a new settled decision. They are owner
  decisions, but they aren't Task 3c; name them in the gate commit's description so the history says where they came
  from.
