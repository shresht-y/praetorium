# Phase 2h audit: run the hub's engine natively on Windows

Date: 2026-12-05. Scope: Task 2h (issue #10). The work is uncommitted in the working tree of `phase-2-engine`, on top
of `fcd87d1`. It includes increments 1–6, the live check on the hub laptop, and the fixes for its findings F1–F5.
That covers:
- the new `running.py`, `autostart.py`, `logfile.py` and `private.py`;
- the changes to `server.py` (`Daemon`: claim, late binding, `/health`, the stop loop; `stop` and `autostart`;
  `--log-file`; `python -m praetorium.server`; `handle_error`), `locks.py` (`try_hold`, `release`), `sync.py`
  (`line_endings`) and `tokens.py`;
- the tests: `test_running.py`, `test_autostart.py`, `test_hub_files.py`, and the changes to `test_server.py` and
  `test_sync.py`;
- the specs: the new `docs/windows-hub.md`, and the changes to `docs/http-api.md`, `docs/sync.md` and `README.md`.

Every `file:line` refers to that working tree. At the start I hashed `src/`, `tests/`, `docs/` and `README.md` along
with `git status`. Before writing, I checked that they were unchanged and that HEAD was still `fcd87d1`.

**Method.**
- I read issue #10: its goal, required work and acceptance criteria, the approved plan, every increment report, and
  the live-check report (`local/task2h/report/report.md` with its evidence). I also read every new and changed
  file. I formed my view from the code first.
- I ran the gate from the repo root (see "Gate").
- I wrote throwaway probes in a scratch folder outside the repo and ran them with this tree's `src` on the path:
  - `vault_of` on registered command lines with spaces, apostrophes, `&` and a drive root;
  - `praetoriumd stop` against a held engine lock, with a deny ACE on the vault folder (the doc's fence), set on a
    scratch folder for the current account and removed afterwards;
  - `TokenStore` with the first `icacls` call made to fail.
- I registered no scheduled task and changed no firewall rule, network setting or Tailscale state on this machine.
  So the findings about Task Scheduler and Tailscale behaviour that I couldn't reproduce are marked SUSPECTED.
- Nothing touched a real vault, the engine on the hub or any remote. I made no change to the repository except this
  file.

**Summary.** 11 findings: **0 high, 1 medium, 10 low**:
- 7 are CONFIRMED by a probe or by reading the code (M1, L1–L6);
- L7 and L8 have a CONFIRMED part and a SUSPECTED part;
- L9 lists checks the live check didn't run, so it is SUSPECTED as a whole;
- L10 lists missing tests, CONFIRMED from the coverage report.

Severity, as in the earlier audits: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong
behaviour in plausible cases; **Low** = edge cases, gaps between docs and code, test gaps.

## Gate
- `ruff check`, `ruff format --check`: clean. `mypy` (35 source files): clean.
- `pytest --cov`, with `--basetemp` outside the repo and `-p no:cacheprovider`, Windows 11 and Python 3.13:
  **713 passed, 2 skipped, coverage 95.01 %** (the floor is 88 %), 281 s. The 2 skips are the POSIX-only tests in
  `test_hub_files.py`. Neither known flake (#13, #15) failed in this run.
- New code coverage: `autostart.py` 98 %, `running.py` 94 %, `logfile.py` 99 %, `private.py` 93 % (line 68,
  POSIX). In `server.py`, the lines that matter here are uncovered: 1166–1168 (the late binder closing a listener
  bound while `stop()` began) and 1541–1543 (a crash's traceback written to the log). See L10.

## What holds
Checked rather than taken from the issue:
- **One engine per vault.**
  - `Daemon.__init__` takes the OS lock (`Claim`) before opening anything. If `Engine()` or a bind fails, it
    releases the claim, and `test_an_engine_that_fails_to_start_lets_the_vault_go` covers both paths.
  - `stop()` releases the claim last, in a `finally`.
  - The lock is per open handle, so a second `Daemon` is refused even in the same process (tested). Two
    spellings of the vault's path (a junction, a `subst` drive) lock the same file.
  - The OS frees the lock when its process dies, so a killed engine (the task's End, a reboot) never blocks the
    next one.
- **Who can send a stop request.**
  - The request is a file in `.praetorium/`. Agents can't write it through the engine: every write the API
    offers ends in `.md`, and a title can't start with `.` (`store.py:486`).
  - Git can't bring it in either: `.praetorium/` is excluded, and sync refuses to run while it is tracked or
    staged.
  - On the hub, the agents' account is shut out by the deny ACE. The live check's `legion-check.txt` shows a
    direct write refused.
- **The stop request's life cycle.**
  - `Claim` removes a leftover request when it takes the vault.
  - `release()` removes `engine.json` and the request, and only then releases the lock. A request that races
    the release is removed by the next claim.
  - The serve loop treats an unreadable request (`{}`) as a request (`is not None`), so a read that hits a
    sharing violation during the writer's `os.replace` still stops the engine.
- **Late binding.**
  - Only `EADDRNOTAVAIL` is retried. On Windows, Python's `errno.EADDRNOTAVAIL` is `WSAEADDRNOTAVAIL` (10049), and
    the reboot in the live check went through that path for real.
  - When a bind fails, `TCPServer.__init__` closes its socket, so a retry every 2 s leaks nothing.
  - `stop()` sets `_stopping` under the lock and joins the binder before it shuts the listeners. The binder adds a
    listener only under the same lock, after checking `_stopping`. Only the binder appends to `_threads`, and it
    has been joined before `stop()` reads them.
  - The engine waiting on an absent tailnet address (`100.127.255.254`) stops in well under the 5 s the test
    allows.
- **The password is never seen.**
  - With a password logon, `schtasks /RP *` runs with no `capture_output`, so the prompt and the answer stay
    between `schtasks` and the console. `test_install_with_a_password_lets_schtasks_ask_for_it_on_the_console`
    checks this.
  - The task XML holds no secret, and the temp file is removed in a `finally`.
- **Paths in the task's arguments.**
  - `serve_arguments` resolves every path, and `subprocess.list2cmdline` quotes them for the MSVCRT parser that
    `python.exe` uses.
  - `vault_of` read back these vault paths correctly: `C:\Users\O'Brien\vault`, `C:\Users\Jane Doe\my vault`,
    `C:\Users\Ann O'Neil\vault`, `C:\Users\a&b\vault` and a drive root. Non-POSIX `shlex` treats a quote as a quote
    only at the start of a token, so an apostrophe inside a path is harmless.
- **ACLs.**
  - `owner_only` names the account and SYSTEM by SID, removes inheritance and replaces the grants.
    `test_a_folder_made_here_is_this_account_and_system_only_on_windows` reads the result back as SDDL and checks
    that it is protected with exactly two ACEs.
  - On the hub, the live check saw the token folder get that ACL.
- **The rotating log.**
  - One lock covers `write`, `_rotate`, `flush` and `close`.
  - An `OSError` is dropped, and a rotation that Windows refuses is tried again 1 MB later. The lock is created
    first, so `close()` from `__del__` works even when opening failed.
  - Git's output can't bypass the log through file descriptor 2: sync runs git with `stderr=PIPE`, and `whoami`
    and `icacls` are captured too.
- **The live-check fixes.** F1: a client reset is logged as one line, and anything else keeps its traceback. F2: the
  account's own SID shows as its name. Both have a test that fails without the fix.
- **Repository rules.**
  - The new modules import only the standard library and the package.
  - A search of `src/`, `tests/`, `docs/` and `README.md` found no real SID, user name, host name or personal
    path. The SIDs in the tests are made up (`S-1-5-21-1-2-3-1001`), and the docs use placeholders (`<vault>`,
    `<agents>`, `<tailnet address>`).

**The acceptance criteria.**
- AC1 is met: in the live check's reboot, the engine was serving on the tailnet 36 s after boot, and the desktop
  could reach it as soon as the laptop was back on the tailnet.
- AC2 is met: the agents' account was refused at the file level, while search through the engine worked.
- AC3 is not met as written: "Stopping the task makes git sync's last commit, as SIGTERM does".
  - The task's End kills the engine outright, with no signal (increment 1, F1), and so does a Windows shutdown or
    reboot.
  - `praetoriumd stop` is what meets it, and the approved plan chose it.
  - Recommendation: reword AC3 in the closing summary to "`praetoriumd stop` makes git sync's last commit". Record
    that a reboot or a Windows Update restart is a hard kill: writes since the last batch commit (up to
    `--commit-every`, 5 min) reach the remote only after the next start. That is fine for the owner's decision,
    but it should be on the record, not implied by AC3.

Where 2h falls short is on the edges of what the issue's required work calls owner-only (M1, L5), and in a few
unhappy paths of the new state files (L1–L4).

---

## Medium

### M1. The token folder is owner-only on the first try only, and a folder that already exists is never checked. CONFIRMED
`private.py:62-68` (`private_dir`: `mkdir`, then `icacls`), `tokens.py:101-102` (restricts only `if not
self.path.parent.exists()`), `logfile.py:33-34` (the same pattern for the log folder), `docs/http-api.md:73-75`,
`docs/windows-hub.md:35-37`.

The issue's required work says the token file is owner-only on Windows. What makes that so is a single `icacls`
call, made only on the run that creates the folder.

- **A failed restriction is permanent.** `private_dir` creates the folder first, then restricts it. If `icacls`
  fails or times out (`whoami` or `icacls` blocked by policy or antivirus, a 30 s timeout under load), `token new`
  reports the error. But the folder now exists with the ACL it inherited. The next `token new` sees an existing
  folder, skips `private_dir`, and writes the token file into it without a word. Probe (first `owner_only` call
  made to fail):

  ```
  first try: icacls failed (simulated: e.g. timeout, AV blocking)
  folder exists after the failure: True
  second try wrote token file: True owner_only calls: 1
  <folder> <a local sandbox group>:(I)(OI)(CI)(M)
           <SID>:(I)(OI)(CI)(M)
           NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
           BUILTIN\Administrators:(I)(OI)(CI)(F)
           <owner>:(I)(OI)(CI)(F)
  ```
  (The parent here was a scratch folder whose inherited ACL grants Modify to two other principals. That makes it a
  realistic stand-in for the profile the live check found in F4.)
- **An existing folder keeps whatever it inherited.** That is the case for any hub that ran `praetoriumd token`
  before 2h. The spec justifies this with "`%APPDATA%` is already private to its account" (`http-api.md:75`). But
  the live check's F4 found the opposite on the real hub: a sandboxing tool's local group inherits access to the
  whole profile. `windows-hub.md` §1 was corrected for the vault; the token paragraph in `http-api.md` wasn't.
- **Why it matters.** The token file holds digests, so reading it reveals nothing. But anyone who can write it can
  add a digest of their own and get full API access: the engine re-reads the file when it changes. An inherited
  Modify on the folder is enough for that.
- **Fix.**
  - Make the restriction atomic: create the folder under a temporary name next to its final place, restrict it,
    then rename it into place. A failure then leaves nothing that a later run mistakes for a restricted folder.
  - On Windows, have `token new` and `serve` check the token file's folder (`icacls /save` and SDDL, as the tests
    already do). If it isn't protected, or grants write to anyone but this account, SYSTEM and Administrators,
    warn and give the `icacls` command that fixes it. Don't change an existing folder silently.
  - Correct `http-api.md:75`. Add the check-and-fix to `windows-hub.md` §2.
  - Apply the same to the log folder.
  - Regression test: `test_m1_a_token_folder_left_open_by_a_failed_restriction_is_not_used_silently`.

## Low

### L1. `praetoriumd stop` from an account the fence shuts out prints a raw access error, not the message the spec promises. CONFIRMED
`running.py:113-122` (`running`: `lock.exists()`, then `os.open` in `try_hold`), `running.py:137-143` (the only
`PermissionError` handler, around the write), `docs/http-api.md:28-29`, `tests/test_running.py:98-110`.

`http-api.md` says "`stop` refuses with a message when the account can't". But an account denied the vault fails
earlier: `running()` opens `engine.lock` for read/write, which the deny refuses. Probe (an engine lock held, a deny
ACE on a scratch vault):

```
error: [WinError 5] Access is denied: '…\v2\.praetorium\engine.lock'
exit 1
```

The outcome is right, since the agents' account can't stop the engine. The message isn't the one in the spec. On
Python ≥ 3.12, `Path.exists()` returns `False` on an access error instead of raising, so a deny that also blocks
the `stat` would print "No engine is serving …", exit 0. The probe's deny didn't block the `stat`, so that variant
is SUSPECTED.

The test never reaches this path: it monkeypatches `atomic_write` and holds the lock from the same account. The
live check's "write a stop request: refused" wrote the file with PowerShell, not with `praetoriumd stop`.

**Fix:** in `request_stop`, catch `PermissionError` from `running()` and from `_read`, and raise the same
`UsageError` as for the write. Regression test: a real deny ACE on a scratch `.praetorium` (Windows-only, as in
`test_hub_files.py`).

### L2. `running()` takes the engine lock to test it, so a check at the wrong moment makes a starting engine refuse itself. CONFIRMED (by reading)
`running.py:113-122`, `running.py:67-72` (`Claim`: one `try_hold`, then refuse).

`running()` checks whether an engine holds the vault by taking the lock and letting it go. `praetoriumd stop` polls
it every 0.1 s, and `autostart status` calls it too. If an engine (the watchdog, the boot trigger, a manual
`serve`) reaches `Claim` while a check holds the lock for those microseconds, it is refused with "Another engine is
already serving …". With no `engine.json` to name, that message names no engine. The window is tiny, but it is
most likely exactly when it hurts: `stop` keeps polling while the old engine releases and the watchdog starts the
next one. The refused engine then waits 5 minutes for the next watchdog run.

**Fix:** in `Claim`, retry `try_hold` for about 1 s before refusing, since a real engine holds the lock for its
whole life and a check holds it for microseconds. Regression test: hold the lock in another thread for 0.2 s, and
`Claim` still succeeds.

### L3. `engine.json`'s `started` becomes the time the tailnet address bound, on every boot. CONFIRMED (by reading)
`running.py:80-89` (`announce` sets `"started": now_iso()` on each call), `server.py:1173` (the late binder calls
it again), `docs/http-api.md:53`.

After a reboot the tailnet address always binds late (8 s in the live check), and `announce` rewrites `started`.
So `praetoriumd stop`, `autostart status` and the second-engine refusal all show "since <the time Tailscale came
up>". The spec says they show the start time. `GET /health` shows `Engine.started`, so the two disagree.

**Fix:** set `started` once, from `Engine.started` or the first `announce`, and keep it on later calls. Extend
`test_a_listen_address_this_machine_lacks_yet_is_tried_again_until_it_binds` to check that `engine.json`'s
`started` equals `/health`'s.

### L4. A failed `engine.json` write ends the late binder, and at start it ends the engine with a traceback. CONFIRMED (by reading)
`server.py:1150-1173` (`announce` outside any `try`, in a thread loop), `server.py:1140`, `store.py:72-83`
(`atomic_write` raises `WriteRefused` after about 6.5 s of a locked target), `errors.py:9` (`WriteRefused` is not an
`OSError`), `server.py:1550-1559` (`_run` catches only `UsageError` and `OSError`).

`engine.json` is advisory, but a failure to write it is fatal in two places:
- **In the binder.** After the first late address binds, `announce` runs. If it raises (a backup tool or antivirus
  holding `engine.json` without delete-sharing for more than `atomic_write`'s retries, or a full disk), the
  exception ends the binder thread. Any other waiting address (an IPv6 tailnet address listed after the IPv4 one)
  is never tried again, and `/health` lists it as `waiting` for good.
- **At start.** The same failure propagates out of `start()`. The engine shuts down with a traceback, since
  `WriteRefused` is neither an `OSError` nor a `UsageError`. The watchdog brings it back 5 minutes later.

**Fix:** treat `engine.json` as best effort. Catch `(OSError, WriteRefused)` around `announce`, report it with
`notice(...)`, and carry on. Regression test: `announce` patched to raise once, with two waiting addresses that
both end up listening.

### L5. The engine's state folder isn't owner-only in code; the fence that guards it, and the stop request, exist only in the docs. CONFIRMED (by reading)
`running.py:66` (`self.state.mkdir(exist_ok=True)`, default ACL), `docs/windows-hub.md:50-57`, issue #10 "Required
work": "The token file and the engine's state are owner-only on Windows".

The approved plan relies on two things, and both live only in `windows-hub.md`: the vault sits in the owner's
profile, and the deny ACE is the explicit fence. Nothing in code checks either.
- If the vault is somewhere else (a second disk, `C:\vaults\…`, whose default ACL lets every authenticated user
  create files), any local account can stop the engine by creating `.praetorium\stop`.
- The same account can read `history.db`, events included.
- `CLAUDE.md` asks for limits on agents to be "enforced in code and covered by a test, never left to prompts or
  docs".

**Fix:**
- When the engine creates `.praetorium/` on Windows, use `private_dir` (owner and SYSTEM only). The engine and the
  owner's own `prae` run as the same account, so nothing legitimate loses access.
- Have `autostart install` and `status` warn when the vault folder grants anything to accounts other than this
  one, SYSTEM and Administrators. Deny ACEs are fine.

If the owner prefers to keep this in the docs, say so in the response, and reword the required-work line in the
closing summary.

### L6. A `--log-file` inside the vault is accepted, and git sync then commits and pushes the log. CONFIRMED (by reading)
`server.py:1532-1538` (the log is opened with no check of where it is), `server.py:_serve_checks` (no check),
`docs/sync.md` "Batch commits" ("Everything that changed in the vault … files dropped in by hand is staged").

`autostart install --log-file "<vault>\engine.log"` is an easy mistake, for example when keeping everything in one
folder. The request log changes on every request, so every batch commit takes the log with it. That pushes agent
names, note paths and tracebacks to the remote every 5 minutes, and grows the repository by up to 10 MB per
rotation. Each rotation also shows up to sync as a delete and an add.

**Fix:** refuse a `--log-file` inside the vault unless it is under `.praetorium/`, in `_serve_checks` so that
`autostart install` refuses it too. Regression test.

### L7. `windows-hub.md` §5–§6: the upgrade row fails as written, the advice to elevate is wrong for a standard user, and the interactive logon's console window goes unmentioned. CONFIRMED (a, b); SUSPECTED (c, and the upgrade order)
`docs/windows-hub.md:75`, `docs/windows-hub.md:105`, `autostart.py:47-57`, `server.py:1358-1374`.

- **(a) The upgrade row.**
  - "`uv tool upgrade praetorium`, then `praetoriumd stop`" leaves out `--vault`. Unless `PRAETORIUM_VAULT` is
    set, `stop` exits 1 with "No vault given" (`server.py:1299-1301`).
  - SUSPECTED: upgrading while the engine runs from the same tool environment is fragile on Windows. A
    reinstall that recreates the environment, after a Python change, can't replace a `python.exe` that is in use.
  - Safer order: disable the task, stop the engine, upgrade, enable the task, run it.
- **(b) "Run the command from an elevated PowerShell" (line 75).**
  - For an owner whose account isn't an administrator, the elevated PowerShell runs as a different, admin
    account. `autostart install` then builds the task from that account: `default_user()` reads `USERNAME`, the
    token-file default is that account's `%APPDATA%`, the log default is its `%LOCALAPPDATA%`, and
    `sys.executable` is its Python.
  - Usually it fails at "No tokens in …" with no hint of why. With `--token-file`, it would register the task to
    run as the admin account.
  - The live check ran elevated as the owner, who is an administrator, so this case didn't come up.
  - **Fix:** say that the elevated prompt must be your own account, and give `--user` and `--token-file` for the
    other case. Or have `install` warn when `USERNAME` differs from the vault folder's owner.
- **(c) `--logon interactive`.**
  - SUSPECTED, by reading; no task was registered here. A task with `InteractiveToken` runs `python.exe` in a
    visible console window on the user's desktop. Closing that window is a hard kill, with no last push.
  - Neither `http-api.md` nor `windows-hub.md` says so.
  - **Fix:** mention it in both. Or run the interactive variant with `pythonw.exe`: with `--log-file`, standard
    error goes to the log anyway.

### L8. Small CLI and XML points. CONFIRMED (by reading)
- **`stop --wait 0` can't succeed** (`running.py:144-147`, `server.py:1311-1315`). It writes the request, then
  reports "still running 0 s after the stop request" and exits 1. A "request and don't wait" call looks like a
  failure to a script.
  - **Fix:** with `--wait 0`, print "stop requested" and exit 0. Or refuse 0 and document a minimum.
- **The task XML's `<URI>` is always `\Praetorium`** (`autostart.py:112`), whatever `--name` is. `schtasks /TN`
  probably wins, but the XML and the registered name disagree for `--name Other`.
  - **Fix:** pass the name to `task_xml`.
- **The interpreter registered is whatever `sys.executable` was at install** (`server.py:1371-1374`). If `install`
  ran from `uvx`, or another environment under uv's cache, the task points at a path that `uv cache clean` deletes.
  The task then fails at every boot, and only Task Scheduler's history says so.
  - **Fix:** warn when `sys.executable` is under a cache folder (`…\uv\cache\…`). The doc's `uv tool install`
    path is stable.

### L9. What the live check didn't exercise, though the docs or the increment reports promise it. SUSPECTED
- **The tailnet address going away and coming back while the engine serves.** Increment 3's report deferred this
  to the live check, but the report doesn't cover it. The hub is a laptop, so sleep and resume, a Tailscale update
  or a re-authentication all make it routine. If the bound socket stops accepting after the address is removed and
  restored, `/health` still says `listening`, and agents lose the engine until a reboot. This is the most important
  of the four.
  - **Check on the hub:** restart the Tailscale service, then suspend and resume, while the engine serves, and
    watch whether the tailnet URL still answers.
- **Pushing with real credentials from the password-logon task.** The live check pushed to a local bare remote.
  `windows-hub.md` §7 says Git Credential Manager and SSH keys "work as they do in your own shell". Nothing has
  tried a real remote that needs credentials, or an expired credential, which in a session with no desktop
  could fail or hang until the push timeout.
- **Disabling or removing the task from a non-elevated prompt after an elevated `install`.** The live check
  disabled it over SSH, and an administrator's OpenSSH session is elevated. §6 tells the owner to run
  `schtasks /Change /TN Praetorium /DISABLE` from an ordinary prompt.
- **Non-ASCII account names.** `registered()` decodes `schtasks /Query /XML` with the ANSI code page
  (`text=True`, no `encoding`). If `schtasks` writes in the OEM code page, a vault path like
  `C:\Users\José\vault` comes back mangled, and `status` says "engine: not running for …" while the engine serves.

**Fix:** run the first three on the hub before closing, or list them as known limits in the closing summary. For
the last one, decode `schtasks` output explicitly, and test with a non-ASCII path in the fake.

### L10. Test gaps. CONFIRMED (coverage report and reading)
The gate passes, but these paths have no test:
- `server.py:1166-1168`: a listener bound while `stop()` began is closed, not leaked. This is the guard increment 3
  names. A test can hold `Daemon._lock`, set `_stopping`, and let a patched `_bind` succeed.
- `server.py:1541-1543`: a crash's traceback goes to `--log-file`. `http-api.md` and the increment 4 report both
  promise it.
- `running.py:76-78`: a claim whose stale-request `unlink` fails lets the vault go again.
- `stop` run by an account denied the vault (L1), the lock race (L2), `engine.json`'s `started` after a late bind
  (L3), and a failed `announce` (L4): one regression test each, named after the finding, with the fixes.

---

## Outside 2h's changes
Not numbered, since 2h didn't introduce them:
- `Engine.log` respects `--quiet`, so `Listener.handle_error` tracebacks (the non-F1 kind) aren't logged under
  `--quiet`. With `--log-file` on a hub, a genuine connection-handling bug would leave no trace. `notice()`, used by
  2h's own lines, doesn't have this problem.
- `Sync.line_endings` reports `core.autocrlf` and `core.eol`. A `.gitattributes` with `text=auto` or `eol=` overrides
  both, and the line doesn't mention it. That isn't wrong, but "check they match" can mislead in a vault that has
  one.

## Verdict

**Ready to commit once M1 is fixed. Nothing blocks the design.** The parts that carry the task held up when I
checked them:
- one engine per vault through the OS lock, released last and freed by the OS on a hard kill;
- the stop request, which agents can't send through the engine, git, or (on the hub) the file system;
- late binding, which the hub's real reboot exercised;
- `schtasks`, which never sees or captures the password;
- the task's arguments, which round-trip paths with spaces and apostrophes.

The gaps are at the edges: the owner-only guarantee for the token folder holds only on a first, successful run
(M1), and a few failure paths around `engine.json` and the stop command (L1–L4).

Must change first:
1. **M1**: an atomic restriction of the token folder, a warning for an existing folder that isn't owner-only, and
   the corrected `http-api.md` line, with the test.

Should land with it (each small, with its `test_l…`): L1, L2, L3, L4, L6, L10. L5 and L7–L9 can land with these
fixes, or go to the Backlog (L9 as live-check follow-ups) with the owner's agreement. AC3's wording should be
settled in the closing summary.
