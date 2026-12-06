# Phase 2 gate audit: the fixes for issues #13, #14 and #15

Date: 2026-12-06. Scope: the uncommitted changes in the working tree of `phase-2-engine`, on top of `d667df3`:
- issue #14: `store.py` (`Store._plan_on_disk`, `PLAN_TRIES`, `PlanT`, `_on_disk`, and their use in `create
  --shared-name` and `rename`), the spec change in `docs/cli.md` ("Every write"), and the `issue14` tests in
  `tests/test_names.py`;
- issue #13: `tests/test_server.py::test_the_refuser_keeps_going_after_an_error`;
- issue #15: `tests/test_watcher.py::test_writes_through_praetorium_are_not_external`;
- `PLAN.md`: the two owner decisions dated 2026-12-06.

Every `file:line` refers to that working tree. At the start I recorded HEAD and a hash of `git diff`. Before writing,
I checked that both were unchanged.

**Method.**
- I read issues #13, #14 (with its comment), #15 and #20, every changed file, and the code the fix leans on:
  `rename.py` (`plan_rename`, `plan_new_note`, `_plan_links`, `_apply`), `index.py` (`refresh`, `_apply`, `note`,
  `snapshot`), `leases.py` (`admit`), `watcher.py` and the refuser in `server.py`.
- I wrote throwaway probes in a scratch folder outside the repo. They run this tree's `src` on a fresh copy of
  `tests/fixtures/vault`, and edit a note at chosen moments of a rename (by wrapping `plan_rename`, `Leases.admit` or
  `VaultIndex.note`). A second `open_index` connection stands in for the engine's watcher, or for another worker.
- To see whether each new test fails without its fix, I copied `src/`, `tests/` and `pyproject.toml` to the scratch
  folder, put HEAD's `store.py` (or a mutant of the new one) in the copy, and ran the tests there. I didn't stash,
  and changed nothing in the repository but this file.
- I ran the gate from the repo root (see "Gate").

**Summary.** 9 findings: **0 high, 3 medium, 6 low**.
- The fix does what issue #14 asked for in the case the issue and its tests describe: an outside edit that lands
  between the index's refresh and the plan is now re-read, kept, and recorded once, before the write's own version.
  The four new tests fail on HEAD's `store.py` and pass with the fix.
- But the check runs once, right after planning, and compares against values that can move under it. Three
  windows stay open, each CONFIRMED by a probe:
  - M1: an edit after the check and before the write is still lost with no trace, as before, in a smaller window;
  - M2: for the note being renamed, the check compares the disk with the index *as it is at check time*, not with
    the text the plan was built from. When another connection refreshes the index in between (the engine's watcher
    does, about once a second, and does so exactly when outside edits happen), the edit passes the check and is
    then written over;
  - M3 (older than #14, but it undercuts the fix): a plan isn't made in one index snapshot, so link offsets and
    note texts can come from different refreshes. The check compares texts only, so such a plan passes, and a link
    is left unrewritten and then dangles.
- The fixes for #13 and #15 are right about their races. #15's test now passes even if every poll fails (L3).
- `PLAN.md`'s new entry quotes the owner's real-vault queries and the topic of a personal note, in a public repo
  (L4).

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the issue:
- **The re-plan sees the disk.** `index.refresh(force=stale)` scans the vault again, and `_apply` re-reads a forced
  note even if its modification time and size look unchanged (`index.py:352`, `:374`), replacing its text, units
  and links. A forced note that is gone is in `removed`, so it is dropped and the links to it are re-resolved
  (`index.py:351`, `:380-381`). The next `make()` reads the new rows.
- **The deleted-note path.** Probes, with the note deleted right after the first plan:
  - a note whose links the rename rewrites (`demo-app`): the second plan leaves it out, and the rename goes ahead
    (`rewritten: ['Home.md']`), with the note still gone;
  - the note being renamed: the second plan raises `NoteNotFound` ("No note at 'Knowledge/SQLite.md'."), a
    `LookupError`, which `_op` logs as `refused`. Nothing moves.
- **A re-plan may change which notes are rewritten, and everything after it follows the new plan.** In `rename`,
  `before`, `originals`, `_report_outside`, the lease check (`store.py:751-752`), the schema checks and the writes
  all read the plan `_plan_on_disk` returned. In `create`, `_qualify_links` reads `links` after the re-plan, and
  admits its leases there (`store.py:578`). `Leases.admit` checks the scopes it is given against holders and
  earlier waiters (`leases.py:339-351`), so a note that only the second plan rewrites is checked too. The
  reservation that `_queue` took before the lock, from the first view, doesn't need to cover it: it only orders the
  queue.
- **The name checks are made again.** `names.check` for a rename runs inside `plan_rename` (`rename.py:137-138`),
  so every re-plan repeats it, and the clash check, on the refreshed file list. `create` skips `names.check` only
  when `shared_name` is set, and `_plan_on_disk` runs only then, so no check made before the re-plan is relied on.
  (The existence check at `store.py:518-520` is made before it; see "Outside these changes".)
- **`_report_outside` ordering.** It runs after the final plan and before the first write, with the hash of the text
  the plan was built from (`store.py:749-750`; `_qualify_links` at `:586`). The new tests check that the edit is
  recorded once, with `source: write`, and that the note's newest version holds what is on disk. The watcher, if it
  sees the same edit, waits for the vault lock and then finds the write's version, so nothing is recorded twice.
- **The refusal.** `PLAN_TRIES = 3` makes three plans and three checks, then raises `WriteRefused`. `_op` logs it as
  `refused` with the message as `reason`. Nothing in the vault is written before `_plan_on_disk` returns, so
  "Nothing was written" is true. The index has been refreshed, which is harmless.
- **Each #14 test fails without the fix.** On HEAD's `store.py`: 4 failed. The refusal test fails there on
  `store_module.PLAN_TRIES` (AttributeError); with the literal `3` in its place it still fails (no refusal). On
  mutants of the fix: dropping the moved note from the comparison fails the moved-note test; refreshing without
  `force` fails nothing (L2).
- **#13.** The refuser closes the socket and only then takes its lock to count it out (`server.py:714-716`), so
  `fileno() == -1` can be seen before `_count` drops. Waiting for the count, with the same deadline, removes the
  race without weakening the test.
- **#15.** A failed poll raises before `_seen` moves on (`watcher.py:100-101`), so retrying it in the test is what
  the engine's loop does.
- **Repository rules.** Standard library only (`typing.TypeVar`). The spec changed with the code. Each bug fix has
  a test (for the two flaky tests the fix *is* the test). No personal paths in code or tests; `PLAN.md` is another
  matter (L4).

---

## Medium

### M1. An outside edit after the check, and before the write, is still written over with no trace. CONFIRMED
`store.py:180-196` (the check, once), `store.py:747-789` (`rename`: everything between the check and each write),
`store.py:573-589` (`_qualify_links`), `docs/cli.md:127-130`.

`_plan_on_disk` compares the disk with the plan once, then returns. Everything after that works from the plan's
texts: `_report_outside` gets the planned hash, and `atomic_write` writes the planned rewrite. Outside editors
(Obsidian, a sync tool, a git pull by hand) don't take the vault lock. So an edit to a rewritten note that lands
after the check is overwritten, and since its hash is never seen, no `external_change` is recorded and the
version's `before` is the planned text. That is issue #14's failure, unchanged, in a smaller window.

The window isn't tiny. Before a rewritten note's write, `rename` still runs a `History` open and write per note
(`_report_outside`), the lease check, the schema checks, the move, `record_move`, the moved note's version, and the
version of every note written before it. That is one SQLite transaction or more per note, so for a rename that
rewrites many notes the last ones wait the longest.

Probe: wrap `Leases.admit` (it runs after the check) to append a line to `Projects/demo-app.md`, then
`rename("SQLite", "Knowledge/Notes")`:

```
edit kept in demo-app: False
external_change for demo-app: 0
```

`docs/cli.md` now says the edit "is kept and recorded as an `external_change`", without this limit.

**Fix.**
- Re-read each note immediately before its own `atomic_write`, and compare it with the text the plan rewrote:
  - before the first write (the moved note in `rename`; the first note in `_qualify_links`), a difference means
    "re-plan" (or refuse, as after `PLAN_TRIES`), with nothing written;
  - after the first write, a difference ends the write with the existing partway paths (`StoppedPartway` in
    `_qualify_links`; the "stopped partway" refusal in `rename`), after recording the edit with
    `_report_outside(path, <hash of what is on disk>)`. Running the operation again is already documented as safe.
- That leaves only the read-to-replace gap, microseconds, which no lock can close without the editor's help. Say
  so in `docs/cli.md`.
- Regression test: the probe above, in `test_names.py`, for `rename` and `create --shared-name`, asserting the edit
  is either kept or recorded and the write refused, never lost.

### M2. The note being renamed is checked against the index as it is at check time, not against the text the plan used. CONFIRMED
`store.py:745` (`lambda plan: {old: self.index.note(old).text, **plan.originals}`), `store.py:747`,
`store.py:769-771`, `rename.py:140`.

For the notes whose links are rewritten, `planned` returns `plan.originals`: the texts the plan captured. For the
moved note it returns `self.index.note(old).text`, read again from the database *after* `make()`. The index
database is shared: the engine's watcher refreshes it about once a second from its own connection, and so does
every other worker's or direct-mode command's `_op`, before it takes the lock (`watcher.py:9-11`). If one of them
picks up an outside edit of the note between `make()` and the check:
1. the plan's `moved_text` is built from the old text T0;
2. the check reads T1 from the index and T1 from the disk: no difference, no re-plan;
3. `before` is read from disk (T1), so `plan.moved_text != before.text`, and `atomic_write(target, plan.moved_text)`
   writes T0's text, with the link edits, over the edit.

The edit is recorded (`_report_outside` sees T1), so history keeps it, but the file loses it: the outcome #14 is
about. The watcher is most likely to refresh at exactly this moment, since it reacts to the same save.

Probe: wrap `plan_rename` so that, once it returns, it appends a line to `Knowledge/SQLite.md` and calls
`refresh()` on a second `open_index` connection, then `rename("SQLite", "Knowledge/Notes")`:

```
edit kept in moved note: False
external_change for SQLite: 1
```

The same probe without the second connection's refresh keeps the edit (that is the new moved-note test).

**Fix.** Compare the disk with the text the plan was built from. For example, have `plan_rename` record it
(`RenamePlan.moved_from`, read in the same snapshot as the rest; see M3) and return `{old: plan.moved_from,
**plan.originals}` from `planned`. Build `before` from that text too, rather than reading the disk a second time at
`store.py:747`; with M1's re-read before the move's write, a change after the check is then caught instead of
written over. Regression test: the probe above.

### M3. A plan isn't made in one index snapshot, so it can pair link offsets from one refresh with note text from another. CONFIRMED (older than #14)
`rename.py:193-208` (`index.file_paths()`, `index.all_links()`), `rename.py:143-144` and `:154-155`
(`index.note(src)` for `originals`, then again in `_apply`), `store.py:185`, `:193`.

`_plan_links` takes every link's line and columns from `all_links()`, and `_apply` applies them to
`index.note(src).lines`, read by separate queries outside a transaction. Another connection's refresh can commit
between them (the same writers as in M2). `originals` is then the *new* text, which matches the disk, so
`_plan_on_disk`'s check passes; but the edits' offsets are the old text's. `rewrite_target` on the wrong slice
usually finds no link and leaves it as it was, but the rename counts it as rewritten and the link no longer
resolves once the note has moved. If the shifted line holds another link at the same columns, that link is
rewritten instead.

Probe: wrap `VaultIndex.note` so that, the first time the plan asks for `Projects/demo-app.md`, it inserts a line
near the top of the file and refreshes a second connection. After `rename("SQLite", "Knowledge/Notes")`,
demo-app.md has the inserted line and `- [[SQLite]]`, unchanged and now unresolved. The rename reported no error.

This was there before #14, but the fix's promise in `docs/cli.md` ("plans again, so the edit is kept") rests on the
plan being made on one text.

**Fix.** Make each plan in one snapshot: `with self.index.snapshot(): plan = make(); base = planned(plan)` in
`_plan_on_disk`, then compare the disk with `base` outside it (`make()` doesn't write to the index, so the
read transaction is safe). The `qualify_own_links` call in `create` reads the file list after the plan; it can share
the snapshot or re-check. Regression test: the probe above (a note edited, and refreshed from a second connection,
inside the plan), asserting that the link is rewritten or the write refused.

## Low

### L1. A note that can't be read for a moment fails the write with a raw `OSError` and no `refused` event. CONFIRMED (by reading)
`store.py:819-824` (`_on_disk` catches `FileNotFoundError` only), `store.py:281-286` (`_op` logs `WriteRefused`,
`LookupError` and `LeaseHeld` only).

On Windows, reading a file while another program replaces it can raise `PermissionError`: issue #15 is this very
error. `_on_disk` lets it out of `rename` and `create --shared-name`, which then fail with "Permission denied", not a
refusal, and with no `refused` event. HEAD already read the moved note (and `_locked_note` reads one note) this way;
the fix now reads every rewritten note, so it meets the error more often in exactly the case it handles: a note an
editor is saving.

**Fix.** In `_on_disk`, treat any other `OSError` as "changed" (return a sentinel that never equals a text). The
note is then refreshed (`index._apply` keeps its old row on an `OSError`, `index.py:368-371`), planned again and read
again; if it stays unreadable for three plans, the write is refused with the existing message and event. Test: make
the read raise `PermissionError` once, then twice more than `PLAN_TRIES`.

### L2. Test gaps in the #14 tests. CONFIRMED (mutation and reading)
`tests/test_names.py:380-445`.
- **`force` isn't tested.** With `self.index.refresh()` in place of `refresh(force=stale)`, all four tests pass,
  because the probe's `append` changes the size and the modification time. Without `force`, an edit that keeps the
  size within the file system's modification-time resolution (FAT, some network shares; `docs/cli.md:120-121`) is
  re-planned on the stale index three times, then refused. Test: replace a word with one of the same length and put
  the old modification time back with `os.utime`; assert the edit is kept.
- **The deleted-note path isn't tested**, though issue #14's comment describes it. The probes in "What holds" make
  two short tests: a rewritten note deleted (the rename goes ahead without it), and the note being renamed deleted
  (`refused`, nothing moved).
- **A re-plan that changes the set of rewritten notes isn't tested:** for example, an outside edit that adds a link
  to the note being renamed in a note the first plan rewrote, or removes the only one. Assert that the second
  plan's notes are the ones written, and that a lease on a note only the second plan rewrites refuses the write.
- The refusal test relies on `store_module.PLAN_TRIES`; without the fix it fails on the missing attribute rather than
  on the behaviour. It still fails for the right reason with `3` in its place, so this is cosmetic.

### L3. #15's test now passes if every poll fails. CONFIRMED (by reading)
`tests/test_watcher.py:304-309`.

All the test's assertions are negative (`flagged == []`, `external(vault) == []`). Before the fix, a poll that
raised killed the thread and pytest failed the run on the thread's exception. Now every `OSError` is swallowed, so a
regression that makes `poll()` always raise (`_record` failing on a locked history, say) leaves `flagged` empty and
the test green. The `continue` also spins without a pause while the error lasts.

**Fix.** Count the polls that returned. After `stop.set()` and `join()`, call `w.poll()` once more in the main
thread, with no writer running, and assert it returns `[]` and raises nothing; assert at least one poll succeeded
during the writes. A `time.sleep(0.01)` before `continue` keeps a lasting error from spinning.

### L4. `PLAN.md` quotes the owner's real-vault queries and the topic of a personal note, in a public repository. CONFIRMED
`PLAN.md:499-509`; issue #20.

`CLAUDE.md`: "no personal paths, names or project details in code, docs, tests or fixtures". The repository is
public (`gh repo view`: `PUBLIC`). The new entry quotes two eval queries from the owner's private vault, says that
vault "gained a note on job applications on 2026-12-05", and names a commit of that vault (`a686f51`). Until now
`PLAN.md` described the real-vault eval only by its results. Issue #20, already public, quotes another of those
queries, with the owner's project name in it.

Two smaller points: the brief for this audit says the entry cites issue #20, but `PLAN.md` doesn't mention it; and
issue #20 isn't on the project board (its `projects` field is empty), though it was described as a Backlog item.

**Fix.** Describe the cases without their text: "a `nothing` case on a topic the vault has since gained a note on is
replaced by one nothing in the vault answers"; "one case sits on the attach threshold (strength 1.603 against
1.6)". Say "the vault's commit of 2026-12-05" rather than its hash. Add "(issue #20)" to the threshold entry. Edit
issue #20's example the same way, and add the issue to the board's Backlog. The queries themselves can stay in the
git-ignored `local/` report.

### L5. `docs/cli.md` promises more than the code does. CONFIRMED (by reading)
`docs/cli.md:127-130`.
- "so the edit is kept": not after the check (M1), nor in M2's and M3's cases. Once M1 is fixed, say what is left:
  an edit in the instant between the last read and the write.
- "recorded as an `external_change`": only for notes Praetorium has a record of (`_report_outside` skips a note with
  none, `store.py:200-204`). `docs/events.md:48` explains that exception for single-note writes; the new paragraph
  should point to it.
- The paragraph doesn't say what happens when a rewritten note is deleted during the plan (it drops out), or when the
  note being renamed is (the rename is refused). One clause each.

### L6. The refusal for a note that keeps changing is logged with `cause: check`, like a schema refusal. CONFIRMED (by reading)
`store.py:194-196`, `store.py:252-254`, `docs/events.md:37`.

`docs/events.md` defines `cause` as `check` for a refused write and `lease` for one blocked by someone else. A note
that kept changing is neither a broken rule nor a lease, and unlike a schema refusal, retrying is the fix. An agent
or UI that reads `cause` to decide whether to retry can't tell them apart. The single-note `if_match` refusal has
the same `check` cause today, so this is a choice to make once for both.

**Fix (optional).** Add `cause: changed` for both, raised as a `WriteRefused` subclass, and document it in
`docs/events.md`. Or say in `docs/events.md` that `check` covers both, and that the message says which.

## Gate
From the repo root, Windows 11, Python 3.13, with `-p no:cacheprovider` and `--basetemp` in a scratch folder outside
the repo:
- `ruff check`: all checks passed. `ruff format --check`: 108 files already formatted. `mypy`: no issues in 35
  source files.
- `pytest --cov`: **1 failed, 737 passed, 2 skipped; coverage 94.95 %** (the floor is 88 %), 287 s. The failure is
  the known flake #18, `test_stream.py::test_stream_cap_and_shutdown` (see "Outside these changes": this run shows
  which assertion fails). `tests/test_stream.py` alone then passed 3 runs of 3, and `test_names.py`,
  `test_server.py` and `test_watcher.py` together passed (161). Neither #13's nor #15's test failed.
- Coverage of the new code: `store.py:823-824` (`_on_disk` returning `None` for a deleted note) is never run, which
  matches L2's missing deleted-note tests. `186->194` is the loop running out without a `break`, which can't
  happen.

The #14 tests on HEAD's `store.py` (a copy outside the repo): **4 failed**, as described in "What holds".

## Outside these changes
- **Issue #18, now with its assertion.** In this gate run, `test_stream_cap_and_shutdown` failed at
  `tests/test_stream.py:178`, `assert first.next() is None`: after `d.stop()` the stream delivered an event
  (`{'id': 1, 'data': {'v': 1, 'seq': 1, ..., 'agent': 'guest', ...}}`) before it ended. So the time bound isn't
  the problem: an event recorded during the test can still be in flight when the engine stops, and the stream sends
  it before closing. It is the vault's first event, under agent `guest`, so most likely the test's own `/search`
  call, made without an identity (SUSPECTED: the summary cut off its `kind`). That seems right for the engine. The test should read events
  until `next()` returns `None` (with a bound on how many), and then assert that the stream ended. Worth adding to
  #18.
- **A file created at the target path during a rename or create is overwritten.** `rename` checks for a clash on the
  index's file list (`rename.py:133-136`), and `create` on the index and the disk (`store.py:518-520`), before
  planning. `os.replace` (`store.py:768`) and `atomic_write` replace an existing file without a word. An outside
  editor creating a note at exactly that path in the window loses it, with no record. Unlikely, and older than
  Phase 2's gate. Fix: create the target with `os.open(..., O_CREAT | O_EXCL)` (or check `exists()`) immediately
  before the move or write, under the lock, and refuse if it is there.
- **The in-lock refreshes aren't guarded.** `rename` (`store.py:740`), `create` (`store.py:517`) and now
  `_plan_on_disk` (`store.py:192`) call `index.refresh()` without the `suppress(OSError, sqlite3.Error)` used
  elsewhere. A busy or failing index database then fails the write with a raw error and no `refused` event. Failing
  is right (planning on a stale index is what #14 is about), but it should be a refusal with an event. Not new.
- A note edited outside during the window, in a note that *no* plan rewrites, may gain a link to the note being
  renamed; that link isn't rewritten. This is the same as an edit made just after the rename, and Obsidian behaves
  the same way, so I list it only for completeness.
