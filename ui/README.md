# Praetorium hub UI

The browser UI the engine serves at `/app/` (Phase 3 in `PLAN.md`; the HTTP side is in `docs/http-api.md`,
"The hub UI" and "Signing in from a browser"). Vite, React and TypeScript, with npm.

The build goes to `src/praetorium/ui_dist/` and is committed, so `uv tool install` of the Python package serves the
UI without Node on the hub. CI builds it again and fails if the result differs: commit the rebuilt `ui_dist`
together with the source that made it.

```
npm ci                    # once, from package-lock.json
npx playwright install chromium   # once: the browser the browser tests run in
npm run check             # lint, types, unit tests, build, licence and size checks, browser tests: before every commit
npm run e2e               # the browser tests alone, against the last build
npm run dev               # hot reload at http://localhost:5173/app/, API calls proxied to PRAETORIUM_URL
                          # (default http://127.0.0.1:7341)
npm run tokens            # after changing a preset's seeds or the derivation (src/theme/): rewrites the derived
                          # colors in src/styles/tokens.css, which a test keeps equal to the derivation
```

- **Themes** (Task 3d, `src/theme/`): a preset is six seed colors and a heading font; every color token is derived
  from them and must pass the readability checks (`readability.ts`), which the tests run on every preset.
  `tokens.css` holds the default, Synapse. Until Settings › Appearance (Task 3l) saves a choice, another preset is
  picked for one visit with `?theme=<id>` on the page address: `synapse`, `grey-matter` or `brainbow`, in any
  letter case; anything else is Synapse. It isn't saved: moving to another screen keeps the preset on the page
  but drops `?theme=` from the address, so a reload after that shows Synapse.

- **Node** 22.18 or later (the check scripts are TypeScript run by Node itself).
- **TypeScript** stays on 6.0 until typescript-eslint supports 7.
- **Licences** (`scripts/check-licences.ts`): anything in the bundle must be permissive (MIT, ISC, BSD, Apache-2.0,
  OFL, …); build and test tools may also be MPL-2.0 or CC-BY, since they are never distributed.
- **Licences without a licence field:** a package whose `package.json` names none is allowed by its own licence
  file, which the check reads (`LICENCE_FILES`). One excluded from the bundle (`NOT_BUNDLED`) must stay out of it: the
  check fails if its marker shows up. Mermaid's ELK layout (`elkjs`, EPL-2.0 or GPL-3.0) is replaced by
  `src/notes/no-elk.ts` (`vite.config.ts`).
- **Size** (`scripts/check-size.ts`, owner decision 2026-12-13, replacing 2026-12-06's single 4 MB cap): two budgets.
  The scripts and styles every page loads (the files `index.html` names and what they import statically) stay under
  1.5 MB; the fonts those styles name aren't counted, and their total is printed beside it. Libraries loaded when a
  note needs them (Shiki, Mermaid, and d3-force on the graph's first drag: `LAZY` in `vite.config.ts`) must not reach it. All of
  `ui_dist` stays under 8 MB. The budgets are there to keep the hub from bloating: raise one when a feature is worth
  it, in its own decision.
- **Browser tests** (`e2e/`, Playwright, Chromium) run the built UI against a fake engine in plain Node
  (`e2e/fake-engine.ts`): it serves `ui_dist`, signs in with the token in `e2e/constants.ts`, and answers `/health`,
  `/sync`, `/agents`, `/graph`, `/notes` (the summary tier, and the full tier with `render`), `/notes/{note}/backlinks`
  (`e2e/fixtures/backlinks.json`), `/versions` (the notes the events played so far wrote), `/files` (agents' avatars
  and the render fixtures' image), `/leases`, `/search` (`e2e/fixtures/search.json`: the real engine's answers to the
  searches the e2e tests make, and to every message of `eval/recall.toml` as a search and as recall) and `/events`.
  Its graph, notes and searches are the real engine's answers for `eval/vault` (`e2e/fixtures/graph.json`,
  `summaries.json`, `notes.json` and `search.json`, made by
  `uv run python tools/record_events/record_graph.py`; a Python test fails when they no longer match), and its leases
  follow the events played so far. It also answers the render fixture vault's notes (`tests/fixtures/render`, from
  `src/notes/fixtures/render.json`, the same recorder) and its image, by URL only: they aren't in its graph. Its events are a recording of the real engine's stream while three agents work on
  a copy of `eval/vault` (`e2e/fixtures/events.json`), replayed at the recorded pace with new `seq` and `ts`.
  Each test resets it first (`POST /__fake/reset`; with `?play=0` it stays quiet until `POST /__fake/replay`, for a
  test that must see the scene from its start once the screen is up; `POST /__fake/event` plays one event and
  `POST /__fake/graph` changes the graph, for a test that sets its own scene; `POST /__fake/note` (`{path, text}`)
  serves a note with that text in the reading view, for what the fixture vaults shouldn't hold, such as hostile
  diagrams; `POST /__fake/burst` plays a list of events at a given rate). Record it again when the event shape changes:
  `uv run python tools/record_events/record_events.py` from the repository root.
- **Performance** (`e2e/performance.spec.ts`): the live graph over a generated vault of 5,000 notes and 20,000
  links (`e2e/generated-vault.ts`, seeded, so every run sees the same one) must draw within 3 s and keep every frame
  under 50 ms while agents' events arrive at 50 a second. Headless Chromium draws WebGL in software (SwiftShader),
  where one redraw of 20,000 links takes about 200 ms, so the burst changes presence only, which the overlay draws
  without redrawing sigma, and the graph refetches that come back unchanged (a `304`: `/graph` carries an `ETag`).
  Then a note arrives each second while the agents keep at it: the main thread's work for each changed answer
  (building the new model, merging it in, copying the graph for the top-up; each timed with `performance.measure`,
  `src/graph/timing.ts`) must stay under 50 ms, or 150 ms on CI, whose shared runners do the same work 2-3 times
  slower. To hold the code to one standard there too, `src/graph/cost.test.ts` times each of those steps against a
  plain graphology build of the same graph on the same machine, and fails a step that takes more than its multiple
  of it (`COST_LIMIT`). Frames there aren't held to a budget, since a change to the graph redraws sigma: measure those
  by hand on a GPU (Chromium with `--use-angle=d3d11 --enable-gpu` on Windows). A drag of a hub note (Task 3h) is
  held to the same main-thread budget: starting it, and each frame of the physics while it is held and while it
  floats to rest (`praetorium:drag-start`, `praetorium:drag-tick`; the first 40 steps of the float). That times the
  physics, not sigma's redraw of the moved notes, which in headless Chromium's software drawing takes far longer than
  on a GPU: the drag's frames are measured by hand, like the others. CI runs the browser tests on Linux only:
  Windows' runner did the same work about 5 times slower and stalled at random (a drag step whose physics took under
  1 ms took 130 ms; 2026-12-16), so its timings measured the runner. On a GPU (an AMD RX 9070 XT, 2026-12-16, the Task 3h audit) a hub dragged in
  the 5,000-note, 20,000-link vault held 60 fps, a median frame of 16.7 ms. The renders that restyle the notes are
  held to the budget too, at each step of a hover focus's fade and of the zoom labels follow (`praetorium:restyle`, timed from sigma's `beforeRender`
  to `afterRender`). Restyling is the costly part of a render (about 0.4 ms without it, 10 ms with it at 5,000
  notes), and the links' styles read no graph state, so it never restyles all 20,000 of them. So is making the folder
  regions again, at the load and as a drag moves notes (`praetorium:regions`: the grid and its image), and placing their
  names again as the zoom changes (`praetorium:region-labels`).
