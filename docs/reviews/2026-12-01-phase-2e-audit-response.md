# Response to the Phase 2e audit

Answers `2026-12-01-phase-2e-audit.md`, finding by finding. Every finding is accepted and fixed; none is disputed,
and none goes to the Backlog. The owner chose to fix all of them. The fixes were built in increments 7–11, each
reported on the task's issue. Each fix has a regression test, named below. Each test was checked the other way: with
the fix undone in the working tree (then restored, byte for byte), it fails. Two of the audit's own suggestions were
replaced by something else, as said below (H1's exclude pathspec, M1's `taskkill /T`).

The gate after the fixes: **454 passed, 1 skipped**, coverage 93.98%, with ruff clean and mypy clean for win32 and
for linux (before: 430 passed, 94.18%). mypy for linux had 2 errors in `sync.py` before increment 8 that the audit
didn't mention; they are fixed (below, under "Also fixed").

## High
| Finding | Status | What changed |
|---|---|---|
| H1 a partial ignore rule (`*.db`) lets sync commit `.praetorium/`, then wedges sync | Fixed (inc. 7) | `_exclude_state` now probes `.praetorium/__praetorium_probe__`, a name that no rule ignoring only some of the folder's files can match. So with `*.db` (in the vault or in global excludes), sync still adds `/.praetorium/` to `.git/info/exclude`. A batch whose staged paths include anything under `.praetorium/` is refused, and the path is unstaged, so no commit can hold it. **Not taken:** the `:(exclude).praetorium` pathspec. git exits 1 ("paths are ignored") whenever an exclude pathspec names an ignored folder, so it fails every normal commit. Tests: `test_h1_a_partial_ignore_rule_never_lets_the_state_into_a_commit` (two cases: `*.db` in the vault's `.gitignore`, and in a global excludes file) and `test_h1_the_state_staged_anyway_is_refused_and_unstaged`. |

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 on Windows, a git that outlives its timeout keeps the vault lock and the sync thread | Fixed (inc. 8) | Five changes. **(1) Real timeouts.** git runs under `Popen`, and a timeout kills the whole group: a job object on Windows, `killpg` on POSIX. The runner then waits on the pipes for 5 s at most, and removes an `index.lock` the killed git made. `taskkill /T`, the audit's suggestion, was tried first. It missed the hook's `sleep`, which Git for Windows' shell starts through its fork emulation, outside the parent-child tree. A job object catches every descendant, and it covers the `cmd\git.exe` launcher too. **(2) Commits run outside the vault lock.** Only `git add` and reading the event range hold it, so hooks and signing never keep writers waiting. **(3) A budget for the lock.** All git work in one hold shares 8 s (`LOCKED_BUDGET_S`), below the 10 s writers wait. A merge that overruns it is undone: `merge --abort`, or `reset --merge` when git was killed in `pre-merge-commit`, before `MERGE_HEAD` exists. **(4) A bounded stop.** `SyncLoop.stop()` waits 60 s at most, then logs and lets the engine exit. **(5) SUSPECTED point:** ssh runs with `BatchMode=yes` unless `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand` is set. git's stdin is also `DEVNULL` now, instead of the engine's. Tests use real processes: `test_m1_a_hook_that_outlives_the_timeout_is_killed_and_writers_never_wait`, `test_m1_a_slow_merge_is_undone_within_the_lock_budget`, `test_m1_stopping_does_not_wait_forever_for_a_stuck_step` and `test_m1_ssh_never_prompts_unless_an_ssh_command_is_configured`. They replace the simulated hang test. |
| M2 the HEAD-time rule drops agents from commit messages | Fixed (inc. 10) | No clocks. A batch takes the events after the last event sync committed, and keeps only those on files the batch changes. A file a commit by hand already took, or whose change was undone, isn't staged, so it drops out. If HEAD isn't sync's own commit, each file's events up to the one whose result HEAD already holds are dropped too (the event's note hash equals the hash of HEAD's copy, in LF or CRLF form). The time rule is kept only as the fallback when `sync.json` is lost. This also settles the live check's minor finding 2: an outside edit already in a commit by hand is no longer named again. Tests: `test_m2_attribution_survives_a_partial_commit_by_hand`, `test_m2_attribution_survives_a_commit_from_a_machine_whose_clock_runs_ahead` (the audit's two cases), `test_m2_an_agent_whose_change_was_undone_is_not_named` and `test_m2_changes_a_pull_brought_in_are_never_this_batchs`. The existing tests for a commit by hand and for sync's own merge still pass. |
| M3 a write in flight when the engine stops misses the final commit | Fixed (inc. 9) | `Engine.close` drains the worker pool before sync's last commit and push, so every request already taken gets its answer first. Waits are still cancelled and event streams still end first, so the drain is quick. Test: `test_m3_a_write_in_flight_at_stop_is_in_the_final_commit` (a real engine, an append slowed to 2 s, stopped 0.5 s in). |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 conflict markers reach the note on disk until the abort | Fixed (inc. 11) | Before merging, `git merge-tree --write-tree --name-only` says whether the merge would conflict, without touching the index or the files. On a conflict, sync halts with the files named and nothing to abort. A git older than 2.38 can't answer, so the merge runs and is aborted as before (documented). Tests: `test_l1_a_conflicting_pull_never_puts_markers_in_a_note` (the note is read after every git step: no markers, no `git merge`) and `test_l1_with_a_git_that_cannot_probe_the_merge_runs_and_is_aborted`. |
| L2 a failed fetch at the resuming pull delays the push of a merge by hand | Fixed (inc. 9) | The loop pushes after every pull that ends `up-to-date` too, not only `merged` or `resumed`. When nothing is ahead, `push()` only compares two local refs and records nothing. Tests: `test_l2_a_merge_by_hand_is_pushed_even_if_the_resuming_pull_failed_to_fetch` (the audit's scenario) and `test_l2_a_pull_with_nothing_ahead_pushes_nothing`. |
| L3 MCP tool calls skip the HTTP routes' bounds | Fixed (inc. 11) | One table, `mcp.BOUNDS`, holds the bounds: `search` `limit` and `budget`, `neighbors` `hops` and `limit`, `versions` `limit`, `events` `limit`. The routes read it, and `to_argv` checks tool arguments against it (exit 1, like the route's `400`). The tool schemas show `minimum` and `maximum`. Test: `test_l3_tool_calls_get_the_same_bounds_as_the_http_routes`, with the audit's `limit=-1`, `hops=50` and `limit=10**30`. |
| L4 a multi-line agent name forges commit trailers | Fixed (inc. 7) | `identity.checked` refuses an agent, role or session that isn't printable or is longer than 128 characters (`MAX_ID_LEN`, moved there from `server.py`), for every transport: HTTP, the CLI and the stdio bridge. As a second guard, `message()` replaces any control character in a name with a space. Tests: `test_l4_names_that_are_not_printable_are_refused`, `test_l4_a_name_with_a_line_break_adds_no_line_to_a_commit_message` and `test_l4_the_stdio_bridge_refuses_a_name_with_a_line_break`. |
| L5 test gaps: two mutation survivors and a simulated hang | Fixed (inc. 8, 10) | The `--` survivor: `test_l5_a_value_like_an_option_reaches_the_command_as_a_value` sends `-x` and `--tier=full`, which argparse would take for options. The masking survivor: `test_l5_a_failed_push_is_masked_even_when_git_does_not` uses a push failure whose stderr git didn't redact, and `test_l5_a_failed_git_is_masked` covers the runner. Both survivors are now caught. The simulated hang was replaced by real ones (M1). A partial ignore rule, a write in flight at stop and a partial commit by hand have tests (H1, M3, M2). |
| L6 `sync.json` rewritten without a lock | Fixed (inc. 7) | `_save` holds `.praetorium/sync.lock` (`file_lock`) around the read, the merge of keys and the write. Test: `test_l6_two_savers_at_once_keep_both_changes` (two savers, 150 saves each). |
| L7 docs that disagree with the code | Fixed (inc. 7–11) | Fixed in `docs/sync.md`: what `GET /sync` and `sync status` each show, timeouts, the state never committed, conflicts found before merging, the final commit, attribution. Fixed in `docs/http-api.md`: the `403` row's indentation, tools having the routes' bounds, stopping. Fixed in `docs/mcp.md`: both reserved agents, printable names, number bounds. Fixed in `docs/events.md`: the meaning of `aborted`. `praetoriumd sync status` no longer writes `.git/info/exclude`: `check(repair=False)` only notes that `.praetorium/` isn't excluded yet. Test: `test_l7_sync_status_changes_nothing`. |

## Also fixed
- **mypy for linux** reported 2 errors in `sync.py`, so CI's Ubuntu job would have failed. `OWN_GROUP` was annotated
  only in its Windows branch, and was inferred as `dict[str, bool]` on POSIX, which `Popen` rejects. It is now
  annotated once. The new Windows-only code (`ctypes.WinDLL`) sits behind a platform check that mypy follows, so
  mypy is clean with `--platform linux`, `darwin` and `win32`.
- **One fix of my own was dead code, and I removed it.** I first wrote a filter that dropped events pulled from git
  from a batch. It survived its mutation, because a pull's merge already saves the event range past those events.
  Its test (`test_m2_changes_a_pull_brought_in_are_never_this_batchs`) stays as a check of the behaviour.

## Live check after the fixes
The audit asked for "fleet while sync runs" and "stop" to be re-run after M1 and M3, over a network transport. Run 2
of the live check did that on 2026-12-02 (the private report, `local/task2e/report/`). Its remote was a git server
on loopback: smart HTTP behind basic auth, answering `401` without the password. Default timers.
- **Fleet:** 240/240 appends from 8 agents (HTTP, `/mcp` and the stdio bridge), in one batch commit, with 0
  duplicates and 0 attribution errors.
- **Missing credentials** (the password taken out of the remote URL, with Git Credential Manager as the helper): the
  pull failed in the same second without prompting, and writes went on in 38 ms. The password appeared in neither
  the engine log nor the events.
- **Conflict:** sync halted without merging and no markers reached the file. The merge by hand was on the remote
  50.9 s later, at the next pull.
- **Stop in the middle of a burst of 24 writes:** 16 were answered 200, and all 16 are in the final commit on the
  remote. The other 8 were refused at connect. Exit 0 in 1.8 s, a clean tree, no `index.lock`.

Not covered: an ssh remote, and a client on another machine.
