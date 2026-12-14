# Task 3f audit: the search screen and the recall inspector

Date: 2026-12-13. Scope: issue #28's changes on `develop`, uncommitted on top of `5f95160`:
- the engine:
  - `src/praetorium/search.py` (`why`, `MATCH_FIELDS`, `recall_query`, recall's `misses` and verdicts, `render`
    moved from the CLI);
  - `api.py` (`search` with `explain` and `printed`), `query.py` (`QueryError.position` and `length`), `server.py`
    (`r_search`, `error_for`), `cli.py`;
  - `docs/http-api.md`, `docs/cli.md`;
  - the tests: `tests/test_why.py`, `test_parity.py` (new), `test_query.py`, `test_cli.py`, `test_recall.py`,
    `test_ui_fixtures.py`;
- the UI:
  - `ui/src/components/SearchScreen.tsx`, `SearchPreview.tsx`, `RecallInspector.tsx`, `ActiveAgents.tsx` (new);
  - `ui/src/search/` (`terms.ts`, `state.ts`), `ui/src/notes/listing.ts`, `api.ts`, `presence.ts` (`STATE_TEXT`);
  - the `TopBar`, `ScreenView`, `NotesScreen`, `GraphPanel` and `ActiveNotes` wiring;
  - `styles/shell.css`, `theme/readability.ts`;
  - the Vitest files, `ui/src/test/fakeEngine.ts`, `ui/e2e/fake-engine.ts`, `ui/e2e/smoke.spec.ts`,
    `ui/e2e/fixtures/search.json`;
- the recorder: `tools/record_events/record_graph.py` (the search recordings);
- the rebuilt `src/praetorium/ui_dist/`.

Every `file:line` refers to the working tree as reviewed.

**Method.**
- I read `CLAUDE.md`, `docs/engineering/workflow.md` (section 3), issue #28 with all its comments (the approved plan,
  the owner's planning answers, the seven increment reports and the live check comment), the live check report
  `local/task3f/report/report.md`, the 3e audit for the format, and every changed or new file above. I also read the
  engine code they rely on: `index.py`'s FTS tables and what goes into each column, `snapshot()` and the row ids a
  reindex hands out, the query parser's regex rule, `fit`, `_hit_json`, the MCP bounds, and the shell's navigation
  (`Shell.tsx`, `screens.ts`, `notes/current.ts`).
- I ran:
  - **pytest**, the full suite with coverage (`-p no:randomly`, `--basetemp` outside the repo): **1024 passed, 9 skipped, coverage
    95.59%**;
  - **Vitest** in `ui/` (`npx vitest run`): **28 files, 404 tests passed**;
  - **`vite build`** into a scratch folder: **byte-identical** to the `ui_dist` in the tree (`diff -r`). So the
    committed build is what this source makes.
  - **Playwright** in `ui/` (`npx playwright test`, against the committed `ui_dist` and the fake engine, results
    written outside the repo): **33 passed** in 2.1 minutes, the five Task 3f tests and the eval parity test among
    them;
  - I did not rerun lint or the type check; increment 7 and the live check report them green.
- Probes, from a scratch folder outside the repo, importing this tree read-only:
  - **the engine**, on invented vaults in a temp folder:
    - `why` with an exact alias beside another alias word (M2);
    - a regex in one OR branch (L2);
    - an alias holding a stop word (L3);
    - error positions after a character outside the BMP (L4);
    - `why`'s cost at 200 hits × 8 words: 65 ms, so no finding;
    - recall with a budget (L7);
    - the render read's `resolved` for an embedded image (L9);
  - **the UI**, through Vitest under jsdom with the repo's `src/test/setup.ts` and the test fake engine:
    - `App` on the desktop: search, then Activity log, then Search by the rail (M1);
    - `RecallResults` with a strength that rounds to the threshold (L1);
    - `ErrorSpan` after an emoji (L4);
    - the filter menus on a regex with a space (L5).
- I changed nothing in the repository but this file.

**Summary.** 14 findings: **0 high, 2 medium, 12 low**.
- **Parity holds.** I found nothing in the search path that depends on who asks:
  - `_bind_agents`, `_allowed` and `recall` read only the vault, its index and its history;
  - `why` and `printed` are added after the results are fixed and never reorder or filter them;
  - the CLI prints through the same `render` the engine uses.

  `test_parity.py` and the live check compare all four ways in. Both pass.
- **Recall is unchanged for agents.** Without `misses`, the loop stops exactly where it stopped before (checked line
  by line against `5f95160`), and the verdicts follow the order recall checks things in.
- **Rendering is safe.** Note text, results, `printed`, words and verdicts all reach the page as React text. The
  only HTML is the reading view's own (`NoteBody`, `NoteProperties`), which the 3e audit covered.
- **Where it falls short:**
  - the URL loses the query when you come back to Search by the rail on the desktop, so a reload or a copied link
    comes up empty (M1);
  - `match` doesn't list every field that matched when the note has an exact alias, against the owner's decision
    (M2);
  - a few explanations are wrong at the edges: the inspector's ticks against a rounded number (L1), a regex in an OR
    claimed by every result (L2), positions after an emoji (L4).

**Verdict: ready once M1 and M2 are fixed or answered.** Neither is a safety problem, and both fixes are small and
local (suggested below). Each should get a regression test named after it. The Lows can be fixed or go to the
Backlog.

Severity, as in the earlier audits:
- **High:** a documented guarantee fails under ordinary use.
- **Medium:** wrong behaviour in plausible cases.
- **Low:** edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the reports:
- **The hub's answer is the agent's answer plus extras.**
  - `Api.search` builds `results` and `tokens` exactly as before (`api.py:242-244`). `match`, `words`, `rule`,
    `near_misses` and `printed` are only ever added to it.
  - `render` (`search.py:445`) is the old `cli.render_search` with `_indent` inlined, character for character.
  - The UI never sends `limit`, so it gets the CLI's defaults: 8, or the vault's `[recall]` limit.
  - It sends `unit`, `budget` and `all` exactly as the CLI's flags do. `searchQuery` adds `all=1` only when it is set.
  - `budgetOf` stays within the engine's bounds (`state.ts:32`, `mcp.BOUNDS`).
  - The hub's identity changes nothing in `search` or `recall`. Whether the call is logged is decided by the
    existing `observed` rule; the live check counted no hub events.
- **`match` covers the index's columns.** Each FTS table has exactly `title`, `aliases`, `heading`/`summary` and
  `body` (`index.py:195`), and `_why` queries each column with FTS5's own operator, `column : "word"` plus the
  rowid (`search.py:374-375`). So stemming counts as it does in ranking, and a word can't rank a result without
  being named, except as M2 describes.
- **Fields are listed strongest first.** The list is built in `MATCH_FIELDS` order, with `regex` and `scope` after
  them.
- **Code against body.** `_prose_and_code` uses `Block.end`, `Section.own_end` and `Fence.end`, all exclusive, as
  documented in `parse.py:49`, `:57` and `:87`. Inline code is masked the way the parser masks it. The stem
  limitation is documented and tested.
- **The recall verdicts are right.**
  - `over_limit` is set before `below_best`, and `below_best` before the word and strength checks, as recall breaks
    in that order.
  - A paragraph is skipped before it is weighed, and gets `paragraph`.
  - Once 8 misses are recorded, the loop stops where recall stops.
  - `best` is the first attached score, as before. Near misses are in BM25 order.
  - `test_explaining_recall_never_changes_what_it_attaches` runs over every eval message.
- **SQLite.** Every new query reads with `fetchall` (`search.py:375`, `_has_term`, `_idf`). The candidates cursor is
  closed in `finally` (`search.py:214`), through `_paged`'s own `finally`, also when the loop breaks early.
- **Limits are in code.**
  - `NEAR_MISSES` is enforced by `miss()` and by the break, and tested (`len(misses) <= NEAR_MISSES`).
  - Reading past the stop is still bounded by `CANDIDATES`.
  - `why` costs about 4 queries per word per hit and is bounded by `limit` (200 at most): measured 65 ms at the cap.
- **Error positions.** Every `QueryError` with one place carries it, and `error_for` puts `position` and `length`
  into the 400 only for those (`server.py:249`). The parametrized test checks the underlined text, not just the
  numbers.
- **The standard library only.** `search.py`'s new imports are `dataclasses`, `re` and the package's own modules.
- **The UI.**
  - The answer shown is always this mode's (`SearchScreen.tsx:97`).
  - A stale answer is dropped by request key, `asked` (`:42`), so a late reply to an old query never shows.
  - The debounce is cancelled on every change.
  - The preview's tabs follow the tab pattern: roles, `aria-selected`, roving `tabIndex` and the arrow keys.
  - Recall checks pair a tick or a cross with "Passes"/"Fails" text.
  - On the phone, the agents list hangs from the bar's edge and closes on Escape and on an outside tap. The live
    check's fix is pinned by its test.
- **The build is current** (byte-identical, above). The diff and the new files hold no personal paths, names or vault
  content. The fixture agents (`Scribe`, `Warden`) are the e2e profiles that already exist, and `search.json` is
  `eval/vault`'s.

---

## Medium

### M1. Coming back to Search by the rail on the desktop drops the query from the URL, so a reload or a copied link shows an empty search. CONFIRMED (probe)
`ui/src/components/Shell.tsx:46`; `ui/src/components/SearchScreen.tsx:85-87`; `ui/src/search/state.ts:2-5`, `:24`.

`state.ts` promises that "the URL holds what is shown while the search screen is the current one". But:
- the shell's rail pushes `pathFor("search")`, which is `/app/search` with no query. Notes gets
  `pathForNote(currentNote())`; Search gets nothing equivalent;
- on the desktop, dockview keeps the search pane mounted, so `rememberSearch` (an effect on `search`) doesn't run
  again: the search hasn't changed.

**Probe** (`App` on the desktop, the test fake engine):
1. open `/app/search?q=sqlite` and wait for its result;
2. click Activity log in the rail, then Search.

Afterwards the box shows `sqlite` and its result, but `location` is `/app/search`. A reload then starts from
`DEFAULT_SEARCH`, because the module-level `last` doesn't survive a reload, so the search is gone. A link copied from
the address bar shows nothing either.

The Vitest test `the query in the URL runs at once, and survives the screen closing` (`SearchScreen.test.tsx:188`)
covers only the case where the screen is unmounted and mounted again, which is why it passes.

**Fix.** Treat the search screen the way the Notes screen is treated:
- export `searchPath()` from `state.ts`, which returns `searchUrl(last)`;
- have the shell push it for `search`.

Test: an `App` test named after the finding (`M1: …`) that repeats the probe and expects
`location.search === "?q=sqlite"`.

### M2. An exact alias hides every other alias match, so `match` doesn't list all the fields that matched. CONFIRMED (probe)
`src/praetorium/search.py:378-382`; `docs/http-api.md:252`.

When any alias equals a word, or all the plain words together, `_why` records `exact_alias` and skips the `aliases`
column altogether (`elif`). Any other query word that matched in the aliases is then named nowhere.

**Probe:** a note with `aliases: [SQLite, sqlite3 engine, …]`, searched for `sqlite engine`. Its bullets come back
with:
- `[{exact_alias: [SQLite]}, {title: [sqlite]}]`;
- nothing for `engine`, though `engine` matched in the aliases column and counted in the ranking (weight 2).

The owner's planning answer is that `match` "lists every field that matched … each with its words". Notes with
several aliases are common in this vault's style ("Duplicate delivery" beside `ErrDuplicateEvent` in the test note),
and so are multi-word queries.

**Related doc mismatch:** `http-api.md` says the words are "the query's own". For `exact_alias` they are the
aliases as written (`SQLite`, `The Lock Manager`). The UI relies on that ("Exact alias match `ErrDuplicateEvent`").

**Fix.**
- Always run `matched("aliases")`.
- Then list `alias` with the words that the exact alias doesn't already account for: words whose tokens aren't all
  in an exact alias.
- Say in `http-api.md` that `exact_alias`'s words are the aliases.

Test (`test_m2_…`): the probe's note and query expect `alias: [engine]` after `exact_alias`.

---

## Low

### L1. The inspector's ticks compare rounded numbers and can contradict the engine's verdict. CONFIRMED (probe)
`src/praetorium/api.py:90`, `:93`; `ui/src/components/RecallInspector.tsx:126`, `:136`, `:195`.

The engine compares unrounded numbers, but `_hit_json` rounds `strength` and `score` to 2 places, and the UI
compares those. Take a bullet with strength 1.596 against `min_strength` 1.6:
- the engine says `weak`;
- the UI shows `strength 1.60 (1.6 needed)` with a **Passes** tick, under the verdict "Too weak. Its words' strength
  is 1.60, under the 1.6 needed."

The probe rendered exactly that. The same can happen to the score check, since `relative × best` is computed from a
rounded `best`.

These borderline candidates are the ones the inspector exists for: the live check's real miss was 1.58 against 1.6.
The file's own header says "Nothing here decides anything: the engine does".

**Fix.** Either:
- the engine adds each check's outcome to every candidate (`checks: {words, strength, score}` as booleans) and the
  UI shows those; or
- the UI derives the failing check from `verdict` and shows numbers with enough digits that they never meet the
  threshold when they fail.

A test with a strength just under the threshold.

### L2. A regex or scope in one OR branch is given as the reason for every result. CONFIRMED (probe)
`src/praetorium/search.py:359-360`, `:390`.

`extra` is built once from every positive `Regex` and `Scope` and added to each hit. For `compost OR /chocolate/`,
the bullet "Gardening tips about compost." gets `[{body: [compost]}, {regex: [/chocolate/]}]`, though it doesn't
match the regex. Words are checked per hit; regexes and scopes aren't.

**Fix.** Test each `Regex` and `Scope` against the hit's own unit with the predicate `query.accepts` already uses
(`_unit(...)`), and list only those that hold. A test with the probe's query.

### L3. An unquoted query doesn't count as an exact alias when the alias holds a stop word. CONFIRMED (probe)
`src/praetorium/search.py:358`, `:378`.

For an alias `The Lock Manager`:
- `the lock manager` gives `alias: [lock, manager]`, because the parser drops `the` from the plain words;
- `"the lock manager"` gives `exact_alias`.

`http-api.md` promises an exact alias for "all its plain words together", which a reader takes to mean the text
they typed.

**Fix.** Compare both sides without stop words (normalise the alias through the same stop-word filter), or also
compare against the query's raw plain text. A test.

### L4. The underline is off by one per emoji before the error. CONFIRMED (probe)
`src/praetorium/query.py` (positions counted in code points); `ui/src/components/SearchScreen.tsx:407-409`.

The engine counts positions in Python characters (code points). `ErrorSpan` slices the JavaScript string, which
counts UTF-16 units. Some probes:
- `🙂 (` gives position 3 (the `(`), and the UI marks the space before it;
- `🙂🙂 [status` gives position 4, which the UI marks two units early.

The message's "at position N" counts code points too, which is right for a reader. Emoji are common in this vault's
titles, so they will turn up in queries (the 3e audit's L8 is the same issue in the switcher).

**Fix.** In `ErrorSpan`, index by code points (`Array.from(query)`), and keep the engine's counting. A Vitest case
with an emoji.

### L5. The filter menus misread a regex with a space, and can rewrite it. CONFIRMED (probe)
`ui/src/search/terms.ts:16-43`.

The comment says tokens split "outside quotes, parentheses, brackets and regexes", but nothing tracks `/…/`, and the
engine's regexes may hold spaces (`query.py:303-315`). For `/a repo:b/ lock`:
- the Repo menu shows `b/`;
- picking a repo gives `/a lock repo:x`. The regex is cut open, and the query now means something else.

**Fix.** Read a regex as the engine does: a `/` at the start of a token, up to a `/` followed by a space, `)` or the
end, with `\` escaping. A `terms.test.ts` case.

### L6. `why` reads a second snapshot, so a write between the two can leave a result with no reason. CONFIRMED (by reading)
`src/praetorium/api.py:230`, `:245-246`; `src/praetorium/search.py:362`; `src/praetorium/index.py:270-280`, `:358`.

`search` and `why` each open their own `index.snapshot()`, and each `snapshot()` starts with `sync()`. If an agent's
write lands between the two:
- the second `sync()` reindexes that note with new row ids (`next_rowid` is `max(rowid) + 1`);
- `_why`'s `rowid = ?` queries then find nothing, and the result goes out with `match: []`. The UI shows no reason.

The window is small, but the hub searches again right after agents write.

**Fix.** Wrap the search (or recall) and `why` in one `with self.index.snapshot():` in `Api.search`. `snapshot()`
is reentrant (`in_transaction`), so the inner ones join it.

### L7. With a budget, a bullet recall would attach but the budget cut is in neither list. CONFIRMED (probe)
`src/praetorium/api.py:224`.

`fit` trims `attached` after `recall` has decided, so a bullet that passed every check but didn't fit the budget is
neither a result nor a near miss. Probe: a message that attaches 2 bullets attaches 1 with `budget=1`, and the second
appears nowhere. The inspector never sends a budget, so the hub isn't affected; an HTTP caller asking `why` with a
budget is.

**Fix.** Either add the cut bullets to `near_misses` with an `over_budget` verdict, or say in `http-api.md` that the
explanation ignores the budget.

### L8. Docs lag the code. CONFIRMED (by reading)
- **`docs/http-api.md`'s hub UI section** documents the Notes addresses and `?theme=` (`:147-167`), but not the
  search screen's, which are user-facing interface:
  - `/app/search?q=…&unit=section&budget=N&all=1`, defaults left out;
  - `/app/search?recall=1&q=<message>`.
- **`ui/README.md:43-46`** lists the fake engine's routes without `/search` and `e2e/fixtures/search.json`. It
  repeats the 3e audit's L11; `fake-engine.ts`'s own header names it.
- **`http-api.md:252`, small inaccuracies:**
  - near misses carry `words` "not for a paragraph", but the key is present as `null`;
  - `filter`'s words are "the filters as written", but `_filter_text` writes them normalised: the key lower-cased,
    quotes dropped, `[p: "v"]` as `[p:v]`.

### L9. The preview's Links tab lists attachments as notes. CONFIRMED (probe and reading)
`ui/src/components/SearchPreview.tsx:133-141`, `:162`.

`resolved` maps every target, attachments included. The probe on the real engine: `![[cat.png]]` resolves to
`{"cat.png": "Attachments/cat.png"}`. The tab lists that as a note link, `cat.png` → `/app/notes/Attachments/cat.png`.
A click opens the Notes screen on a file it can't read. The heading reads "Links from this note", and its empty state
says "It links to no other note".

**Fix.** Keep only `dest`s that end in `.md` (or show attachments apart, as files). A test with an image embed.

### L10. The budget field keeps the last valid budget while showing an invalid one. CONFIRMED (by reading)
`ui/src/components/SearchScreen.tsx:278-284`.

Type `120`, then `12x`:
- the field is marked invalid;
- `onChange` isn't called, so the search, its results and the URL keep `budget=120`.

The count line and "What an agent would get" then describe a budget that isn't the one on screen.

**Fix.** Either drop the budget while the text is invalid (search without one, as an empty field does), or say
beside the field which budget is in force.

### L11. Accessibility details. CONFIRMED (by reading)
- **What each agent is doing is only in a tooltip** (`ActiveAgents.tsx:52`, `:59`). Screen readers get the name and
  the state ("Warden, Editing") but not the note. Keyboard users can't reach `title` on an `li` at all, and touch
  users on a desktop-width tablet can't either. Put `activity(agent)` in the visually hidden text, as the phone's
  list already shows it.
- **"Copied" isn't announced** (`SearchScreen.tsx:316-324`): only the button's label changes. A failed copy is
  silent (`() => undefined`). Add a polite live region, the same fix as the 3e audit's L10.
- **Any failure marks the query invalid** (`SearchScreen.tsx:351`): a network error or a 500 sets
  `aria-invalid="true"` on the query box, so a screen reader says the query is wrong. Set it only when the error is a
  400 `usage`, which is when `queryErrorSpan` or the status says so.

### L12. Test gaps.
- No test checks that `below_best` and `over_limit` near misses agree with the rule (score under `relative × best`;
  `limit` already reached). `test_recall.py` checks `few_words` and `weak` only, and nothing checks that near misses
  come in BM25 order.
- No test covers M1, M2 or L1-L5's cases (each fix should add one, named after the finding).
- The `CANDIDATES` cap is still untested (increment 2 noted it).

---

## Not covered, for the owner
- **The recall hook** lives outside this repository. The inspector's "What an agent would get" is
  `prae search --recall`'s print, as its caption says. If the hook formats the attachment itself, or caps the message
  shorter than the engine's 4,000 characters (`docs/eval.md:5-6` mentions such a cap), an agent sees something a
  little different. The owner's decision ("what a fresh agent session gets") is met for the bullets and their order.
  Whether the hook's text should be shown too is a question for the owner, not a defect.
