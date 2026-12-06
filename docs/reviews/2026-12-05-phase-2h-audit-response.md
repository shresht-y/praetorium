# Response to the Phase 2h audit

This answers `2026-12-05-phase-2h-audit.md`, finding by finding. Every finding is accepted and none is disputed.

**What happened to each** (the owner approved fixing all of them in 2h):
- M1 and L1–L8 are fixed, each with a regression test named after it.
- L9: the non-ASCII part is fixed. Its three checks ran on the hub with the owner: two passed, and the third (an
  ordinary prompt can't disable the task) is now documented and said by `install`. Pushing with real credentials
  from the task is a known limit for the closing summary (see L9).
- L10's gaps are covered by tests.
- The two points outside 2h go to the Backlog: issues #16 and #17. A flake seen in the gate is #18.
- AC3: the closing summary words it as "`praetoriumd stop` makes git sync's last commit", and records that a
  reboot is a hard kill (see "AC3").

**How the fixes were checked:**
- Each fix has a regression test. Each was also checked the other way: with its fix undone in the working tree,
  the test fails. The file was then restored from a copy and compared byte for byte.
- That covers 12 undone fixes: M1 (the atomic folder, the warning), L1 (both tests), L2, L3, L4, L5, L6, L8 (`--wait
  0`, the URI) and L9.
- L5's test first passed with its fix undone. The test's temporary vault grants nobody else access, so there was
  nothing for the fix to remove. The test now opens the vault to Authenticated Users first (`chmod 777` on POSIX),
  and fails without the fix.
- The L10 tests guard code that was already right, so there is no fix to undo.

**Gate after the fixes** (Windows, Python 3.13): ruff, format and mypy clean; the last full run, after the hub
checks, 734 passed, 2 skipped, coverage 94.96 %, no failures. An earlier full run had two failures, both
load-sensitive tests that pass when rerun: #13 (`test_the_refuser_keeps_going_after_an_error`) and #18
(`test_stream_cap_and_shutdown`, new; see "A flake seen in the gate").

## Medium
| Finding | Status | What changed |
|---|---|---|
| M1 the token folder is owner-only on the first try only, and an existing one is never checked | Fixed | **Atomic:** `private_dir` makes the folder under a temporary name next to its place (`.<name>.<random>.tmp`), restricts it (`private.restrict`: the ACL on Windows, mode 0o700 on POSIX), then renames it into place. A failure removes the temporary folder, so nothing is left for a later run to use. A folder made meanwhile by another run is checked like any existing one. **Existing folders:** never changed, but `token new` and `serve` (so `autostart install` too) warn when accounts other than this one, SYSTEM and Administrators may write the token folder. The warning names them and prints the command that restricts it: `icacls "<folder>" /inheritance:r /grant:r "*<your SID>:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" /remove:g <their SIDs>`, or `chmod 700` on POSIX. On Windows, who may write is read from the folder's SDDL (`icacls /save`): an allow entry with a right that lets an account change the folder's files or its ACL, or an owner other than this account. Deny entries never count. A folder it can't check gets a warning saying so. The same applies to the log folder (atomic). `docs/http-api.md` no longer says `%APPDATA%` is private; it says what is made, what is checked and why. `docs/windows-hub.md` §2 says an existing folder keeps its ACL and is warned about. Tests: `test_m1_a_folder_whose_restriction_fails_is_not_left_behind` (and `token new` refuses again rather than writing into an open folder), `test_m1_a_token_folder_left_open_by_a_failed_restriction_is_not_used_silently` (the CLI warning and its command), `test_m1_who_may_write_reads_the_folders_acl` (SDDL cases: a modify grant counts, read-only and deny don't, a foreign owner counts, change-ACL counts), `test_m1_an_existing_folder_open_to_others_is_found_on_windows` (a real grant to Authenticated Users is found, and the printed command, run as is, removes it) and `test_m1_a_folder_it_cannot_check_is_said_too`. **Found while fixing this:** `icacls /save` writes UTF-16 without a byte-order mark, so it is read as UTF-16 LE. |

## Low
| Finding | Status | What changed |
|---|---|---|
| L1 `stop` from a fenced account prints a raw access error | Fixed | `request_stop` wraps the whole check: a `PermissionError` at any step (the lock test, reading `engine.json`, the write) becomes the spec's message, "Access to … is denied: only an account that may write the vault's state folder can stop its engine." `running()` tests for the lock with `os.stat`, not `Path.exists()`, which reads an access error as "no such file" on Python 3.12+. Tests: `test_l1_stop_by_an_account_shut_out_of_the_state_folder_gets_the_promised_message` (the lock test refused) and `test_l1_stop_through_a_real_deny_entry_says_who_may_stop` (Windows: a real deny entry on `.praetorium`, through `praetoriumd stop`). **Found while writing the second:** a deny of `F` for your own account can't be taken off again when the folder carries an inherited OWNER RIGHTS entry (as the test's temporary folder does), since that entry removes the owner's implicit right to change the ACL. The test denies reading and writing data only, which is what `stop` needs, and so it can remove its deny. |
| L2 a check of the lock can make a starting engine refuse itself | Fixed | `Claim` retries the lock for `CLAIM_WAIT_S` (1 s) before refusing. Test: `test_l2_an_engine_starting_while_a_check_holds_the_lock_waits_for_it` (the lock held for 0.2 s by another handle; the claim succeeds; a lock held for good is still refused once the wait is up). |
| L3 `engine.json`'s `started` becomes the late bind's time | Fixed | `Claim.announce` takes `started`, and the daemon passes `Engine.started`, so `engine.json` and `GET /health` agree. Test: `test_l3_engine_json_keeps_the_start_time_after_a_late_bind` (the address binds more than a second after start). |
| L4 a failed `engine.json` write ends the binder, or the engine | Fixed | `Daemon._announce` catches `OSError` and `WriteRefused`, says so with `notice()` ("can't update …; carrying on without it") and carries on, at start and in the binder. Test: `test_l4_a_failed_engine_json_write_is_said_and_the_engine_carries_on` (the first two writes fail; two waiting addresses both end up listening; the third write lands). |
| L5 the engine's state folder isn't owner-only in code | Fixed | When `Claim` creates `.praetorium/`, it uses `private_dir`: this account and SYSTEM only. One that exists already (made by `prae`, or before 2h) is left as it is, and `serve` warns at start when other accounts may write it, with the command that restricts it. A warning about the vault folder's own ACL was not added: the vault is the owner's to share as they choose, and the fence in `windows-hub.md` §4 covers the agents. Test: `test_l5_the_state_folder_an_engine_makes_is_its_account_only` (in a vault Authenticated Users may modify). |
| L6 a `--log-file` inside the vault is committed and pushed | Fixed | `_check_log_file` refuses a log in the vault outside `.praetorium/`. `main` runs it before opening the log, so a refused log file is never made; `_serve_checks` runs it too, so `autostart install` refuses as well. Documented in `docs/http-api.md` and `docs/windows-hub.md` §5. Test: `test_l6_a_log_file_in_the_vault_is_refused_before_it_is_made`. |
| L7 `windows-hub.md` §5–§6: the upgrade row, elevation, the interactive console | Fixed | **(a)** The upgrade row is now: disable the task, `praetoriumd stop --vault "<vault>"`, `uv tool upgrade praetorium`, enable the task, run it. **(b)** §5 says to elevate as your own account (which must be an administrator), and what to pass otherwise (`--user`, `--token-file`). **(c)** §5 and `docs/http-api.md` say an interactive task runs in a console window, and closing it is a hard kill. `pythonw.exe` was not adopted: an engine without `--log-file` would then lose its standard error entirely. |
| L8 `--wait 0`, the task's URI, a cached interpreter | Fixed | **`--wait 0`:** prints "Asked the engine … to stop" and exits 0; documented. Test: `test_l8_stop_with_wait_0_asks_and_returns_at_once`. **URI:** `task_xml` takes the task's name, and `autostart install` passes `--name`. Test: `test_l8_the_tasks_own_uri_is_the_name_it_is_registered_under`. **Cached Python:** `install` warns when `sys.executable` is under a `uv\cache` folder (`autostart.cached_python`). Test: `test_l8_a_python_in_uvs_cache_is_warned_about`. |
| L9 what the live check didn't exercise | Fixed in part; the hub checks are below | **Non-ASCII paths, fixed.** A probe on the desktop registered a throwaway task whose vault path held `é` and `ü`, then read it back. `schtasks /Query /XML` wrote it in the OEM code page (cp437 here: `é` is byte 0x82), which the ANSI code page can't decode. `_schtasks` now decodes with `autostart.oem_encoding()` (from `GetOEMCP`), `errors="replace"`. Test: `test_l9_schtasks_output_is_read_in_the_oem_code_page`. **On the hub, with the owner** (the fixed code, `local/task2h/report/`): **sleep and resume:** the laptop slept 50 minutes; within a minute of waking, the engine that had served since boot (same process) answered on the tailnet address, nothing `waiting`. **Tailscale restarted while serving** (a one-off SYSTEM task, `Restart-Service Tailscale`): the tailnet went away and came back 2 s later, and the same engine answered on it at once, with nothing logged. A socket bound to the tailnet address keeps working across both. **Disabling the task from an ordinary prompt:** refused, "access is denied", when `install` ran elevated. `windows-hub.md` §6 and `docs/http-api.md` now say the `schtasks /Change`, `/Run` and `autostart remove` steps need an elevated prompt in that case, and `install` says so when it runs elevated (test: `test_install_says_to_change_the_task_from_an_elevated_prompt_when_it_was_made_from_one`). **Found on the hub while copying the fixes over:** over SSH, `autostart status` named the account `WORKGROUP\<name>`, because an SSH session sets `%USERDOMAIN%` to the workgroup. `status`, and `install`'s default `--user`, now take the name from `whoami` (`private.current_account`). Tests: `test_whoami_gives_the_accounts_name_and_sid`, and `test_the_default_account_and_log` and the F2 test with `USERDOMAIN=WORKGROUP`. **Pushing with real credentials from the task:** not tried in 2h. The live check pushed to a local bare remote. It goes into the closing summary as a known limit, with the check to run when the hub's vault gets its real remote: a push from the task, then `praetoriumd sync status`. |
| L10 test gaps | Fixed | `test_l10_a_listener_bound_as_the_engine_stops_is_closed_not_kept` (`stop()` begins between the bind and the binder taking the lock; the listener is closed and its port is free again), `test_l10_a_crash_writes_its_traceback_to_the_log_file` and `test_l10_a_claim_that_cannot_clear_an_old_request_lets_the_vault_go`. L1–L4 have their own tests, above. |

## AC3
The audit is right: Task Scheduler's End, a shutdown and a reboot all kill the engine with no signal (increment 1).
`praetoriumd stop` is the clean stop, as the approved plan chose. The closing summary on #10 words AC3 as
"`praetoriumd stop` makes git sync's last commit and push", and records the cost of a hard kill: writes since the
last batch commit (up to `--commit-every`, 5 minutes by default) reach the remote only after the next start. Nothing
written is lost, since the files are on disk.

## Outside 2h's changes
- **`--quiet` hides connection-handling tracebacks:** issue #16, in the Backlog.
- **The line-endings line doesn't mention `.gitattributes`:** issue #17, in the Backlog.

## A flake seen in the gate
`test_stream_cap_and_shutdown` failed once in the full gate and once in a run of `tests/test_stream.py` started right
after it, and passed alone 17 times. `tests/test_stream.py` then passed 15 of 15 runs on the committed tree (a
worktree without 2h) and 15 of 15 on this tree. So it looks load-sensitive, as #13 is, and not a 2h regression.
It is issue #18, in the Backlog.
