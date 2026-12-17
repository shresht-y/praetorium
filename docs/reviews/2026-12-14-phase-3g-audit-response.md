# Response to the Task 3g audit

This answers `2026-12-14-phase-3g-audit.md`, finding by finding. On 2026-12-14 the owner approved three fix
increments (issue #29), each reported there:
- **Increment 7, the engine:** M1, L2, L7 and the engine's part of L8.
- **Increment 8, live rows:** M2.
- **Increment 9, the UI:** M3, M4, L1, L3, L4, L5 and L6, and the rest of L8.

All twelve findings are fixed. None is disputed. One fix differs from the audit's suggestion (L4), because the
suggested encoding doesn't survive the URL standard.

**How the fixes were checked:**
- **Each fix has a regression test named after its finding.** Python tests start `test_<finding>_…`; Vitest and
  Playwright tests start "<finding>: …".
- **Each fix was also checked the other way:** with it undone, its test fails.
  - **The engine:** M1, both parts of L2, and both parts of L7, each with its old code put back.
  - **The UI:** M2 (the log, the burst that skips past the feed, and an agent page's count), M3, M4 (both probes),
    L1, L3 (the kind menu and the link label), L4 (the link-out and the agent address) and L5. Both halves of L5 were
    undone in turn: the engine's clock, and the timer for a lock that runs out.
  - **Not undone in turn, as they can't pass on the old code:** L6's test asserts `aria-expanded` and a Close button
    that didn't exist. The M3 browser test was written from the audit's probe, which showed a blank hub on the old
    code.
- **Some tests cover behaviour that was already right,** so they pass on either version:
  - `test_l8_the_stream_matches_an_agent_in_any_letter_case_beyond_ascii` and the two new cases in the shared filter
    fixture (L8);
  - the L3 wording test: an unknown kind never reaches the lookup in `wording.ts`, so that change is defensive only.
- **The last full checks, on 2026-12-14, after increment 9:**
  - the Python gate (ruff, format, mypy, pytest): 1103 passed, 9 skipped, coverage 95.90%;
  - `npm run check` in `ui/`: Vitest 588 tests in 37 files, licences 432 allowed, every page 1462.5 KB of 1536 KB,
    Playwright 38 passed. The rebuilt `ui_dist` is in the tree.
- **A live re-check passed on 2026-12-15** on a fresh copy of the real vault. It is reported on #29, with its
  evidence in the git-ignored `local/`.
  - **It reran the first live check's script:** 48 of 48 checks.
  - **It checked each finding on the real engine and browser:** 31 of 31. M2 was checked with 600 reads by another
    agent while keeper's log and page stayed open; M3 with the log's code answered 404; L4 with an agent and a
    session named `..`; and L5 with a lease left to lapse.
  - **It needed no app changes.** It noted one thing outside the task: once, the engine refused a burst of
    connections opened at once. Repeat attempts didn't reproduce it. The owner had it filed as
    #51 (2026-12-15), to be fixed next, before Task 3h.

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 a non-ISO `since` on the stream sends its 400 inside a 200 stream | Fixed | `_stream` in `server.py` puts `since` through `utc_time` beside the `until`/`before` check, before the response starts. A bad one gets a plain `400 usage` with a JSON body. Test: `test_m1_a_stream_with_a_since_that_isnt_iso_is_refused_before_it_starts` (`since=yesterday`, and a time past the calendar's start). |
| M2 the log's and agent pages' live rows ride on the shell's 500-event feed | Fixed | A shared hook, `ui/src/activity/tail.ts` (`useLiveRows`, with the pure function `absorb`), keeps each screen's own rows: the engine's answer, then each newer event from the stream that the screen wants, added once, by `seq`. **The cap:** new events grow the log to at most 500 rows (`ROWS`) and an agent page to 1,000 (`HISTORY`), never below what pages already asked for. Past that, the oldest go: on the log, "Load older" brings them back; on an agent page, the cap note says its counts start at the oldest event it has. **A gap:** if the stream brought more than the feed kept between two looks, the screen asks `GET /events` again, keeping its rows until the answer comes, rather than leave a hole. `http-api.md` says so for both screens. The test stream (`ui/src/test/stream.tsx`) now keeps only the latest `FEED_SIZE` events, as the real feed does; that is why the old tests missed this. Tests: "M2: an event shown stays when 500 more arrive from other agents", "M2: when the stream brought more than the feed kept between two looks, the log asks the engine again", "M2: a session's count doesn't drop as the rest of the vault gets busy", and `absorb`'s own rules in `tail.test.ts`: once each, the cap, the gap, and "by seq, whatever the feed's order". |
| M3 a lazily loaded screen that fails to load blanks the whole hub | Fixed | `ScreenView` wraps each screen in `ScreenBoundary`, an error boundary keyed by the screen. It shows "This screen couldn't be loaded." in the screen's place, with why it may have happened, the error's message and **Reload** (`location.reload()`, which also gets a new build's page). The rail, the top bar and the other screens stay. No retry of the `import()`: `lazy` keeps the failure, and a new build needs the new page anyway. `http-api.md`'s **Loading** bullet says so. Tests: "M3: says so in its place, with Reload; what is around it stays" (Vitest, with a failing import), and the Playwright test "M3: a screen whose code can't be fetched says so in its place, and the hub stays (3g audit)" (the log's chunk answered 404, as in the audit's probe). |
| M4 going from one box to the next leaves the focus behind the new box | Fixed | The shell now holds one box state for the quick switcher, the palette and the edit-locks dialog (`Box` in `Shell.tsx`). It remembers where the focus was when the first box opened, and gives it back once the last one closes. A box that closes as another opens, such as the palette's "Show edit locks", keeps that place. The three boxes no longer restore the focus in their own cleanups, which is what took the focus from the new box. Tests: "M4: opened from the Commands button, the focus is in the dialog: Escape closes it and gives the focus back to the button" and "M4: from the Open a note button, then Ctrl+P, typing goes into the palette" (the audit's two probes). |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 the leases dialog isn't modal for the keyboard | Fixed | With one box state in the shell (M4), Ctrl+O replaces the dialog rather than opening over it. The dialog keeps Tab inside itself, going round its own buttons, as the palette and the switcher already did. `http-api.md`'s **Command palette** bullet gives the one-box and focus rules. Test: "L1: one box at a time: Ctrl+O over it replaces it, and Tab stays inside it". |
| L2 a time at the calendar's ends gives a 500, and a malformed IPv6 host a traceback | Fixed | `utc_time` catches `OverflowError` beside `ValueError`, so the result is the usual usage error. `check_template` wraps `urlsplit` and refuses the template with "--link run: not a URL (…)". Tests: `test_l2_a_time_past_the_ends_of_the_calendar_is_a_usage_error` (both ends, directly and over HTTP), and a new case `run=http://[::1/runs/{session}` in `test_a_template_the_hub_mustnt_use_is_refused`. |
| L3 names that are `Object.prototype` members are taken for known ones | Fixed | `Object.hasOwn` guards the Kind menu's `known` check, the link labels in `linksFor`, and the title lookup in `wording.ts`. Tests: "L3: a kind in the address named like a built-in of every object is shown as asked, not as All kinds", "L3: a link named like a built-in of every object keeps its own name", and the wording test, which is defensive only (see above). |
| L4 a value of `.` or `..` moves a link-out, and an agent page, to another path | Fixed, not as suggested | The audit suggested encoding the dots as `%2E`. The URL standard reads `%2e` and `%2e%2e`, in any case, as dot segments too, so no encoding of the value keeps it in place. Instead: **link-outs:** `fillLink` leaves a link out when its filled path has a `.` or `..` segment; the same value in the query is kept, and a value that only contains dots (`..x`, or the text `%2E%2E`, encoded to `%252E%252E`) is kept too. **Agent pages:** a name of only `.` or `..` gets the address `/app/agents?name=..`, which the browser doesn't resolve; every other name keeps its path segment, and `agentFromPath` reads both. `http-api.md` says so in **Link-outs** and **Agent pages**. Tests: "L4: a value of dots can't move a link to another path on its host: such a link is left out", and "L4: an agent named %s keeps its page's address, as the browser resolves it" for `.` and `..`, through `pushState`. |
| L5 a lock's time left uses the browser's clock, and a lapsed lock stays at "0 s left" | Fixed | `timeLeft` in `locks.ts` counts on the engine's clock (`engineSkewMs`), for the dialog and the agent page. `useLocks` also asks `GET /leases` again when the soonest lock runs out, and that request purges it. A lapsed lock the engine still lists is asked about again every 5 s (`LAPSED_RETRY_MS`). `http-api.md` says so. Test: "L5: time left is on the engine's clock, and a lock that runs out with no event leaves the list" (a browser clock 10 minutes ahead; a lock that lapses with no event). |
| L6 the log's detail panel is far from its row in reading order, and isn't announced | Fixed | The row's button now has `aria-expanded` and, while its event is picked, `aria-controls` naming the panel (`id="log-detail"`); it had `aria-pressed`. Picking an event moves the focus to the panel's heading (`tabIndex={-1}`). The panel has a Close button, and Escape in it does the same; both give the focus back to the row's button. Test: "L6: a picked event's detail takes the focus and says which row it belongs to; Escape and Close give it back". |
| L7 spec and code gaps | Fixed | **`prae versions`:** the text output shows each version's revision (`r12`), and `docs/cli.md` says what it is. **The agent page's caps:** `http-api.md` gives its latest 10 sessions and 20 edits. **Bounds in direct mode:** `Api.events` holds `limit` (1 to 5000) and `before` (at least 1) to `mcp.BOUNDS`, as HTTP and MCP do, so `prae events --before 0` or `--limit 0` without an engine is a usage error too; `docs/cli.md` says so. **The stale comment** in `server.py` names `linkouts.py`. Tests: `test_l7_prae_versions_shows_the_revision`, `test_l7_the_bounds_hold_without_an_engine_too`. |
| L8 test gaps | Fixed | Each case the audit listed now has a test: a bad `since` on the stream (M1), a box opened from a focused element (M4, L1), a filtered log and an agent page past `FEED_SIZE` (M2), and a failed lazy import (M3). The shared fixture `tests/fixtures/events/filters.json` gains a `since` at the last event's exact millisecond and an `until` at an event's exact millisecond; the engine's and the UI's tests both run it. `test_l8_the_stream_matches_an_agent_in_any_letter_case_beyond_ascii` covers the stream side, on the replayed and the live event. **The intermittent GraphScreen test** ("audit L4: the pick follows its note across a rename", seen once in increment 6) didn't recur in the three full Vitest runs since. |

## Not covered, for the owner
- **Reformatting in the diff.** As the audit noted, several files touched lightly by 3g were also reflowed by the
  formatter. This answer changed no formatting beyond its own lines.
- **Exact counts past the 1,000-event cap** (live check Finding 2). The agent page says where its counts start; an
  exact count, by paging or by an engine count, would be a separate idea.
- **The body font** (live check Finding 3, outside this task). Inter and JetBrains Mono ship only their Latin subset,
  so letters such as `Ł` come from the system font. Adding their extended-Latin subsets is a separate idea.
