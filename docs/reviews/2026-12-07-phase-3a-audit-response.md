# Response to the Task 3a audit

This answers `2026-12-07-phase-3a-audit.md`, finding by finding. Every finding is accepted and fixed; none is
disputed. The owner approved the plan: the mediums and L3 in increment 8 (54b34e2), the lows in increment 9.

**How the fixes were checked:**
- Each fix has a regression test named after its finding. Python tests are called `test_<finding>_…`; Vitest and
  Playwright tests start with the finding's id ("M2: …").
- Some fixes were also checked the other way: with the fix undone (the source files stashed, the tests kept), their
  tests fail.
  - L1: the Playwright test, against a build without the fix.
  - L5: the pytest test.
  - M1: the tests can't even import without it.
- The others weren't undone one by one. Their tests reproduce what the audit observed, and assert the opposite:
  - M2, M3 and L3: the Vitest cases set up states the old code reached. For M2, the audit's probe gave
    `scribe: editing`; the new test asserts `scribe: idle` for the same input.
  - L2 and L6: the tests set up the audit's cases (a foreign `sessions` file, a chunked sign-in, an `inbox` layout,
    a 401 at startup), which the old code mishandled as the audit describes.
- L4's check was itself checked: with `img-src 'none'` in the fake engine's policy, the favicon is blocked and the
  smoke test fails on the console report.

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 the sign-in cookie isn't scoped to the engine's port | Fixed (a); (b) documented, with HTTPS in the Backlog | **(a)** The cookie is `praetorium_session_<port>`, the port the request came in on (`sessions.cookie_name`; every listener of an engine shares the port). `_cookie` reads only that name, sign-in sets it and sign-out clears it. **(b)** Over plain HTTP there is no full fix, as the audit says. `docs/http-api.md` now says the browser sends the cookie to every service on the hub's host name, so untrusted web services shouldn't run there; the "only pages the engine served" sentence is corrected to pages that send an `Origin`. HTTPS (`tailscale serve`, then `Secure` and `__Host-`) is noted on Backlog issue #34, the easier sign-in, which already weighs `tailscale serve`. **The optional hardening** is done too: a request the cookie opens is refused `403` when its `Sec-Fetch-Site` is neither `same-origin` nor `none`. Tests: `test_m1_two_engines_on_one_host_keep_their_own_sign_ins` (two daemons, separate token files, one cookie jar: both stay signed in, one's cookie opens nothing on the other, and signing out of one clears only its own); `test_m1_a_cookie_request_another_site_or_port_made_is_refused` (4 cases, and the bearer token is unaffected). The fake engine and the smoke test use the per-port name. |
| M2 a replayed event sets the clock skew, and idle agents show as active | Fixed | The event-gap estimate is gone. `api.ts` takes the engine's clock from the `Date` header of every answer: the midpoint of the request's send and receive times, against the middle of the header's second. The status poll asks at least every 15 s, so a clock corrected on either side is followed. `usePresence` reads `engineSkewMs()` on each tick. One-second resolution against a 20 s rule, as the audit suggests; `/health` is unchanged. Tests (Vitest): "M2: a replayed event doesn't make an idle agent look active" (the audit's probe: a `lease` 180 s old on a fresh stream gives `scribe: idle`), and "M2: the engine's clock comes from its Date header, and follows a correction" (40 s, then 10 s, each within 0.5 s). |
| M3 a sign-out that fails shows the sign-in screen while the session lives on | Fixed | `signOut` counts only the engine's answer: a `200`, or a `401` (no session). Anything else keeps the shell and shows "Couldn't sign out: <reason>. Try again." in the breadcrumb bar (`role="alert"`). The failure is caught, so nothing escapes `void signOut()`. Test (Vitest): "M3: a sign-out that fails keeps the shell and says so; trying again signs out" (a network error, then a 502, then success). |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 after the last pane is closed, the rail can't reopen the current screen | Fixed | The shell counts picks (`picks`), and the dock shows the screen again whenever the count changes, so picking the current screen reopens its pane. Test (Playwright): "L1: closing the last pane, then picking its screen in the rail, opens it again". |
| L2 the sessions file is named `sessions` and replaces any file there | Fixed | The file is named after the token file: `<token file>.sessions` (`sessions.sessions_path`; `tokens.sessions` by default). Before replacing the file, the engine checks that its first line is the sessions header (or that it is empty or missing). If it isn't, the sign-in answers `500 internal`, says why ("… isn't a praetoriumd sessions file, and the engine won't replace it …"), and logs it; sign-out works the same way. Sessions in an old `sessions` file aren't carried over: browsers sign in once more. The spec is updated. Test: `test_l2_the_sessions_file_is_named_after_the_token_file_and_never_replaces_another`. |
| L3 F1: a revoke or a sign-out elsewhere takes 3–4 s to reach an open page | Fixed (increment 8) | Client only, as suggested. On a stream error while the browser is reconnecting by itself, the client asks `GET /session` at once, once per drop, and signs out if it says so; otherwise it leaves the browser to reconnect. During an engine outage the request fails and is ignored. Tests (Vitest): "L3: a stream the engine ends because the session ended signs out at once, not after the retry", and "L3: a drop while still signed in asks once, then leaves the browser to reconnect". The smoke test's limit went from 5 s to 1.5 s. |
| L4 no test runs the real bundle under the engine's CSP | Fixed | The policy is copied into `ui/e2e/fixtures/csp.json`, which the fake engine reads and sends on the page with `X-Frame-Options: DENY`; every file also gets `nosniff`. `test_l4_the_fake_engine_sends_the_engines_csp` keeps the copy equal to `server.UI_CSP`. Every smoke test now fails if the browser reports a Content-Security-Policy violation on the console, and the first one asserts the page carries the policy. |
| L5 other methods answer `501`, not `405` | Fixed | `HEAD` goes through `_dispatch`: on the UI's paths it answers as `GET` without the body, and elsewhere it gets `405` or `401`, without a body. `PUT`, `PATCH`, `OPTIONS`, `TRACE` and `CONNECT` get `405 method_not_allowed`, after the body is skipped as for any refused request. `/session` refuses methods other than GET, POST and DELETE. The spec says so. Test: `test_l5_head_answers_like_get_and_other_methods_are_405_not_501`, on one kept-alive connection, so an answer that wrongly carried a body would garble the next one. |
| L6 smaller points | Fixed | **Layouts:** a saved layout naming a screen that isn't built yet is dropped (`isScreenId(x) && screen(x).available`); the layout test adds an `inbox` case. **Startup errors:** a failure at startup no longer leaves "Connecting to the engine…" on screen. A `401` shows the sign-in, and anything else shows "Can't reach the engine" with Try again (test: "L6: a session check answered 401 shows the sign-in, not 'Connecting…' for good"). **Sign-in without a length:** without a `Content-Length`, a sign-in is `400 usage` "Send the sign-in with a Content-Length …" (test: `test_l6_a_sign_in_without_content_length_is_a_usage_error`). **The fake's sign-out cookie** now carries `HttpOnly; SameSite=Strict`, as the engine's does (increment 8). |

## Outside these changes
- **`test_stream_cap_and_shutdown` (#18):** already a Backlog issue. It passed in the audit's run and in this work's.
- **The sessions file's `(mtime_ns, size)` stamp:** answered in the docs. As the audit says, two writes by another
  engine within one timestamp tick, keeping the size, leave a cache stale only on a filesystem with coarse times; on
  NTFS and ext4 the times are in nanoseconds. Each engine's own writes reset its cache, and the stale window ends at
  the next write. The module's docstring already says two engines signing in at the same instant may lose a line;
  this is the same class of race, and it isn't worth a content hash on every check.
- **The watcher test that failed once in increment 8** (`test_daemon_reports_outside_edits_and_serves_them`):
  - Not reproduced: 100 runs of `test_watcher.py` with `test_server.py`, four at a time, with a full suite run
    alongside, plus three more full runs.
  - The test now explains a timeout: whether the edit is on disk, the watcher's baseline for the note, and the last
    events.
  - It's Backlog bug #35, where a failure in CI or locally gets linked.
