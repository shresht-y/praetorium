# Task 3g audit: agents, the activity log and the command palette

Date: 2026-12-14. Scope: issue #29's changes on `phase-3-hub-ui`, uncommitted on top of `6e5f88d` (Task 3f):
- the engine:
  - `src/praetorium/linkouts.py` (new): `--link NAME=TEMPLATE`, `check_links`, `check_template`;
  - `history.py` (`utc_time`, `kinds_of`, the `fold` SQL function, `History.events(kinds, until, before)`,
    `Version.revision`), `stream.py` (`Subscription.kinds`), `api.py`, `server.py` (the `/events` route and stream,
    `/health`'s `links`, `--link`), `cli.py`, `client.py`, `mcp.py` (`before`'s bound), `autostart.py`;
  - `docs/http-api.md`, `docs/events.md`, `docs/cli.md`, `docs/mcp.md`;
  - the tests: `tests/test_event_filters.py`, `tests/test_linkouts.py`, `tests/test_stream.py`,
    `tests/fixtures/events/filters.json`;
- the UI:
  - the log: `ActivityScreen.tsx`, `ui/src/activity/` (`filters.ts`, `details.ts`, `links.ts`);
  - agents: `AgentsScreen.tsx`, `AgentPage.tsx`, `ui/src/agents/current.ts`;
  - the palette: `CommandPalette.tsx`, `ui/src/palette/commands.ts`; the leases dialog: `LeasesDialog.tsx`,
    `ui/src/locks.ts`;
  - `wording.ts`, `navigate.ts`, `clock.ts`, `graph/address.ts`;
  - lazy screens: `ScreenView.tsx`, `vite.config.ts`, `scripts/check-size.ts`;
  - the wiring in `Shell`, `TopBar`, `DockWorkspace`, `GraphScreen`/`GraphPanel` and the other changed components,
    the backdrop-focus fix in `QuickSwitcher.tsx`, `styles/shell.css`;
  - the Vitest files, `ui/src/test/fakeEngine.ts`, `ui/e2e/fake-engine.ts`, `ui/e2e/smoke.spec.ts`;
- the rebuilt `src/praetorium/ui_dist/`.

Every `file:line` refers to the working tree as reviewed.

**Method.**
- I read `CLAUDE.md`, `docs/engineering/workflow.md` (section 3), issue #29 with all its comments (the approved plan
  and the owner's answers, the six increment reports, the live check comment), the live check report
  `local/task3g/report/report.md`, and the 3f audit for the format. I read every new file above in full, and the
  engine and UI diffs. I also read the code they rely on: the stream handler and the request dispatcher
  (`server.py:1215-1262`, `:1349-1400`), `error_for`, `identity.checked`, the event client and its feed
  (`ui/src/events.ts`), `live.ts`, and the lease purge (`leases.py`).
- I ran:
  - **the Python gate**: `ruff check` (clean), `ruff format --check` (149 files formatted), `mypy` (no issues, 38
    files), and `pytest --cov` (with `--basetemp` in a scratch folder: this machine's default temp folder gives
    `PermissionError` on its own, as increment 1 noted): **1095 passed, 9 skipped, coverage 95.87%** (floor 88%);
  - in `ui/`: `npm run lint`, `npm run typecheck` and `npm run test` (Vitest): clean, **35 files, 567 tests passed**;
  - **`vite build`** into a scratch folder: **byte-identical** to the `ui_dist` in the tree (`diff -r`, no
    difference). So the committed build is what this source makes;
  - `check:licences` (432 packages, all allowed), `check:size` (every page loads **1461.3 KB of 1536 KB**; the whole
    build 6984.1 KB of 8192 KB), and **Playwright** against the committed build: **37 passed** (3.1 min, results
    written outside the repo).
- Probes, from a scratch folder outside the repo (a copy of `ui/` with its `node_modules` linked, and a copy of the
  build), never touching the tree:
  - **the engine**, on invented vaults in a temp folder, with a test daemon: the stream with a bad `since` (M1);
    `utc_time` at the ends of the date range, and `serve --link` with a malformed IPv6 host (L2); 14 hostile
    templates through `check_template` (What holds); `prae events --before 0` in direct mode (L7);
  - **the UI under Vitest** (jsdom, the repo's `src/test/setup.ts` and test fake engine): the log's and agent page's
    live rows after 500 events (M2); the palette and the leases dialog's focus (M4); Ctrl+O over the leases dialog
    (L1); `?kind=constructor` and a link named `constructor` (L3); a `..` session in a link-out (L4);
  - **the UI in Chromium** (Playwright, the e2e fake engine, the copied build): a screen chunk that fails to load
    (M3), and M4's two focus cases again;
  - **lower-casing parity**: Node's `toLowerCase` against Python's `str.lower` over every code point (What holds).
- I changed nothing in the repository but this file.

**Summary.** 12 findings: **0 high, 4 medium, 8 low**.
- **The engine side is sound.** The filters, paging with `before`, the stream's kinds, `revision` and the link-out
  checks match their specs, and the shared filter fixture really is run by both sides. One regression slipped in:
  a bad `since` on the *stream* now breaks the stream instead of answering 400 (M1).
- **Link-outs can't be steered off-site.** No template I tried put an event's value in the scheme, host, port or
  user info, and the hub encodes every value. The remaining gaps are small: a `..` value moves a link within its
  host (L4), and a malformed host gives a traceback rather than a usage error (L2).
- **Where the UI stops showing what the engine reports:** the log's and agent page's live rows ride on the shell's
  500-event feed, so past 500 events anywhere in the vault, rows already shown vanish and counts drop, silently (M2).
- **Robustness:** a lazy screen whose chunk can't be fetched (the engine upgraded under an open tab, a phone on a
  shaky link) blanks the whole hub, as nothing catches the error (M3).
- **Keyboard and focus:** going from one box to the next leaves the focus behind it, because the closing box gives
  its focus back *after* the new one took it (M4). The palette's own keys are otherwise right.

**Verdict: ready once M1-M4 are fixed or answered.** None is a safety problem; each fix is local (suggested below)
and should get a regression test named after it. The Lows can be fixed or go to the Backlog.

Severity, as in the earlier audits:
- **High:** a documented guarantee fails under ordinary use.
- **Medium:** wrong behaviour in plausible cases.
- **Low:** edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **The listing's filters.**
  - `kind` is split by one function, `kinds_of`, for the listing, the stream and the CLI (`history.py:79`), and
    turned into `kind IN (?, …)` with parameters, never text pasted into SQL (`history.py:333`).
  - `since`/`until` go through `utc_time`, which yields exactly the stored form (`…T14:02:11.483Z`), so the text
    comparison is a time comparison. `since` is `>=` and `until` is `<`, as documented.
  - `before` is `seq < ?`, bounded to `1…2^63-1` on HTTP and in the MCP schema (`server.py:404`, `mcp.py:37`).
  - The agent is folded by Python's `lower()` in SQL (`fold`, registered as deterministic on the history
    connection, `history.py:112`), which fixes the old ASCII-only `lower()`; the stream folds the same way.
- **The stream's kinds.** `Subscription.wants` checks them (`stream.py:46`), and the replay now passes the
  subscription's own agent, note and kinds to `History.events` (`server.py:1396`), so replay and live agree.
  `until`/`before` on a stream are refused before the subscription is taken. Tested both ways.
- **`revision`** is `row_number() OVER (ORDER BY seq)` over the note's versions (by id or path) before the page is
  cut (`history.py:264-265`), so a page of 1 still says its place in the whole history; tested across a rename.
- **The live tail's rule is the engine's.** `matches` (`activity/filters.ts:125`) compares agent, note, kinds,
  `since`, `until` and `before` exactly as `History.events` does, and `filters.json`'s 16 cases run against both.
  The UI sends `toISOString()`'s form, which is the stored form. I compared Node's `toLowerCase` with Python's
  `str.lower` over all 1.1 million code points: they differ only on 55 letters added in Unicode 16 and 17 (Node has
  17.0, this Python 15.1), so the agent filter agrees for every name in practice.
- **Link-out checks** (`linkouts.py:33-57`). Filling every placeholder with `a` and then `b` and comparing scheme and
  netloc catches a placeholder in the host, the port, the user info, after a backslash, or glued to the host
  (`https://h.example{to}/`). Positional, dotted, converted and formatted fields are refused; so are
  `javascript:`, schemeless and `http:/` templates. 8 links, 2000 characters, names checked: all enforced in code
  and tested (`tests/test_linkouts.py`, 30 tests).
- **Link-out filling** (`activity/details.ts:25-54`) replaces `{{`, `}}` and `{name}` in one left-to-right pass,
  as `str.format` reads them, encodes every value with `encodeURIComponent`, and drops a result that isn't
  `http:`/`https:`. Links open with `target="_blank" rel="noopener noreferrer"`. Event fields reach the page only as
  React text: none of the new screens uses `dangerouslySetInnerHTML`.
- **Identity headers.** Nothing in 3g sends `X-Praetorium-*`: the hub reads as `hub` under its sign-in, and
  `client.py` already sends the three headers as UTF-8 bytes (`client.py:74-76`), which `_identity` decodes
  (`server.py:990-991`). The live check's `Łukasz`, through `prae` in client mode, confirms it end to end.
- **Limits are in code.** `MAX_LINKS`, `MAX_LENGTH`, the name rule, the placeholder set and the `before` bound are
  enforced and tested. The agent page's 1,000-event read says when it is full (`AgentPage.tsx:487-493`), with a test
  on each side.
- **The palette's own box.** Ctrl+P (and the key in P's place off Latin layouts), ↑ ↓ Enter Esc, Tab held in the
  box, the combobox/listbox roles with `aria-activedescendant`, focus given back on close, recents capped at 100 in
  `localStorage` with a refusal tolerated. Commands are built from a registry whose `applies` is tested per screen.
- **The build is current** (byte-identical, above) and within both size budgets. The diff and the new files hold no
  personal paths, names or vault content: the fixture names (`Finch`, `Iris`, `Łukasz`, `devVault`, `Scribe`,
  `Warden`) are invented or were already the fixtures' own.
- **Specs moved with the code.** `http-api.md`, `events.md`, `cli.md` and `mcp.md` describe the new parameters,
  `links`, `revision` and the hub's new addresses; the gaps I found are in L7.

---

## Medium

### M1. A non-ISO `since` on the event stream sends a 400 response inside a 200 stream, and an `EventSource` reconnects to it forever. CONFIRMED (probe)
`src/praetorium/server.py:1377-1379`, `:1393-1396`, `:1255-1262`; `src/praetorium/history.py:67-75`.

Increment 1 made `History.events` put `since` through `utc_time`, which raises `UsageError` on a value that isn't an
ISO time. The listing checks it before answering, so it gets its `400 usage`. The stream doesn't: `_stream` sends
`200`, the event-stream headers and `retry: 2000`, and only then calls `_replay`, which calls `History.events` and
raises. The exception isn't an `OSError`, so it leaves `_stream`, and the dispatcher's `except Exception` writes a
whole second HTTP response into the stream's body.

**Probe** (a test daemon; `GET /events?since=yesterday` with `Accept: text/event-stream`): status `200
text/event-stream`, then the body

```
retry: 2000

HTTP/1.1 400 Bad Request
Server: praetoriumd/0.0.1 …
Content-Type: application/json; charset=utf-8
…
{"error": "usage", "message": "since must be an ISO time, …"}
```

An `EventSource` sees a 200, ignores the lines it can't parse, sees the stream end, and reconnects after 2 s with
the same URL, so a client given a bad `since` loops every 2 s and never learns why. Before 3g the value was compared
as text and the stream worked. The spec says anything that isn't an ISO time is `400 usage` (`http-api.md:308`).
`test_stream_refuses_until_and_before` covers `until` and `before`, but no test gives the stream a bad `since`.

**Fix.** Check `since` before the response starts, beside the `until`/`before` check: `since =
utc_time(since, "since") if since else None` at `server.py:1359`. Test (`test_m1_…`): the probe's request expects
`400` with `error: usage` and a JSON body, as `test_stream_refuses_until_and_before` does.

### M2. The log's and agent pages' live rows come from the shell's 500-event feed, so past 500 events anywhere, rows already shown vanish and counts drop, silently. CONFIRMED (probe)
`ui/src/components/ActivityScreen.tsx:93-100`; `ui/src/components/AgentPage.tsx:78-87`; `ui/src/events.ts:22`,
`:184`.

`useLog` shows `[...events.filter(seq > top && matches), ...page.rows]`, where `events` is the shell's feed: every
event in the vault, newest first, cut to `FEED_SIZE = 500`. The page itself is never added to. So an event that
arrived after the page was read stays on screen only while it is among the vault's newest 500. `useHistory` on the
agent pages does the same.

**Probe** (`App` at `/app/activity?agent=Finch`, the test fake engine): the listing gives one Finch event (seq 1);
the stream sends a Finch append (seq 2), which shows (2 rows); then 500 reads by another agent. The log is back to
**1 row**: Finch's append is gone, with no sign anything is missing. "Load older" can't bring it back either:
`before` is the page's oldest row, and the lost row is newer than the page's newest.

This is plausible use, not an edge: the live check had one agent read 210 times in a burst, and 1,786 events in an
afternoon. A log filtered to a quiet agent, left open during a busy hour, loses that agent's rows. On an agent page
the sessions' counts and the recent edits go down as the vault gets busier, which reads as the engine forgetting.
It is the same class of problem as live check Finding 2 (a count quietly short), on the live side.

**Fix.** Keep the screen's own tail: in `useLog`, an effect that appends each new feed event passing `matches` to a
`tail` state (keyed by `seq`, so each shows once), and render `[...tail, ...page.rows]`; reset the tail with the
query. Cap the tail as the plan assumed ("the log keeps 500 rows in memory") by dropping the *oldest* rows and
setting `more`, so "Load older" fetches them again. `useHistory` takes the same tail. If the feed itself had a gap
(the stream was down longer than its replay), say so rather than guess. Tests (`M2: …`): the probe, for the log and
for an agent page's session count.

### M3. A lazily loaded screen that fails to load blanks the whole hub. CONFIRMED (probe, Chromium)
`ui/src/components/ScreenView.tsx:10-21`, `:31-45`; no error boundary anywhere in `ui/src`.

Since increment 5, the log, agents, notes and search screens are `React.lazy` chunks. If the chunk can't be fetched,
`lazy` rejects, the error is thrown while rendering, and with no error boundary React unmounts the whole root.

**Probe** (Playwright, the e2e fake engine, the committed build copied to a scratch folder): sign in, route
`ActivityScreen-*.js` to a 404, click the log in the rail. After 1.5 s `#root` has **0 children** and the page's
text is empty: the top bar, the rail and the graph are gone too, and only a reload brings the hub back.

Two ordinary ways to get there:
- **The engine is upgraded or rebuilt while a hub tab is open.** The hub is a page people leave open. The new
  `ui_dist` has new hashed names, and the engine answers the old ones with 404 (`server.py:1083-1084`, on purpose).
  The first screen opened afterwards takes the whole page down.
- **A phone on the tailnet** loses its connection for a moment as a screen is first opened.

`React.lazy` also caches the rejection, so even a boundary that only re-renders would fail again until a reload.

**Fix.** Wrap `ScreenView`'s `Suspense` in an error boundary keyed by screen that shows "This screen couldn't be
loaded" with **Reload** (`location.reload()`: a new build needs the new `index.html` anyway). Optionally retry the
`import()` once before giving up. Test (`M3: …`): Vitest with an `import` that rejects (or a Playwright route to 404,
as in the probe), expecting the message, the rail and the top bar to stay.

### M4. Going from one box to the next leaves the focus behind the new box: typing and Escape then go nowhere. CONFIRMED (probe, jsdom and Chromium)
`ui/src/components/CommandPalette.tsx:101-106`, `:132-137`; `ui/src/components/LeasesDialog.tsx:26-31`, `:36-41`,
`:83`; `ui/src/components/QuickSwitcher.tsx:161-165`; `ui/src/components/Shell.tsx:103-115`.

Each box remembers `document.activeElement` when it opens and focuses it again in an effect cleanup when it closes.
When one box replaces another in the same render, the new box takes the focus first (`autoFocus`, applied while
React commits), and the old box's cleanup runs afterwards (passive effects run after the commit) and takes it back
to whatever the old box had remembered. That is only harmless when the remembered element is `body`.

**Probes** (the same result under Vitest/jsdom and in Chromium):
1. **Commands button → "Show edit locks"** (the way a phone opens it): the leases dialog opens with the focus on
   the **Commands button** behind it. Escape doesn't close the dialog (its key handler is on the dialog), and Tab
   walks the page behind the backdrop.
2. **"Open a note" button, then Ctrl+P**: the palette opens with the focus on the **"Open a note" button**. Typing
   `xyz` leaves the palette's field empty; ↑ ↓ Enter Esc don't reach it.

The same applies whenever the first box was opened with something on the page focused: after a click on the rail, a
note or a filter, which is most of the time. A third, smaller effect: the leases dialog remembers the palette's
field as where to go back to (it is still focused while the dialog renders), so closing it drops the focus to
`body`.

The tests open the boxes with Ctrl+P on an unfocused page, which is why they pass ("Ctrl+O and Ctrl+P take turns"
checks which dialogs exist, not the focus).

**Fix.** Give the focus back only when no other box has taken it: in the cleanup, restore only if
`document.activeElement` is `body` or inside the closing box (or keep one "return focus to" for the whole chain in
the shell, set when the first box opens and used when the last one closes). For the leases dialog opened from the
palette, hand it the palette's `before`. Tests (`M4: …`): the two probes, expecting the focus in the new box, and
the leases dialog's Close returning it to the Commands button.

---

## Low

### L1. The leases dialog isn't modal for the keyboard: Ctrl+O opens a second box over it, and Tab leaves it. CONFIRMED (probe)
`ui/src/components/Shell.tsx:105-108`, `:121-124`; `ui/src/components/LeasesDialog.tsx:36-41`, `:72-78`.

- Ctrl+O sets `palette` false but not `leases`, so with the dialog open it adds the switcher: the probe finds two
  dialogs, "Open a note" and "Edit locks". The spec's "one box at a time" (`http-api.md`, "Command palette") then
  doesn't hold.
- The dialog says `aria-modal="true"` but only handles Escape; the palette holds Tab, this dialog doesn't.

**Fix.** `setLeases(false)` with the switcher's key and in `openSwitcher`; hold Tab inside the dialog (cycle
between its buttons). Test: Ctrl+O over the dialog leaves one dialog.

### L2. Two bad inputs escape the usage-error path: a time at the ends of the calendar gives a 500, and a malformed IPv6 host crashes `serve` with a traceback. CONFIRMED (probe)
`src/praetorium/history.py:71-76`; `src/praetorium/linkouts.py:52`.

- `utc_time("0001-01-01T00:00+01:00", "since")` (or `9999-12-31T23:59-01:00`) raises `OverflowError` from
  `astimezone`. It isn't a `ValueError`, so `error_for` answers `500 internal` and logs a traceback, where the spec
  promises `400 usage` for a bad time.
- `serve --link "run=http://[::1/runs/{session}"`: `urlsplit` raises `ValueError("Invalid IPv6 URL")`, which
  `check_template` doesn't catch, so `praetoriumd serve` exits 1 with a Python traceback instead of "--link run: …".
  (`autostart install` the same.)

**Fix.** Catch `OverflowError` beside `ValueError` in `utc_time`; wrap both `urlsplit` calls in `check_template`
and raise the usual `UsageError`. Tests: one case each beside the existing bad-time and bad-template cases.

### L3. Names that are also `Object.prototype` members are mistaken for known ones. CONFIRMED (probe)
`ui/src/components/ActivityScreen.tsx:194-197`; `ui/src/activity/details.ts:64`; `ui/src/wording.ts:14`.

`KIND_NAMES` and `LABELS` are plain object literals, looked up with `[key]`.
- `/app/activity?kind=constructor`: `KIND_NAMES["constructor"]` is `Object`, so `known` is true, no "Kinds: …"
  option is added, and the Kind menu shows **"All kinds"** while the log asks the engine for `kind=constructor`
  (and shows nothing).
- `--link constructor=https://…` is a valid link name: `LABELS["constructor"]` is a function, so the button's label
  renders as nothing but " ↗" (React drops a function child, with a warning). Link names are lower case, so of the
  prototype's members only `constructor` can collide; kinds come from the address, so any member name can.

**Fix.** `Object.hasOwn(KIND_NAMES, kinds)` and `Object.hasOwn(LABELS, name) ? LABELS[name] : name` (or `Map`s).
Tests: the two probes.

### L4. A value of `.` or `..` moves a link-out, and an agent page, to another path. CONFIRMED (probe, link-out); by reading (agent page)
`ui/src/activity/details.ts:43`; `ui/src/agents/current.ts:24`.

`encodeURIComponent` leaves `.` alone, and the URL parser resolves dot segments. Agents choose their own session
and agent names (`identity.checked` allows any printable text).
- `--link "run=https://h/runs/{session}/view"` with session `..` gives `https://h/runs/../view`, which the browser
  opens as **`https://h/view`**. The host can't change (What holds), but the path can, which the template's author
  didn't intend.
- An agent named `..` gets `/app/agents/..` as its page's address, which `pushState` resolves to `/app/`: its page
  can't be linked or reloaded (`.` likewise gives `/app/agents/`, the list).

**Fix.** Encode a value that is exactly `.` or `..` as `%2E`/`%2E%2E` in `fillLink` and `pathForAgent` (and decode
in `agentFromPath`, which `decodeURIComponent` already does). Tests: a `..` session's link keeps its path; an agent
named `..` round-trips through its address.

### L5. "Time left" on a lock uses the browser's clock, and a lapsed lock stays at "0 s left". By reading
`ui/src/components/LeasesDialog.tsx:115`; `ui/src/components/AgentPage.tsx:163`; `ui/src/locks.ts:24-35`.

- Presence corrects for the engine's clock (`engineSkewMs()`, `live.ts:36`); the locks don't. A phone or a tailnet
  machine a few minutes off shows the wrong time left (or "0 s" for a live lock).
- The locks are asked for again only when a lock event arrives. A lock whose holder died lapses without an event
  until some process purges it (`leases.py`, `_purge`), so the dialog and the agent page keep showing it at "0 s
  left", indefinitely on a quiet vault.

**Fix.** Subtract `engineSkewMs()`; when a lock's time runs out, ask `GET /leases` again (which purges it). Test:
a lock whose `expires` passes leaves the dialog without an event.

### L6. The log's detail panel is far from the row that opened it, and isn't announced. By reading
`ui/src/components/ActivityScreen.tsx:457`, `:523-531`.

The detail panel is rendered after the table and "Load older": with 200 rows, a keyboard or screen-reader user who
presses a row's button hears only "pressed", and the panel's content is 200 rows further on in reading order (on
the desktop it is drawn beside the table, so sighted mouse users don't notice). The row's button doesn't say what
it controls.

**Fix.** Give the panel an `id`, the row button `aria-controls` and `aria-expanded`, and move the focus to the
panel's heading (`tabIndex={-1}`) when a row is picked, with Escape or a Close button returning it to the row.

### L7. Spec and code gaps.
- **`prae versions`**: `docs/cli.md:334-336` doesn't say `--json` now carries `revision`, and the text output still
  doesn't show it (increment 2 noted the latter, not the doc).
- **The agent page's caps** (10 sessions, 20 edits, `AgentPage.tsx:29-30`) aren't in the "Agent pages" bullet of
  `http-api.md`, which says "its sessions and edits of the last 30 days".
- **`before` out of bounds in direct mode**: `prae events --before 0` (no engine) prints `{"events": []}` and exits
  0, while the same through the engine or MCP is refused (`before` from 1). It follows `--limit`'s existing
  behaviour (`--limit 0` is accepted locally too), so the fix, if wanted, is to check both bounds in `Api.events`.
- **A stale comment**: `server.py:556` says the links were "checked (links.py)"; the module is `linkouts.py`
  (`links.py` is the wikilink resolver, which increment 2 nearly overwrote).

### L8. Test gaps.
- No test gives the stream a bad `since` (M1), opens a box from a focused element (M4, L1), drives the feed past
  `FEED_SIZE` with a filtered log open (M2), or fails a lazy import (M3).
- The UI's fake engines filter `/events` with the UI's own `matches`, so outside `filters.json` the UI's tests check
  the UI against itself. The shared fixture is the real guard: it would be worth adding to it a case at the exact
  `since` instant and one with an agent name in another case on the stream side.
- The intermittent "audit L4: the pick follows its note across a rename" (`GraphScreen.test.tsx`) seen once in
  increment 6 didn't recur in my Vitest run (567 passed), so I have nothing to add to it.

---

## Not covered, for the owner
- **Reformatting in the diff.** Several files touched lightly by 3g (`QuickSwitcher.tsx`, `TopBar.tsx`,
  `Shell.tsx` and others) were also reflowed by the formatter, so the diff is larger than the change. Harmless, but
  the review of those files was of the reflowed text.
- **The body font** (live check Finding 3, outside this task): I saw nothing to add.
