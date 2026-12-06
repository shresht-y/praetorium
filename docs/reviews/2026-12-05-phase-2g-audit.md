# Phase 2g audit: refuse a name another note already has, unless asked

Date: 2026-12-05. Scope: Task 2g (issue #9), uncommitted in the working tree of `phase-2-engine` on top of `cc67418`
(increments 1–4, the live check on a copy of the real vault, and the fixes for its findings G1–G3). That covers:
- the new `names.py`, and the changes to `links.py` (`Resolver.ambiguous`), `rename.py` (`_plan_links`,
  `best_target(..., unambiguous=True)`, `plan_new_note`), `store.py` (`create`, `_qualify_links`, `rename`),
  `errors.py` (`SharedName`, `AffectedLink`), `leases.py`, `api.py`, `server.py`, `client.py`, `cli.py` and `mcp.py`;
- the tests (`test_names.py`, and the changes to `test_cli.py`, `test_mcp.py`, `test_obsidian.py`, `test_ops.py`,
  `test_server.py`) and the Obsidian fixtures (`m9-cases.json`, `m9-obsidian.json`);
- the specs: the changes to `docs/cli.md`, `docs/http-api.md`, `docs/mcp.md` and `docs/events.md`.

Every `file:line` refers to that working tree. I copied `src/`, `tests/`, `docs/` and `tools/` to a snapshot outside
the repo at the start, and before writing checked that they were still identical to it.

**Method.**
- I read issue #9 (goal, acceptance criteria, the approved plan and every increment report), every new and changed
  file, and the live-check report (`local/task2g/report/report.md`, G1–G3). I formed my view from the code first.
- I ran the gate from the repo root (see "Gate").
- I wrote throwaway probes outside the repo, run with `PYTHONPATH` on this tree against fresh copies of
  `tests/fixtures/vault`:
  - a randomized check of the link planning: 400 generated vaults (notes called `Notes`, `notes`, `Plan`, `Index`
    and others, at the root and in nested folders, linked in every form from every folder), each followed by one
    `create`, `draft` or `rename` with `shared_name=True`, comparing every link's destination before and after;
  - one script per finding below, with `atomic_write` patched where a write had to fail.
- Nothing touched a real vault, the engine on the hub or any remote. I made no change to the repository except this
  file.

**Summary.** 8 findings: **0 high, 2 medium, 6 low**. Each is CONFIRMED by a reproduction or by reading the code.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## Gate
- `ruff check`, `ruff format --check`, `mypy` (31 source files): clean.
- `pytest --cov` (with `--basetemp` outside the repo and `-p no:cacheprovider`): **622 passed, 1 skipped, coverage
  94.68 %** (the floor is 88 %), 286 s. The same count as the G1–G3 fix report. The known intermittent
  `PermissionError` in `tests/test_watcher.py` didn't occur in this run.
- The gate is green, but it doesn't reach the findings below: none of them has a test (L5).

## What holds
Checked rather than taken from the issue:
- **No link reaches a different note, and none is left ambiguous.** The randomized check ran 400 vaults: 257 writes
  went through (the rest were refused for other reasons: a type's folder rule, an undated bullet, an existing
  path), 150 of them onto a name other notes had, and 552 links were qualified. **0** links changed destination, and
  **0** links to a note with the shared name were left with a target `Resolver.ambiguous` calls ambiguous. The forms
  covered: wikilinks with a heading, a block, an alias, an embed mark, a written `.md`, an escaped `\|` in a table
  row and a different letter case; frontmatter links; markdown links plain and in `<…>`; partial paths
  (`app/Notes`); explicit relative links (`./`, `../`); notes at the vault root; case-only clashes; and two or three
  existing notes with the name.
- **`Resolver.ambiguous` agrees with `Resolver.resolve`** (`links.py:64-80`). It strips and normalises the target
  as `resolve` does, says "not ambiguous" exactly when step 1 (a path from the root) would answer, and otherwise
  counts the step-3 candidates for the same first key that `resolve` uses. A same-folder link (`resolve`'s step 2)
  is still called ambiguous, which is right: it reaches its note only while it stays in that folder. A `./` or
  `../` link is never ambiguous and is left alone.
- **`best_target(..., unambiguous=True)` always ends on a target that names one note.** Its last option is the full
  path (`_wiki_candidates`, `_md_candidates`), which `resolve` answers in step 1. A captured link's destination
  always has the shared name, so it is always qualified to that full path, which reaches the same note before and
  after the new note exists. That is why `create`'s "rewrite first, then write the note" order is safe for the links
  themselves.
- **The heading, block, alias, embed mark, `.md` and `\|` are kept byte-for-byte**: `rewrite_target` replaces only
  the target group (`WIKI_TARGET` stops before `#`, `|` and `\|`). `test_rename_with_the_flag_qualifies_links_as_obsidian_does`
  asserts the exact text.
- **The refusal can't be bypassed.** HTTP `/ops/create`, `/ops/draft` and `/ops/rename` reach `Store` with
  `shared_name` read by `Request.switch`, which refuses anything but `true`, `false` or null (`server.py:216-223`).
  MCP refuses a non-boolean argument in `to_argv` (`mcp.py:177`). Client mode sends the field only when true and
  rebuilds `SharedName` from the 409 body. In `rename`, the lease-scope callback plans with the same flag
  (`store.py:665-667`); without it, the callback's `SharedName` is swallowed by `_queue`, and the operation then
  refuses under the lock and logs it.
- **Leases cover every note a shared-name write rewrites.** A lease on a note that `rename --shared-name` only
  qualifies (it holds `[[Notes]]` to the *other* note) refused the rename with nothing written; with `wait=2` the
  rename queued and waited 2.0 s for it. `create` refuses on a lease, with G2's hint, after checking the new note's
  schema and before writing anything (`store.py:535-543`).
- **Names are compared as the plan says**: ignoring case, over indexed `.md` files only, so `Templates/`,
  attachments and aliases don't count (`names.py:20-25`).
- **The Obsidian comparison.** The capture scenario left `DIFFERENCES`, and the new deeper-path scenario's recorded
  texts show Obsidian writing the full path (`[[Archive/Old/Notes]]`, `[[Projects/app/Notes]]`) and keeping
  `[[Old/Notes]]`, as Praetorium does.
- **Repository rules.** `names.py` and the changes import only the standard library and the package. No personal
  paths, names or hosts in code, tests, fixtures or docs.

Where 2g falls short is outside the link planning: what other parts of the engine make of the new create path
(M1, L1), and what happens when one of its writes fails (M2).

Fix first, in this order:
1. M1: git sync attributes the notes a `create`/`draft --shared-name` rewrote.
2. M2: version (and say) each rewritten note as it is written, as 2f M1 did for migrations.
3. L1: schema-check every rewritten note before the first write.
4. L5: the tests listed there.

---

## Medium

### M1. Git sync doesn't attribute the notes a `create --shared-name` rewrote: their commit lines say "no change recorded by Praetorium". CONFIRMED
`sync.py:720-725` (`_paths` reads `rewritten` only when `event["kind"] == "rename"`), `store.py:513-521` (the
`create`/`draft` event carries `rewritten`), `docs/sync.md:81-83`, `docs/events.md:44`.

- **What goes wrong.** Git sync explains each changed file from the events whose `_paths` include it (audit 2e
  M2's fix). `_paths` knows that a `rename` event changed the notes in its `rewritten` list, but 2g gave `create`
  and `draft` the same field and `_paths` wasn't taught it. Every note whose links a `create --shared-name`
  qualified goes into the next batch commit as "no change recorded by Praetorium", with no agent in its line. The
  agent's `Praetorium-Agent:` trailer is still there, from the new note. The "cut" logic in `Sync._batch`
  (`sync.py:398-408`) also skips those files, so if a person commits them by hand the event can't be matched to
  them.
- **Evidence.** A fixture copy, `create project SQLite --shared-name`, then `sync.message` on the three changed files
  and the batch's events:

  ```
  rewritten: ['Home.md', 'Projects/demo-app.md'] links 2
  praetorium: 3 files by Auditor

  Projects/SQLite.md (new): Auditor (create)
  Home.md: no change recorded by Praetorium
  Projects/demo-app.md: no change recorded by Praetorium
  ```
- **Why the tests pass.** No test runs a shared-name create through sync or `sync.message`; the live check ran
  without git sync.
- **Fix.** In `_paths`, add `detail["rewritten"]` for any write event that has it (`create`, `draft`, `rename`), not
  only `rename`. Update `docs/sync.md:82` ("for a rename, or a create or draft with `--shared-name`, every note whose
  links it rewrote"). Regression test: `test_m1_a_shared_name_create_names_its_agent_on_every_rewritten_note`,
  checking `message()` for the rewritten notes.

### M2. A `create --shared-name` that fails partway leaves notes rewritten with no version and no event, under a refusal that implies nothing happened. CONFIRMED
`store.py:544-548` (`_qualify_links` writes every note, then versions them in a second loop), `store.py:517-521`
(the new note is written after the links, in `_finish`), `store.py:70-81` (`atomic_write` raises `WriteRefused` when
a file stays locked).

This is the shape audit 2f M1 fixed in `Store.migrate`, repeated in the new path.
- **Failure between rewrites.** On Windows, `os.replace` fails while another program holds a file open (Obsidian,
  an indexer, antivirus, a sync client). If the second note `_qualify_links` writes is held:
  - the first note is already rewritten, with no version and no event;
  - the error names only the file it couldn't write;
  - the log shows one `refused` (op `create`).

  The engine's watcher then reports that note as an `external_change` by agent `external`, or not at all if
  the history had no record of it. The agent, told its create was refused, has no way to learn that a note it
  didn't name was changed.
- **Failure after the rewrites.** If the new note's own write fails (disk full, `mkdir` on a path holding a file),
  every rewritten note has a version with op `create` and `links_to` set to a note that doesn't exist. The only
  event is the `refused`.
- In both cases the qualified links still reach the same notes (see "What holds"), so nothing is retargeted. The
  harm is to the record: attribution, history and the agent's picture of what happened.
- **Evidence.** A fixture copy plus `Archive/Ref.md` holding `[[SQLite]]`, then `create project SQLite --shared-name`:
  - With `atomic_write` patched to fail on the second call:

    ```
    refused: Home.md stayed locked by another program, so it wasn't written.
    write calls: ['Ref.md', 'Home.md']
    Archive/Ref.md changed on disk: True      versions: []
    events: [('refused', 'SQLite', 'create')]
    ```
  - With only the new note's write failing:

    ```
    Projects/SQLite.md exists: False
    Home.md line 11: - [[Knowledge/SQLite]]: lessons about SQLite.
    Home versions: [('baseline',), ('create',)]
    events: [('refused', 'SQLite', 'create')]
    ```
- **Rename** (`store.py:693-701`) has the same write-all-then-version shape. That predates 2g, but 2g sends more
  notes through it (every note that only needs qualifying).
- **Why the tests pass.** No test makes a write fail in `_qualify_links` or in `rename`.
- **Fix.**
  - Version each rewritten note right after its write, inside the loop, as `migrate` now does.
  - On a failure after the first write, raise an error that names the notes already rewritten and says that their
    links were only qualified, so they still reach the same notes. Rerunning the create is then safe.
  - Consider recording the `create` event's `rewritten` even when the note itself fails, or a separate event, so
    git sync and the graph see the change.
  - Do the same in `rename`.
  - Regression test: `test_m2_a_shared_name_create_that_fails_partway_says_what_it_rewrote`, with `atomic_write`
    patched to fail on the second note, checking the message, the versions and the events.

## Low

### L1. Qualifying a link can make the rewritten note break a schema rule, and it is written anyway. CONFIRMED
`store.py:529-548` (only the *new* note is checked: `self._check(None, parse_note(path, new_text), …)`; the notes it
rewrites never are), `docs/cli.md:190` (only the new note's schema is mentioned).

A note's frontmatter `summary` may hold a wikilink, and the parser indexes it as a link. Qualifying it makes the
summary longer. With a 200-character limit:

```
Knowledge/Edge.md   summary: "See [[SQLite]] xxx…"   (200 characters; no violation)
create project SQLite --shared-name   ->  rewritten: Home.md, Knowledge/Edge.md, Projects/demo-app.md
Knowledge/Edge.md   violations after: The summary has 210 characters; the limit is 200.
```

Every other write refuses a change that adds a violation. Here the note's next write still passes, since
`new_violations` only counts new ones. But `prae check` and the review queue now flag a note that no agent asked to
change. `rename` doesn't check the notes it rewrites either; that predates 2g, but 2g's qualifying makes these links
much longer. **Fix.** In `_qualify_links` (and in `rename`), run `self._check(original, rewritten)` on every
rewritten note before the first write. Refuse with a message naming the note and the rule, so the caller can shorten
the summary or pick another name. Add a test with a summary at the limit.

### L2. A case-only rename, or a move, of a note that already shares its name is refused as if it created the clash. CONFIRMED
`names.py:32` (`same_name(files, path, moving)` finds the other notes whatever `moving`'s own name is),
`rename.py:136-137`, `docs/cli.md:213-214` ("Changing only the letter case of a note's own name is allowed").

With `Knowledge/SQLite.md` and `Archive/SQLite.md` both in the vault, `prae rename Knowledge/SQLite.md
Knowledge/sqlite` is refused:

```
refused: Knowledge/sqlite.md would share its name with Archive/SQLite.md. 2 links to it would depend on Obsidian's
tie-break: Home.md (1), Projects/demo-app.md (1). …
```

The name is already shared, and those two links already depend on the tie-break (they reach `Archive/SQLite.md`,
the shorter path). A case-only rename in place can't change any resolution: the tie-break compares folder, length
and then the path, and two paths in different folders already differ before the name. The docs promise that a
case-only rename is allowed. A *move* of an already-shared note to another folder can change the tie-break, so
refusing it is defensible, but "would share its name" misdescribes it, and it blocks an agent from tidying up a clash
that already exists. **Fix.**
- When `moving` and the new path differ only in letter case, skip the check.
- When `moving` already has the name, word the refusal as "already shares its name with …; moving it changes
  which note these links reach", and list only the links whose destination would change.
- Add tests for both.

### L3. Links in a shared-name note's own body reach the new note itself, unmentioned. CONFIRMED
`store.py:512-517` (`plan_new_note` plans only links that exist before the write; the new note's own text isn't
looked at).

`create project SQLite --shared-name --body "## Notes\n\n- 2026-12-04: see [[SQLite]] for the gotchas\n"` writes
`Projects/SQLite.md`, whose `[[SQLite]]` now resolves to `Projects/SQLite.md` itself: a same-folder link, which the
2g refusal would call ambiguous. An agent that writes a project note about SQLite and links to "the" SQLite note
means `Knowledge/SQLite.md`. Obsidian would do the same with typed text, and the acceptance criterion speaks of
links that existed before the write, so this is not a broken guarantee. But the live check's "no link target
ambiguous" held only because its scenarios created notes with no such links. **Fix.** In `create --shared-name`,
qualify a link in the new note's own text whose target has the shared name, to the note it reached before the write
(the existing note's full path). Or refuse with a message naming the link. Either way, say it in
`docs/cli.md#shared-names`.

### L4. The refusal message grows with the vault: every linking note is listed, in the message and in each `refused` event. CONFIRMED (by reading)
`errors.py:86-90` (`counts` joins every note that holds an affected link), `store.py:229-230` (the message is the
event's `reason`).

The plan chose a full list for the JSON, and that is fine. But the *text* (what a CLI user and a non-JSON MCP agent
read), and the `reason` stored in the event, also name every note. For a generic name, which is exactly what the
issue says agents pick ("Index", "Notes"), a vault with a few hundred linking notes gives a message of several
kilobytes. That message lands in an agent's context, and is stored again on every retry. **Fix.** In the text, name
the first ten notes and add "and N more (`--json` lists them all)". Keep the full list in `to_json()`.

### L5. Test gaps. CONFIRMED (by reading)
- No test for M1 (sync attribution of a shared-name create), M2 (a write failing in `_qualify_links`, or the new
  note's write failing after it) or L1 (a rewritten note breaking a schema rule).
- **Leases in `rename --shared-name`.** No test that a lease on a note that the rename only *qualifies* refuses it,
  or that `rename --wait --shared-name` queues for those notes. Both work today (see "What holds"). But if the scopes
  callback stopped passing `shared_name`, `_queue` would swallow the resulting `SharedName` and skip the reservation
  with no error, and the wait would silently stop covering those notes.
- **Flag paths covered only by the live check and this audit's randomized check:**
  - a case-only clash with the flag;
  - a new note at the vault root (type `moc`) capturing `[[name]]` links;
  - a partial-path link (`[[B/Notes]]`) that becomes ambiguous;
  - two or more existing notes with the name, with the flag.

  A small property test like the randomized check above (fixed seeds, a few dozen vaults, every link's destination
  before and after) would guard the whole planner cheaply.
- **The Obsidian comparison.** `tests/test_obsidian.py:60` now passes `shared_name=True` for *every* scenario, so
  none runs the default path. A one-line check that the scenarios which don't share a name aren't refused without
  the flag would keep "no change for names that aren't shared" covered there too.
- **Existing tests.** `tests/test_ops.py:305-317` was edited, though the acceptance criterion says the existing
  tests pass unchanged. The edit is right (that test renames onto a shared name on purpose), and increment 1 reported
  it, so this needs only a line in the audit response.

### L6. Docs that say more, or less, than the code. CONFIRMED (by reading)
- `docs/cli.md:222-223`: "counts, per note, the links to them". The counts are per note the links are *written in*
  (`errors.py:88`), and nothing in `docs/cli.md` or `docs/http-api.md:86` says which of `note` and `dest` is which.
  Say "`note`: the note the link is written in; `dest`: the note it reaches now".
- `docs/cli.md:226-228`: "When one of the notes is at the vault root … no link becomes ambiguous; the refusal says
  so". The refusal says so only when no link would change (`errors.py:99-109`). When the *new* note is the one at
  the root, `[[name]]` links are captured, and the refusal lists them as captured instead.
- `docs/cli.md:213-214`: the case-only rename promise (L2).
- `docs/cli.md:217` and the `create` entry: "nothing written" holds for the refusal itself, not for a failure
  partway through the rewrites (M2). Say what a partial failure leaves once M2 is fixed.
- `docs/sync.md:82`: see M1.

---

## Outside 2g's changes
Not numbered, since 2g didn't introduce them:
- `rename` and `_qualify_links` take the rewritten notes' text from the index (`plan.originals`), not from disk
  under the lock. `_report_outside` is given the index's hash. An outside edit that lands after the refresh inside
  the lock would be overwritten without a trace. The window is milliseconds, and `rename` has always had it.
  Re-reading each note from disk under the lock and refusing on a mismatch, as `_locked_note` does, would close it
  for both.
- The intermittent `PermissionError` in `tests/test_watcher.py` that increment 4 traced to the base commit.

## Verdict

**Not ready to commit until M1 and M2 are fixed. Nothing blocks the design.** The part of 2g that matters most, the
link planning, held under everything I tried: no link changed destination and none was left ambiguous across 552
qualified links in 400 generated vaults, with every link form, root notes, case-only clashes and several notes
sharing a name. The refusal can't be bypassed through HTTP, MCP, client mode or rename's lease planning, and leases
cover every note a shared-name write touches.

Must change first:
1. **M1**: `_paths` reads `rewritten` from `create` and `draft` events, with the test and the `docs/sync.md` line.
2. **M2**: each rewritten note versioned as it is written, and an error that names what was rewritten, in
   `_qualify_links` and `rename`, with the test.
3. **L1**: rewritten notes schema-checked before the first write, with the test.
4. **L5**: the missing tests.

L2–L4 and L6 can land with these fixes, or go to the Backlog with the owner's agreement.
