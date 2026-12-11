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
- **Size** (`scripts/check-size.ts`): `ui_dist` stays under 4 MB (owner decision 2026-12-06).
- **Browser tests** (`e2e/`, Playwright, Chromium) run the built UI against a fake engine in plain Node
  (`e2e/fake-engine.ts`): it serves `ui_dist`, signs in with the token in `e2e/constants.ts`, and answers `/health`,
  `/sync`, `/agents`, `/graph`, `/notes` (the summary tier), `/leases` and `/events`. Its graph and summaries are the
  real engine's answers for `eval/vault` (`e2e/fixtures/graph.json` and `summaries.json`, made by
  `uv run python tools/record_events/record_graph.py`; a Python test fails when they no longer match), and its leases
  follow the events played so far. Its events are a recording of the real engine's stream while three agents work on
  a copy of `eval/vault` (`e2e/fixtures/events.json`), replayed at the recorded pace with new `seq` and `ts`.
  Each test resets it first (`POST /__fake/reset`; with `?play=0` it stays quiet until `POST /__fake/replay`, for a
  test that must see the scene from its start once the screen is up; `POST /__fake/event` plays one event and
  `POST /__fake/graph` changes the graph, for a test that sets its own scene; `POST /__fake/burst` plays a list of
  events at a given rate). Record it again when the event shape changes:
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
  by hand on a GPU (Chromium with `--use-angle=d3d11 --enable-gpu` on Windows).
