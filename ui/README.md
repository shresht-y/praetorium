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
```

- **Node** 22.18 or later (the check scripts are TypeScript run by Node itself).
- **TypeScript** stays on 6.0 until typescript-eslint supports 7.
- **Licences** (`scripts/check-licences.ts`): anything in the bundle must be permissive (MIT, ISC, BSD, Apache-2.0,
  OFL, …); build and test tools may also be MPL-2.0 or CC-BY, since they are never distributed.
- **Size** (`scripts/check-size.ts`): `ui_dist` stays under 4 MB (owner decision 2026-12-06).
- **Browser tests** (`e2e/`, Playwright, Chromium) run the built UI against a fake engine in plain Node
  (`e2e/fake-engine.ts`): it serves `ui_dist`, signs in with the token in `e2e/constants.ts`, and answers `/health`,
  `/sync`, `/agents` and `/events`. Its events are a recording of the real engine's stream while three agents work on
  a copy of `eval/vault` (`e2e/fixtures/events.json`), replayed at the recorded pace with new `seq` and `ts`.
  Record it again when the event shape changes: `uv run python tools/record_events/record_events.py` from the
  repository root.
