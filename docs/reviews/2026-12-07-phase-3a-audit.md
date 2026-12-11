# Task 3a audit: app shell, browser sign-in and the UI toolchain

Date: 2026-12-07. Scope: issue #24's changes on `phase-3-hub-ui`, `git diff 950dda3 22ed217`:
- `c07c483` (Task 3a, increments 1–7): `sessions.py`, the sign-in, cookie, UI serving and keep-alive changes in
  `server.py`, the UI in `ui/` (with the Playwright fake engine in `ui/e2e/`), the committed `ui_dist`,
  `tools/record_events/`, the CI `ui` job, and the specs in `docs/http-api.md` and `docs/events.md`;
- `22ed217`: the `Watcher.catch_up` race fix and its test.

Not covered: `0e63e09` (a workflow note). Every `file:line` refers to `22ed217`; the working tree was clean at
`0e63e09` throughout, and differs from `22ed217` only in `docs/engineering/workflow.md`.

**Method.**
- I read issue #24 (the plan, the answers and the seven increment reports), the live check report
  (`local/task3a/report/report.md`), every changed source file, and the code they lean on (`tokens.py`, the route
  table and `_stream`/`_replay` in `server.py`).
- Probes ran from a scratch folder outside the repo, against this tree's code:
  - a Node script that drives `ui/src/events.ts` with a stubbed `fetch` and a fake `EventSource` (M2);
  - the fake engine (`ui/e2e/fake-engine.ts`) on two spare ports, with the built `ui_dist`, in a browser (M1, L1);
  - Python scripts against `SessionStore` and a `Daemon` on a fixture vault copy (L2, L5).
- I changed nothing in the repository but this file. `npm run check` rebuilt `ui_dist` in place; `git status`
  stayed clean afterwards, so the committed build is what the source makes.

**Summary.** 9 findings: **0 high, 3 medium, 6 low**.
- The engine side is sound where it matters most: the cookie can't write, lease or reach `/mcp`, a wrong bearer
  isn't rescued by the cookie, cross-origin pages are refused, revocation and sign-out end sessions and streams,
  and `/app/` serves nothing outside `ui_dist`.
- The weak spots are at the edges of the cookie and in the browser:
  - M1: the cookie isn't scoped to the engine's port. A second engine on the same host signs the browser out of
    the first (CONFIRMED), and every other web service on the hub's host name receives the session secret;
  - M2: the clock-skew estimate taken from a replayed event makes idle agents show as `editing`/`reading` for as
    long as the replay was late (CONFIRMED);
  - M3: a sign-out that fails still shows the sign-in screen, while the session lives on for up to 30 days.
- F1 from the live check (revoke takes 3–4 s to reach an open page) is worth fixing, cheaply, in the client (L3).

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **The cookie opens GETs only.** `_authorize` (`server.py:966-991`) lets the cookie through only for `GET` and
  never for `["mcp"]`; every other method answers `401` after reading out at most `UNAUTH_DRAIN`. The route table
  has no `GET` that writes or takes a lease (`server.py:472-482`; `GET /leases` lists). When an `Authorization`
  header is present, the cookie is never looked at, as `docs/http-api.md` says.
- **CSRF.** The cookie is `SameSite=Strict`, opens no state-changing route, and `POST`/`DELETE /session` check
  `Origin` before reading the body (`server.py:1049`). Browsers send `Origin` on every `POST` and `DELETE`, so a
  login-CSRF (a page signing the browser in with the attacker's token) is refused `403`.
- **DNS rebinding.** `same_origin` accepts a page whose `Origin` matches its own `Host`, so a rebinding page
  passes the check, but it has no cookie for the engine's name and can't sign in without the token. The reasoning
  in the docstring is right.
- **Session storage.** Only SHA-256 digests of the secret are stored; lookups compare in constant time over every
  entry (`sessions.py:111-125`); every check also asks the token file, so a revoke ends sessions with no restart.
  The cap keeps the 63 newest valid sessions plus the new one.
- **Streams end when their credential goes.** `_live` asks `allowed()` at least every `CREDENTIAL_CHECK_S`, with
  the credential captured at the start of the stream, so a stream can't outlive a sign-out, expiry or revoke by
  more than about two seconds (one check interval plus one `get(timeout=1.0)`).
- **Serving `ui_dist`.** Path segments come from `unquote` after the split (`server.py:1074`), so an encoded `/`
  or `\` is caught by `UNSAFE_IN_NAME`; `..`, hidden names and drive letters are refused; the resolved path must be
  inside the resolved root, which covers links and junctions. A missing asset is `404`, never the page. The page
  gets the CSP and `X-Frame-Options`; every file gets `nosniff`. The redirect target is fixed (`/app/`), so no
  open redirect.
- **The keep-alive stop fix.** The idle loop in `_Deadline.readinto` returns `0` only before the first byte of a
  request; once a byte has arrived, `idle` is cleared and the request is read to the end under the normal deadline.
  The two tests cover both sides.
- **`Watcher.catch_up`.** Looking at the files before reading the history means the baseline (`_seen`) is never
  newer than what was judged. Walked through the three orders (outside edit before the look, between the look and
  the history read, after the read): each is either reported now or seen by the next poll; a Praetorium write in
  between is filtered by `_record`'s re-check under the vault lock. The new test forces the race.
- **The event client's resume.** `/events?last_id=<newest backlog seq>` replays exactly what came after the
  backlog; on the browser's own reconnect the `Last-Event-ID` header wins over the stale query (`server.py:1198`),
  so a long-open page doesn't replay from where it started. Dedupe by `seq` and the generation guard on `begin`
  and `recover` hold under `StrictMode`'s double effect. Event `ts` values have a fixed shape
  (`timespec="milliseconds"`, `history.py:64`), so the text comparison in `sight` orders them correctly.
- **The committed build.** A fresh `npm run build` here gave byte-identical files (`git status` clean), and the CI
  job fails on any changed or extra file under `ui_dist`.
- **Repository rules.** The engine runtime stays standard library only. No personal paths, names or vault content
  in the diff: the recording uses `eval/vault` and the `hub.example.ts.net` test name, and the recorder refuses to
  write an event naming its temporary folder.

---

## Medium

### M1. The sign-in cookie isn't scoped to the engine's port: another engine on the host replaces it, and other services on the host receive it. CONFIRMED
`server.py:1067` (`Set-Cookie`), `server.py:1054`, `sessions.py:33` (`COOKIE`), `docs/http-api.md:154-164`.

Browsers scope cookies by host, not port (RFC 6265, §8.5), and `SameSite` treats every port of a host as the same
site. So `praetorium_session` on `hub:8765` is also the cookie for `hub:<any port>`.

**(a) Two engines on one host sign each other out.** Probe: two fake engines on `127.0.0.1:4799` and `:4798` in one
browser. Signed in on 4799, then `POST /session` on 4798 (`201`). Afterwards `GET /session` on 4799 says
`signed_in: false`. The same happens with real engines that don't share a token file, which is exactly the live
check's setup ("a temporary engine on its own port and token file"), and a likely one for anyone running a test
engine next to the hub's. The first engine's session line also stays valid until it expires: the browser lost the
secret, but nothing ended the session. Engines that share a token file share the sessions file, so the cookie
works on both and this doesn't show; the spec doesn't say that sign-ins on one host otherwise collide.

**(b) Every other web service on the hub's name gets the secret.** Any page or API the user opens on
`http://<hub>:<other port>` (a dev server, a dashboard, another self-hosted tool) receives
`Cookie: praetorium_session=<secret>` with every request, for 30 days. Whoever can read that service's logs or
headers can replay the secret with plain HTTP and no `Origin`, and read every note, search, the graph and the
versions. And a page on another port can make no-CORS `GET`s (`<img>`, `<script>`) that carry the cookie and no
`Origin`; the answers are unreadable, but they run (a search through `<img src>` is recorded as a `guest` event). `docs/http-api.md:161-163` says the `Origin` check means "only pages the engine served can use
or change the sign-in", which isn't so for requests without an `Origin`.

**Fix.**
- Name the cookie per engine: `praetorium_session_<port>` (the port the request's `Host` names, or the listen
  port). That fixes (a). Read only that name in `_cookie`, and clear only that name on sign-out. A test signs in to
  two daemons on one host with one cookie jar and checks both stay signed in.
- For (b) there is no full fix over plain HTTP: `Secure` and the `__Host-` prefix need HTTPS. Say it plainly in
  `docs/http-api.md` ("The cookie"): the browser sends it to every port on the hub's name, so don't run untrusted
  web services there; correct the "only pages the engine served" sentence to "pages that send an `Origin`". Put
  HTTPS (`tailscale serve`, then `Secure; __Host-`) in the Backlog as the real fix.
- Optional hardening: when a request the cookie opens carries `Sec-Fetch-Site` other than `same-origin` or `none`,
  refuse it `403`. Browsers send it only to trustworthy origins (HTTPS, `localhost`), so it helps on loopback,
  not on the tailnet name.

### M2. A replayed event sets the clock skew, and idle agents then show as active. CONFIRMED
`ui/src/events.ts:140-143`, `ui/src/presence.ts:246-251`.

`receive` takes the skew as the smallest gap ever seen between an event's arrival and its `ts`. The comment assumes
the smallest gap is a live event; but the first event a page's stream carries can be a replay. The estimate then
starts at the replay's age and only shrinks when a live event arrives. Until then, every age is too small by that
amount, so agents whose last event is minutes old count as within 20 s.

Plausible ways in: a phone opens the hub and locks before any event arrives, agents work for a few minutes, the
phone wakes and its stream reconnects with `Last-Event-ID`; or the engine is down while direct-mode writes happen,
then the page reconnects. Both replay first. Once the agents go quiet, nothing corrects it, and the screen shows
them `editing` or `reading` while they are idle.

Probe (stubbed `fetch`, fake `EventSource`, this tree's `events.ts` and `presence.ts`): empty backlog, stream open,
then one `lease` event whose `ts` is 180 s old:

```
skewMs 180074
presence [ 'scribe: editing' ]
```

The engine's `presence` for the same agent says `idle`.

A smaller effect of the same rule: the estimate can only go down, so a device clock corrected forward after the
first event leaves the old skew in place, and agents go idle early by the correction.

**Fix.** Take the engine's clock from the engine rather than from events: the `Date` header of the backlog
`GET /events` and of each `/health` poll (same-origin, so readable; one-second resolution is plenty for a 20 s rule),
updated on every poll so it follows clock corrections. If finer resolution is wanted, add `now` to `/health` (a
spec change). Keep the event-gap estimate out, or use it only to refine within a second of the header's value.
Test: the probe's case gives `idle`; a clock moved forward after start is followed within one poll.

### M3. A sign-out that fails shows the sign-in screen, and the session lives on. CONFIRMED (by reading)
`ui/src/App.tsx:134-140`, `ui/src/components/TopBar.tsx:140`.

`signOut` sets `signed-out` in `finally`, whatever `DELETE /session` did. If the request fails (the engine is
restarting, the tailnet dropped, a proxy answers 502), the page shows the sign-in screen but the cookie is still
valid: it is `HttpOnly`, so the page can't clear it, and the engine still has the session line. On a shared or
borrowed machine the user walks away believing they signed out; a reload opens the shell again, for up to 30 days.
This is the acceptance criterion "signing out ends it". The rejection also escapes `void signOut()` as an
unhandled promise rejection.

**Fix.** Catch the failure: stay in the shell and say "Couldn't sign out: <reason>. Try again." (or show the
sign-in screen with that warning and a retry). Only a `200` from `DELETE /session` (or a `401`, meaning there is
no session) counts as signed out. Vitest: `DELETE /session` failing keeps the shell and shows the message; a
retry that succeeds shows sign-in.

---

## Low

### L1. After the last pane is closed, the rail can't reopen the screen it marks as current. CONFIRMED
`ui/src/components/Shell.tsx:26-31`, `ui/src/components/DockWorkspace.tsx:203-214`.

Closing the only pane leaves dockview with no active panel; `onDidActivePanelChange` gets `undefined` and `active`
stays on the closed screen. Clicking that screen in the rail calls `select(id)` with the same id: `setActive` is a
no-op, so the effect on `[active]` never runs and `showScreen` isn't called. In the browser (fake engine, 4799):
signed in, closed the Live graph tab, clicked Live graph in the rail. The page stayed on "Pick a screen in the
rail.", with Live graph still marked current in the rail and the breadcrumb. Any other screen opens, and a reload
recovers.

**Fix.** Let a rail click always reach the dock: have `select` call a `show(id)` the workspace registers (or bump a
counter alongside `active`), or set `active` to `null` when the dock has no panel. Test (Vitest or Playwright):
close the last pane, click its rail button, the pane is back.

### L2. The sessions file is named `sessions` next to whatever `--token-file` names, and replaces any file already there. CONFIRMED
`server.py:530`, `sessions.py:85-93`, `docs/http-api.md:165`.

`--token-file` and `PRAETORIUM_TOKEN_FILE` may point anywhere, such as a shared config folder. A browser sign-in
then rewrites `<that folder>/sessions` from scratch, keeping only lines that parse as sessions. Probe: a folder
holding another tool's `sessions` file and a token file `praetorium-tokens`; one `SessionStore.start` later the
file holds only the session header and one session line. The other tool's data is gone.

**Fix.** Derive the name from the token file: `tokens.path.with_name(tokens.path.name + ".sessions")` (the default
becomes `tokens.sessions`), or keep `sessions` only for the default path. Also refuse to replace an existing file
whose first line isn't the sessions header. Update the spec; a test with a foreign `sessions` file next to a custom
token file.

### L3. F1: a revoke or a sign-out elsewhere takes 3–4 s to reach an open page. Fix it. CONFIRMED (by reading, matching the live check)
`ui/src/events.ts:98-101`, `server.py:1218`, `server.py:1255-1257`, `ui/e2e/smoke.spec.ts:74`.

When the engine ends a stream because its credential went, the browser sees an ordinary drop: `readyState` is
`CONNECTING`, so the client only shows *Reconnecting …* and waits for the browser's own retry (`retry: 2000`),
whose `401` then sends it to `recover`. That retry wait is about 2 s of the 3–4 s the live check measured; the rest
is the engine's check interval (up to about 2 s).

It is worth fixing: the cost is one request, and the gain is that a revoke, the security action, shows at once.
Suggested fix, client only: on the first `error` after the stream was open, ask `GET /session` straight away (in
parallel with the browser's retry); if it says signed out, go to `signedOut()`, otherwise leave the browser to
reconnect. During an engine outage the request just fails and is ignored. A Vitest case with the fake
`EventSource`; then tighten the smoke test's limit from 5 s to about 1.5 s, so it measures this path rather than
the retry. (Alternative on the engine: send a named `event: end` with a reason before closing, which needs a spec
change in `docs/events.md`; not needed if the client asks.)

### L4. No test runs the real bundle under the engine's CSP. CONFIRMED (by reading)
`ui/e2e/fake-engine.ts:106-123`, `tests/test_ui_serving.py:63`, `server.py` (`UI_CSP`).

The Playwright tests run the built UI against the fake engine, which sends no `Content-Security-Policy`; pytest
checks only that the header contains `script-src 'self'`. So the policy that actually protects the page is applied
to the real bundle only in manual live checks. A dependency update that adds an inline script, `eval`/`new
Function`, a web worker from a `data:` URL, or a font from a CDN passes CI, and the installed engine shows a blank
page.

**Fix.** Have the fake engine send the engine's exact CSP on the page. Keep it in one place: a pytest test can
assert that the string in `fake-engine.ts` (or a small shared JSON file both read) equals `server.UI_CSP`. In the
smoke tests, fail on any `securitypolicyviolation` event or CSP console error.

### L5. Methods other than GET, POST and DELETE answer `501` on the UI's paths, not `405` as specified. CONFIRMED
`server.py:851-858` (only `do_GET`, `do_POST`, `do_DELETE`), `docs/http-api.md:134`.

The spec says the UI's paths are "GET only (`405` otherwise)". Probe on `/app/`: `POST` → `405`, but `HEAD`, `PUT`
and `OPTIONS` → `501` from `BaseHTTPRequestHandler`, which never reaches `_ui`. `HEAD` is what some link checkers
and monitors send. (The API paths behave the same; that is older than Task 3a.)

**Fix.** Either add `do_HEAD`/`do_PUT`/`do_PATCH`/`do_OPTIONS` that go through `_dispatch` (and answer `HEAD` on
`/app/` like `GET` without the body), or say in the spec that unknown methods are `501`. A test for `HEAD /app/`.

### L6. Smaller points. CONFIRMED (by reading)
- `ui/src/layout.ts:259-261`: a saved layout is accepted if every panel names a screen id, but not checked for
  `available`, so a layout naming `inbox` (hand-edited, or saved by a later version and then downgraded) opens the
  Phase 4 placeholder in a pane. Use `isScreenId(x) && screen(x).available`.
- `ui/src/App.tsx:119-122`: an error that isn't an `EngineError` is re-thrown inside a promise's rejection handler,
  which leaves the page on "Connecting to the engine…" with only an unhandled rejection to show for it. Treat any
  failure as `unreachable`.
- `server.py:1056-1061`: a sign-in without `Content-Length` (a chunked body) is refused `413 too_large`, "at most
  4096 bytes", which misdescribes it. `411` or a `400 usage` saying `Content-Length` is needed.
- `ui/e2e/fake-engine.ts:195`: the fake's sign-out cookie lacks `HttpOnly; SameSite=Strict`, unlike the engine's;
  harmless, but the fake is meant to mirror it.

## Gate
From the repo root at `0e63e09` (the tree of `22ed217` plus a workflow note), Windows 11, with
`-p no:cacheprovider` and `--basetemp` in a scratch folder outside the repo:
- `ruff check`: all checks passed. `ruff format --check`: 117 files already formatted. `mypy`: no issues in 36
  source files.
- `pytest --cov`: **840 passed, 8 skipped, 0 failed; coverage 95.20 %** (the floor is 88 %), 316 s.
  `sessions.py` and `watcher.py` have no uncovered lines. In the new `server.py` code, only the two `OSError`
  branches of `_ui` are never run (`server.py:1021-1022`, a file that vanishes between the check and the read;
  `:1037-1038`, the client leaving mid-answer).
- `npm run check` in `ui/` (Node 24.19): lint clean, types clean (three projects), **Vitest 67 passed**, build
  byte-identical to the committed `ui_dist` (`git status` clean after it), licences: 252 packages, all allowed;
  size: 867.6 KB of 4096 KB; **Playwright 6 passed** (14.9 s).

None of the findings above is caught by the gate: each needs a test that doesn't exist yet.

## Outside these changes
- `test_stream_cap_and_shutdown` (#18), the known timing-sensitive test, passed in this run.
- The sessions file uses the same `(mtime_ns, size)` stamp as the token file to decide when to re-read. Session
  lines are fixed-width, so two writes by another engine within one timestamp tick (end one session, start
  another) leave the size unchanged and this engine's cache stale until the next write. With nanosecond
  timestamps on NTFS and ext4 this is very unlikely; noted for a filesystem with coarse times.
