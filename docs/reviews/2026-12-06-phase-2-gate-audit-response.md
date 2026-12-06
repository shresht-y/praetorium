# Response to the Phase 2 gate audit

This answers `2026-12-06-phase-2-gate-audit.md`, finding by finding. Every finding is accepted and none is disputed.
The owner approved fixing all of them in the gate. The points outside these changes are Backlog issues, or comments
on the issues they belong to.

**How the fixes were checked:**
- Each fix has a regression test in `tests/test_names.py` or `tests/test_watcher.py`, named after its finding.
- Each was also checked the other way. A script undid one fix at a time in `store.py` and ran the tests named for it,
  then put the file back and compared it byte for byte. Every mutant failed its tests:

  | Fix undone | Tests that failed |
  |---|---|
  | M1, the check before the first change (`_unchanged`) | 2 of 2 |
  | M1, the check before each later note (`_still_as_planned`) | 2 of 2 |
  | M1, the check of the moved note before it is written | 1 of 1 |
  | M2, the plan's own text for the note being renamed | 1 of 4 (see M2) |
  | M3, the snapshot | 1 of 1 |
  | L1, any read error counts as a change | 2 of 2 |
  | L2, the forced refresh | 1 of 1 |

- L3 was checked with a test-only plugin that makes every poll fail. The new test fails. The earlier version of the
  test passed, after spinning for almost 4 minutes.

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 an outside edit after the check, and before the write, is still written over | Fixed | The write now compares notes with the disk twice more. **Before the first change**, `Store._unchanged` compares every note the write will change; an edit made since the plan's check refuses the write, with nothing written ("… changed on disk while the rename was being written. Nothing was written; try again."). **Before each later note**, `Store._still_as_planned` compares that note; an edit made since is recorded with `_report_outside` (the hash of what is on disk) and stops the write partway, through the existing paths: the "stopped partway" refusal in `rename`, `StoppedPartway` in `create --shared-name`. **For the note being renamed**, the file is compared again after the move and before its rewritten text is written; an edit there moves it back unchanged and refuses. What's left is the instant between the last read and the write, which no lock shared with outside editors can close; `docs/cli.md` says so. Tests: `test_m1_an_edit_after_the_plan_was_checked_refuses_the_write_before_anything_is_written` (the audit's probe, for `rename` and `create`), `test_m1_an_edit_after_other_notes_were_rewritten_stops_the_write_partway_and_is_kept` (both, and the edit is recorded once), `test_m1_an_edit_to_the_note_being_renamed_after_the_check_moves_it_back_unchanged`. |
| M2 the note being renamed is checked against the index at check time | Fixed | `plan_rename` records the text it built the moved note from (`RenamePlan.moved_from`), in the same snapshot as the rest of the plan (M3). `_plan_on_disk` compares the disk with that text, and `before` is built from it rather than read from the disk a second time. **Note on the test:** the audit's own probe (the watcher refreshes the index between planning and the check) is `test_m2_an_edit_the_watcher_indexed_while_the_rename_was_planned_is_kept`, but with M3's snapshot it passes even with M2's change undone, since the check then reads the planned text inside the same snapshot. So a second test covers what M2 adds on its own: `test_m2_the_note_being_renamed_is_written_from_the_text_its_plan_was_checked_against`, where an edit lands between the check and a second read of the disk. That one fails with M2's change undone. |
| M3 a plan isn't made in one index snapshot | Fixed | `_plan_on_disk` makes each plan and reads its texts inside `self.index.snapshot()`, and compares them with the disk outside it. `create`'s `qualify_own_links` still reads the file list after the plan; only the new note's own links depend on it, and they aren't affected by another note's text. Test: `test_m3_a_plan_reads_link_positions_and_text_from_one_snapshot` (the audit's probe: a line inserted above the link, and indexed by another connection, between the plan reading the links and reading the text; the link is rewritten). |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 a note that can't be read for a moment fails with a raw `OSError` | Fixed | `_on_disk` returns `None` for any `OSError`, which never equals a text, so the note counts as changed. It is planned again, and if it stays unreadable for three plans the write is refused with the existing message and a `refused` event. Tests: `test_l1_a_note_that_cannot_be_read_for_a_moment_is_planned_again`, `test_l1_a_note_that_stays_unreadable_is_refused_with_an_event`. |
| L2 test gaps in the #14 tests | Fixed | `test_l2_an_edit_that_keeps_the_size_and_time_is_still_seen` (a same-length edit with the old modification time put back; it fails with `refresh()` in place of `refresh(force=stale)`). `test_l2_a_rewritten_note_deleted_while_planned_drops_out` and `test_l2_the_note_being_renamed_deleted_while_planned_is_refused` (the two deleted-note paths). `test_l2_a_replan_that_adds_a_note_checks_its_lease` (a second plan that rewrites a note the first didn't, which another agent holds a lease on: refused, nothing written) and `test_l2_a_replan_that_drops_a_note_leaves_it_alone`. The deleted-note and re-plan tests guard behaviour that was already right, so there is no fix to undo. The refusal test's use of `PLAN_TRIES` is kept: it fails for the right reason with the literal in its place, as the audit found. |
| L3 #15's test passes if every poll fails | Fixed | The polling thread counts the polls that returned and sleeps 10 ms after an `OSError` instead of spinning. After the writes, one more poll runs in the main thread with no writer running, and must return `[]` without raising; the test also asserts that at least one poll succeeded during the writes. |
| L4 `PLAN.md` quotes the owner's real-vault queries and a personal note's topic | Fixed | Both 2026-12-06 entries are rewritten without the queries, the note's topic or the vault's commit hash ("the vault's last commit (of 2026-12-05)"), and the threshold entry cites issue #20. Issue #20's example is rewritten the same way. #20 is on the board's Backlog, and so are #16, #17 and #18, which also had no labels; they now do. The queries themselves stay in the vault's own repository. |
| L5 `docs/cli.md` promises more than the code does | Fixed | The paragraph now says: the plan is made from one consistent view of the index; an outside edit is recorded only when Praetorium has a record of the note (pointing to the exception in `docs/events.md`); a note deleted meanwhile drops out, and if it is the note being renamed, the rename is refused; a note unreadable for three plans is refused; the two later comparisons (before the first change, before each later note) and what each does; and the instant that is still open. |
| L6 a note that keeps changing is refused with `cause: check` | Answered in the docs | Kept as `check`, for this refusal and for `--if-match` alike, rather than adding a cause. `docs/events.md` now says `check` also covers a note that changed since the caller read it or that an outside editor changed during a multi-note write, that the `reason` says which, and that for these, reading again and retrying is the fix. Why: a new cause would change the event schema the UI (Phase 3) will read, for a case agents already handle by the message. It can be added then if the UI needs it. |

## A flake seen in the gate after the fixes
The first full run after these fixes failed once, in a 2h test these changes don't touch:
`test_l3_engine_json_keeps_the_start_time_after_a_late_bind`. That run's output was cut short, so its traceback is
lost, but reading the late-bind tests showed two races, both in the tests:
- **Mid-swap read:** they read `engine.json` while the engine may be replacing it. On Windows, a read that meets
  `os.replace` can be refused for a moment (the same as issue #15), and the error escaped `_until`.
- **Early read:**
  `test_a_listen_address_this_machine_lacks_yet_is_tried_again_until_it_binds` read `engine.json` right after
  `waiting` emptied, but the binder rewrites `engine.json` just after it stops waiting, so the read could still see
  the old addresses.

`tests/test_server.py` now reads `engine.json` through `_engine_info`, which tries a refused read again for up to 5 s,
and waits with `_until` for the late address to appear in it. **Checked:** a test-only plugin forces both races (every
other read of `engine.json` refused, every announce 0.3 s late). The committed tests fail under it, and the fixed ones
pass. Unpatched, `tests/test_server.py` passed 32 of 33 runs, 18 of them in three loops running at the same time; the
one failure's output wasn't kept either, so it is unexplained. The final full gate: ruff, format and mypy clean;
**753 passed, 2 skipped, no failures, coverage 95.08 %**.

## Outside these changes
- **Issue #18 with its assertion:** added to #18 as a comment, with the proposed test-only fix (read events until `next()`
  returns `None`, with a bound, then assert the stream ended).
- **A file created at the target path during a rename or create is overwritten:** issue #21, in the Backlog.
- **In-lock index refreshes fail with a raw error and no `refused` event:** issue #22, in the Backlog.
- **A note no plan rewrites gains a link to the renamed note during the window:** left as it is. It is the same as an
  edit made just after the rename, and Obsidian behaves the same way, as the audit says.
