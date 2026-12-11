# Task 3b audit: agent profiles (read-only) and vault files

Date: 2026-12-08. Scope: issue #25's changes on `phase-3-hub-ui`, uncommitted on top of `a6ca5c9` (which is
`95ac0e2`, Task 3a, plus a `PLAN.md` note):
- engine: `files.py` (new), `api.py` (`profile_for`, `Api.profiles`, the `profile` and `profiles` fields of
  `/agents`), `server.py` (`_file`, the `HEAD` rule in `_authorize`, the `/files` branch in `_dispatch`);
- UI: `profiles.ts`, `api.ts`, `events.ts`, `live.ts`, `components/Avatar.tsx`, `AgentsScreen.tsx`,
  `ActivityScreen.tsx`, `ScreenView.tsx`, the styles, and the fake engines (`ui/e2e/fake-engine.ts`,
  `ui/src/test/fakeEngine.ts`);
- tests: `tests/test_profiles.py`, `tests/test_vault_files.py`, the shared fixture `tests/fixtures/profiles/cases.json`,
  the Vitest and Playwright additions;
- specs: `docs/http-api.md` ("Agent profiles", "Vault files"), `docs/schema.md` ("Agent profiles"), `PLAN.md`.

The rebuilt `ui_dist` was compared with a fresh build, not read. Every `file:line` refers to the working tree as
reviewed.

**Method.**
- I read issue #25, the live check report (`local/task3b/report/report.md`), every changed source file, and the code
  they lean on (`Resolver`, `VaultIndex.scan`, the event `detail` each write records, `_dispatch` and `_authorize`).
- Probes ran from a scratch folder outside the repo, against this tree's code:
  - a real `Daemon` on a copy of the fixture vault, on Windows 11 (NTFS, 8.3 names on), asking `/files` for paths
    built to slip past the text check: short names, trailing dots and spaces, device names, a hard link (L4);
  - Python's `str.casefold` against JavaScript's `toLowerCase` on the same names (L1).
- I changed nothing in the repository but this file. `npm run check` rebuilt `ui_dist` in place; its files hash the
  same before and after, so the build in the tree is what the source makes.

**Summary.** 6 findings: **0 high, 0 medium, 6 low**.
- `/files` holds up. Every path I built to get past it (encoded separators, `..`, drives, streams, short names,
  trailing dots and spaces, junctions, links, any letter case of a hidden or skipped folder) answered `404`; the
  only way out is a hard link, which needs write access to the vault's disk and is the same file either way (L4).
  The headers are right, the SVG sandbox works, and the cookie rules are the read rules plus `HEAD` on `/files`.
- The profile rule is the one the owner chose, on both sides, and the shared fixture keeps the two in step, except
  for letter case beyond ASCII: the engine folds with `casefold`, the UI with `toLowerCase` (L1, CONFIRMED).
- Live refresh works for what the live check tried (a profile note changed through the engine or in a file), but
  misses a few paths that change what the page should show: a note made a profile by `set-props`, a vault whose
  profiles folder isn't `Agents`, a refetch that fails (L2), and above all an avatar image replaced or added on disk,
  which no event reports (L3).
- A role match shows another agent's look, with nothing to say it's a guess (L5): the owner's rule, but worth a
  visual cue.

**Verdict: ready for the owner's review; no finding blocks the gate.** Both acceptance criteria hold (an agent with
a profile shows its avatar, title and color, one without shows the badge; a file outside the vault, under
`.praetorium/` or of another type is refused, with tests). Before the gate commit, I'd fix L1 (one line plus fixture
cases), the cheap parts of L2 (the `props.type` trigger and one retry), L3's cache-busting tag, and L4's tests, since
the spec promises what they would test. L5 is the owner's call; L6 can go to the Backlog.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **`/files` paths, as written.** `_dispatch` splits the path and then `unquote`s each segment, and `_file` joins
  them with `/` before `files.servable` splits again (`server.py:1184`, `:1094-1096`, `files.py:32-41`). So an
  encoded `/` or `\` ends up inside a segment and fails `plain_segment` or becomes a separate `..` segment; `:` (drives and
  `::$DATA` streams), NUL, hidden names and non-printable characters are refused; every folder segment is compared
  with `skip_dirs` by `casefold`; the extension allowlist uses `rfind(".")` on the last segment, so `x.png.`,
  `x.png ` and `x.png:s` fail. Empty segments are dropped before the check and change nothing.
- **`/files` paths, as they resolve.** `_file` resolves the joined path (`server.py:1099`), requires it inside the
  resolved vault (`relative_to`), and runs `servable` again on the resolved relative path (`:1103`). On Windows,
  `resolve()` returns the final long name from the file system, so the second check sees what the first can't.
  Probed on a real daemon: `TEMPLA~1/secret.png`, `PRAETO~1/secret.png`, `Templates./…`, `Templates%20/…`,
  `Templates.%20./…` all `404`; a junction or symlink out of the vault or into `.praetorium/` `404` (also in the
  tests). `CON.png`, `NUL.png` and `COM1.png` are ordinary files on Windows 11 and serve their own bytes, no device.
  The file that is opened is the resolved path, and `fstat` on the open handle gives the size, `ETag` and cap, so
  what is described is what is sent.
- **Errors say nothing.** Every refusal before the open, and a failed open, raise the same `404` body; only a
  servable file over `MAX_FILE` answers `413`. A `HEAD` error goes through `_send`, which skips the body.
- **Headers.** Fixed `Content-Type` per extension (no `mimetypes`, so no registry), `nosniff`, `private, no-cache` with
  an `ETag` from `mtime_ns` and size, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, and
  `default-src 'none'; style-src 'unsafe-inline'; sandbox` on every file. Without `allow-scripts` or
  `allow-same-origin`, an SVG opened on its own runs no script and gets an opaque origin, so it can't read the hub's
  data with the cookie; inside an `<img>` an SVG never runs scripts anyway. The page's own CSP has
  `img-src 'self' data: blob:`, so avatars load and nothing else is opened up.
- **Credentials.** `/files` goes through `_authorize` like any read, before anything is parsed. The cookie opens it
  for `GET` and, new here, `HEAD` (`server.py:1018`), with the `Origin` and `Sec-Fetch-Site` checks of Task 3a: an
  `<img>` on another port or site (`same-site`, `cross-site`) is `403`, and CORP blocks the answer in browsers that
  don't send `Sec-Fetch-Site`. `HEAD` stays refused for the cookie elsewhere. Writes still never accept the cookie.
- **Limits in code, with tests.** `MAX_FILE` (25 MB, `413`, `test_a_file_over_the_cap_is_refused`), the type
  allowlist, the skipped and hidden folders, `405` for other methods, `401` without a credential: each is enforced in
  `_file`/`files.py` and covered in `tests/test_vault_files.py`. A slow reader of a big file is held by the socket
  timeout and `MAX_PER_PEER`, as for any answer.
- **Profiles, engine side.** Only checked values leave the engine: `color` must fully match `#rgb`/`#rrggbb`
  (`api.py:39`), `avatar` must resolve to an indexed file (so never in a skipped or hidden folder, which the index
  doesn't list) and pass `servable`, `reports_to` must reach another profile's path. A non-text property (a number, a
  list) is `None`, not an exception (`Props.prop`). A profile in `Templates/` is never listed, since the index skips
  it.
- **Profiles, UI side.** Nothing from a profile reaches the page as markup: names, titles and summaries are React
  text; the color goes through `safeColor` again before it becomes a style; the avatar URL is built by `fileUrl`,
  which encodes each segment. No `dangerouslySetInnerHTML` in `ui/src`.
- **The matching rule.** `profile_for` and `profileFor` implement the owner's rule (name in any case, then a role
  exactly one profile has), and both run every case in `cases.json`. The engine sorts profiles by name and then puts
  the type's folder first, and the UI's `find` takes the first in that order, so a shared name picks the same
  profile on both sides (L1 aside).
- **Live refresh, the paths the live check tried.** A write to a note under `Agents/` or to a known profile, and an
  outside edit reported as `external_change`, make the client ask `/agents` again, 500 ms after the last such event;
  events replayed after a reconnect go through the same `receive`, so a change made while the stream was down is
  picked up; the generation guard drops an answer that arrives after sign-out.
- **F1's regression test** scrolls with the mouse wheel in a 250 px window, so it fails on a pane that clips (the
  report's note about `scrollIntoView` is right).
- **Repository rules.** The runtime stays standard library only. No personal paths, names or vault content in the
  diff: the fixtures use the test vault's names and generic profiles.

---

## Low

### L1. The engine and the UI fold letter case differently, so some names match on one side only. CONFIRMED
`src/praetorium/api.py:67-72`, `ui/src/profiles.ts:16-20`, `tests/fixtures/profiles/cases.json`.

The engine compares names and roles with `str.casefold()`, the UI with `toLowerCase()`. They agree on ASCII and
most letters, but not where case folding expands a letter. Probe:

| profile name | agent name | engine (`casefold`) | UI (`toLowerCase`) |
|---|---|---|---|
| `Straße` | `STRASSE` | match | no match |
| `ﬁnch` (ligature) | `FINCH` | match | no match |

The UI doesn't read the engine's `profile` field; it recomputes the match for every presence row and feed row
(`ActivityScreen.tsx:56`, `:82`, `AgentsScreen.tsx:10`). So for such a name `GET /agents` says the agent has a
profile while the hub shows a badge and lists it under "Seen without a profile". Agent names are usually ASCII, hence
Low; but `cases.json` says both sides run one rule, and they don't.

**Fix.** Use one folding both sides can do: `str.lower()` in `profile_for` (Python's `lower` and JavaScript's
`toLowerCase` both apply the Unicode default lowercase mapping, final sigma included). Add `Straße`/`STRASSE` and a
ligature to `cases.json`, so the shared fixture catches the next drift.

### L2. Live refresh misses some changes to the profile list. CONFIRMED (by reading)
`ui/src/profiles.ts:68`, `:84-88`, `ui/src/events.ts:175-189`, `src/praetorium/store.py:466`.

`touchesProfiles` decides when to ask for the profiles again. Three gaps:
- **A note made a profile by `set-props`.** It looks at `event.detail.type`, which only `create` and `draft` record
  (`store.py:579`). `set-props` records `detail.props` (`store.py:466`), so `prae set-props Team/Moss type=agent`
  on a note outside `Agents/` changes `/agents` but not the open page. The same holds for an outside edit that adds
  `type: agent` to a note outside `Agents/` (`external_change` carries no type).
- **A vault whose profiles live elsewhere.** `PROFILES_FOLDER` is fixed at `"Agents"`, while the engine takes
  `type: agent` from any folder and puts the schema's `folders_for("agent")` first. In a vault that sets
  `[types.agent] folders = ["Team"]`, a new profile there is missed until some other trigger.
- **A refetch that fails is dropped.** If `GET /agents` fails for any reason but a `401` (the engine restarting, a
  `503`), the profiles shown stay as they were until the next profile-touching event, which may not come.

**Fix.**
- Also treat `detail.props?.type === "agent"` as a trigger, and any `external_change` on a note whose path isn't a
  known profile but ends in `.md` under the agent folders.
- Send the agent folders with `/agents` (`{agents, profiles, folders}`) and test against those instead of a
  constant; or simpler, refetch on every `set-props`, `create`, `draft`, `rename` and `external_change`, debounced as
  now (the request is small).
- On a failed refetch, retry once after `RETRY_MS[0]`, and refetch whenever the stream reopens after a drop.
- Vitest: `set-props` with `props: {type: "agent"}` outside `Agents/` triggers; a failing `/agents` then a
  succeeding one updates the list.

### L3. A replaced or newly added avatar image doesn't show until the page is reloaded. CONFIRMED (by reading)
`ui/src/components/Avatar.tsx:10`, `:14-26`, `src/praetorium/watcher.py` (module docstring), `ui/src/events.ts:170`.

The plausible way to change an agent's look is to drop a new picture over `Agents/avatars/<name>.png`. Nothing
reaches an open page:
- the watcher reports `external_change` for notes only, so an image added or replaced on disk records no event;
- even when the profiles are refetched, the avatar's path is the same, so the `<img>` keeps its `src` and the browser
  doesn't fetch it again;
- `Avatar` remembers a failed image by path (`broken`), so an avatar that failed once (a file caught half-copied, or
  replaced by a broken one and then fixed) stays a badge for the life of the component, whatever happens to the
  file.

(An avatar whose file doesn't exist yet is `null` in the profile, since only an indexed file resolves; once the file
is there, the profile changes only at the next profile-touching event, by L2's rules, as no event names the image.)

A reload fixes all three (`no-cache` makes the browser revalidate with the `ETag`).

**Fix.**
- Engine: include a version of the image in the profile, e.g. `avatar_etag` (the same `mtime_ns`/size tag `/files`
  sends) or `avatar_v`. The UI appends it as a query (`/files/…?v=<tag>`; `/files` ignores the query), so a new image
  is a new URL. Clear `broken` when the URL changes, which keying it on the URL does for free.
- For the "no event" part: have the watcher (or the profile refetch) notice image changes under the agent folders,
  or have the client refetch `/agents` on a slow timer (every minute) while the Agents screen is open. Say which in
  `docs/http-api.md`.
- Test (Vitest): a profile whose avatar tag changes renders a new `src`; an image that failed and then gets a new tag
  is tried again.

### L4. The short-name and trailing-dot refusals rest on `resolve()` and have no test; a hard link is served. CONFIRMED
`src/praetorium/server.py:1099-1103`, `tests/test_vault_files.py:90-147`, `docs/http-api.md` ("Vault files").

The spec and `_file`'s docstring promise that "a Windows short name can't lead … into a hidden or skipped folder".
That holds only because `Path.resolve()` returns the long name on Windows, and the re-check runs on it. Probed on a
real daemon, it holds: `TEMPLA~1/…`, `PRAETO~1/…`, `Templates./…` and `Templates%20/…` are all `404`. But nothing in
the test suite asks for any of them: the live check is the only evidence, and a refactor that checks `servable` on
the unresolved path only (or a `strict=False` fallback on a path whose parent can't be opened) would pass CI. The
project's rule is that every guard is enforced in code and covered by a test.

A **hard link** inside `Agents/` to a file in `Templates/` or `.praetorium/` is served (probe: `Agents/hard.png`
linked to `Templates/secret.png` answered `200` with the secret's bytes). It is the same file under a servable name,
so no path check can tell, and making one needs write access to the vault's disk, which already reads everything.
Not a hole in the engine; but the spec's wording ("never a file … in a skipped folder, as written or as it resolves
on disk") reads as if it were covered.

**Fix.**
- Tests on Windows: `GetShortPathNameW` (via `ctypes`) for `Templates` and `.praetorium` in the fixture vault, skip
  when the volume makes no short names, and assert `404` for both; parametrize `Templates.`, `Templates%20` and
  `Templates.%20.` into `test_nothing_outside_hidden_skipped_or_not_an_image_is_served` (they run everywhere).
- Spec: one sentence that a hard link is the same file under another name, and that whoever can make one already has
  the vault's disk. Optionally refuse `st_nlink > 1` from the `fstat` already taken; images rarely have hard links,
  so the cost is small, but it is hardening, not a fix.

### L5. A role match shows another agent's profile, with nothing to say it's a guess. CONFIRMED (by reading; the owner's rule)
`src/praetorium/api.py:71-74`, `ui/src/profiles.ts:19-21`, `ui/src/components/ActivityScreen.tsx:56-65`.

With profiles `Finch` (role `vault`) and nothing else for that role, an agent named `vault` and the agent `Finch` are
both shown with Finch's image, color and title, in "Agents now" and in the feed. The live check had exactly this
(`Finch`/vault by name and `vault`/vault by role) and counted it as expected, which it is under the owner's decision of
2026-12-08. But the two rows look like one agent working twice, and the profile's title ("Vault maintainer") reads as
a claim about who the agent is. This will be the normal state while the legion moves from role names to agent names.

**Fix (the owner's call).** Keep the rule, and mark a role match in the UI: return how the match was made
(`profileFor` → `{profile, by: "name" | "role"}`; the engine's `profile` could become `{name, by}`, a spec change), and
show role matches with the profile's color but the agent's own initials, or the image with a "by role" tooltip and a
dashed ring. Or, if the owner prefers, document the behaviour in `docs/http-api.md` ("Agent profiles"): a role match
lends the profile's look to any agent with that role, including while the named agent is also seen.

### L6. Smaller points. CONFIRMED (by reading)
- `ui/e2e/fake-engine.ts:48-53`: the fake engine copies `FILE_CSP` by hand. Task 3a's L4 put `UI_CSP` in a shared
  JSON with a pytest that keeps the two equal (`tests/test_ui_fixtures.py:42-45`); `FILE_CSP` (and the other file
  headers) should go the same way, or the browser tests can drift from what the engine sends.
- `ui/src/components/AgentsScreen.tsx:17`, `:24`: "Profiles are read from the vault's Agents folder" and the empty
  state's `Agents/<Name>.md` are narrower than the engine, which reads `type: agent` from any folder (the spec says
  the same: "the `Agents/` folder"). Say "notes with `type: agent` (usually in `Agents/`)".
- `src/praetorium/api.py:380-417`: a profile's `status` is passed through but used for nothing. A retired profile
  kept in an archive folder (a `status` outside the schema's `active_statuses`) still counts toward a role, so that
  role becomes ambiguous and the live profile stops matching by role. Either leave inactive profiles out of the role
  count in `profile_for` and `profileFor` (with a case in `cases.json`), or document that a retired profile must lose
  its `role`.
- `ui/src/components/Avatar.tsx:17`, `:35`: the avatar is `role="img"` with `aria-label` "<name>, <title>", placed
  right before the name as text in every row (`ActivityScreen.tsx:24-25`, `:60-63`, `AgentsScreen.tsx:30-31`). A
  screen reader reads the name twice per row. Where the name follows, make the avatar `aria-hidden` and put the title
  in the row's text.
- `ui/src/components/Avatar.tsx:33`: on a light profile color the letters use `--color-on-accent`, on a dark one
  `--color-text`. Right for the dark theme; under the light theme (issue #32), `--color-text` is dark and a dark
  profile color would get dark letters. Use a fixed light token for the dark-color case, or note it on #32.
- `src/praetorium/server.py:1018`: `HEAD` with the cookie on a path other than `/files` answers `401` ("the browser
  sign-in is good for reads …"), while the same request with the bearer answers `405`. Harmless; the spec's `405`
  line could say "with the bearer token", or `_authorize` could let `HEAD` through for any path the cookie may `GET`
  and leave `405` to the route.
- `src/praetorium/api.py:387`, `:396`: `/agents` now syncs the index and builds a `Resolver` over every file on each
  call. Fine at today's sizes and debounced in the UI; worth a line in the performance notes if `/agents` is ever
  polled.

## Gate
From the repo root on the reviewed tree, Windows 11, with `-p no:cacheprovider` and `--basetemp` in a scratch folder
outside the repo:
- `ruff check`: all checks passed. `ruff format --check`: 122 files already formatted. `mypy`: no issues in 37
  source files.
- `pytest --cov`: **946 passed, 9 skipped, 0 failed; coverage 95.30 %** (the floor is 88 %), 376 s. `files.py` has
  no uncovered lines. In `_file`, only the failure branches are never run: the open failing after the checks
  (`server.py:1108-1109`, a file that vanishes in between) and the client leaving or the file shrinking mid-answer
  (`:1133-1135`).
- `npm run check` in `ui/` (Node 24.19): lint clean, types clean (three projects), **Vitest 112 passed**, build
  byte-identical to the tree's `ui_dist` (hashes equal before and after), licences: 252 packages, all allowed; size:
  874.9 KB of 4096 KB; **Playwright 10 passed** (17.3 s).

None of the findings above is caught by the gate: each needs a test that doesn't exist yet.

## Outside these changes
- #39 (a writer let in from the queue shows `reading`), found in the live check, is Task 2c's event order meeting
  Task 3a's presence rule; not re-checked here.
- The issue's "Required work" asks for `type: agent` properties in the default schema. The default schema has the
  type, its folder and headings, but no property rules (`docs/schema.md`: "Writes don't check these values"). That
  matches the plan as built; noted so the owner sees it was a choice, not an omission. The same goes for the open
  question in the live check report about `dated_bullets` on the `agent` type.
- The issue asks to update "the MCP tools and CLI where they list agents": neither lists agents today, so there was
  nothing to update.
