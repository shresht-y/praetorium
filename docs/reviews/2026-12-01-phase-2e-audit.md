# Phase 2e audit: remote MCP and git sync

Date: 2026-12-01. Scope: slice 2e, uncommitted in the working tree of `phase-2-engine` on top of `f0ec6e5` (issue #5,
increments 1–6 and the live check). That covers:
- the new `mcp.py` and `sync.py`;
- the changes to `cli.py`, `server.py`, `identity.py` and `history.py`;
- their tests (`tests/test_mcp.py`, `tests/test_mcp_http.py`, `tests/test_sync.py`);
- the specs: the new `docs/mcp.md` and `docs/sync.md`, and the changes to `docs/http-api.md`, `docs/events.md`,
  `docs/cli.md` and the README.

Every `file:line` refers to that working tree. I copied it to a snapshot outside the repo at the start. Before
writing, I checked that `src/`, `tests/`, `docs/`, `PLAN.md`, the README and `pyproject.toml` were still identical
to the snapshot. They were. One thing did move while I worked: the author committed the `PLAN.md` change on its own
(`f87014a`, "Plan: an installable app with a setup wizard, later"), so the branch is now on `f87014a`. Its content
is the one I snapshotted, and it is outside this audit's scope.

**Method.**
- I read every new and changed file, the specs and the issue's plan and increment reports. I formed my own view
  from the code before reading the author's reports and the live-check report.
- I ran the gate from the repo root: `ruff check`, `ruff format --check`, `mypy`, and
  `pytest --cov -p no:cacheprovider --basetemp <outside>`. **430 passed, 1 skipped, 94.18% coverage, ruff and mypy
  clean** (214 s).
- I reproduced each CONFIRMED finding with a script on a fresh copy of `tests/fixtures/vault` outside the repo. Each
  copy was a git clone of a scratch bare remote made for the run, with the machine's git config isolated
  (`GIT_CONFIG_GLOBAL` set to an empty file, `GIT_CONFIG_NOSYSTEM=1`). Some ran against a real `Daemon`.
- I made 15 mutations on copies of the snapshot, never in the repo, and ran the affected tests against each.
- The scripts (`r1_ignore.py`, `r1b_global.py`, `r2_timeout.py`, `r3_mcp_args.py`, `r5_stop.py`, `r8_resume.py`,
  `r9_markers.py`, `r10_attr.py`, `r11_trailer.py`, `mutate.py`) are kept outside the repo.
- Nothing touched a real vault or any remote other than the scratch ones. Timings are from a Windows 11 machine with
  Python 3.13 and Git for Windows.

**Summary.** 11 findings: **1 high, 3 medium, 7 low**. 9 are CONFIRMED by a reproduction or a mutation. 2 are
confirmed by reading the code (L6 and L7). One sub-point of M1 is SUSPECTED and marked as such.

Severity: **High** = a documented guarantee fails under ordinary use; **Medium** = wrong behaviour in plausible
cases; **Low** = edge cases, gaps between docs and code, test gaps.

## What holds
Checked rather than taken from the issue:
- **Tool arguments reach argparse only as values.** Options are spelled `--opt=value` and positionals come after
  `--`. I sent the bullets `--`, `-x` and `2026-12-01: -- dash`, `now_true: "--"`, and `pairs: ["--", "status=active"]`.
  Each reached the command as a value: the first two were refused by the schema check (exit 2), the third was
  appended, and `--` as a `set-props` pair was refused as "isn't key=value".
  - `vault` and `stdin` aren't tool arguments: `additionalProperties: false`, and unknown names are refused. So a
    tool call can't point the server at another folder, or make it read the bridge's own stdin.
  - `_Parser.error`/`exit` raise `UsageError`, so no `SystemExit` can escape into an engine worker thread.
  - A JSON `NaN` or `Infinity` wait clamps to 0 or 600 in `leases.py`, and a `NaN` lease TTL is refused.
- **Both protocol eras.** I mutated each check below, and each mutation was caught by a test:
  - a `_meta` naming a handshake version is refused `-32022` (the mutation skipping that check failed `test_mcp.py`);
  - `Mcp-Name` is checked against the tool (the mutation failed `test_mcp_http.py`);
  - `/mcp` runs tool calls under the request's identity (dropping `acting_as` failed a test);
  - `praetorium` is reserved (removing it from `RESERVED_AGENTS` failed a test).
  - By reading: notifications and responses get `202` and never reach a tool, a batch is `-32600`, deep nesting is
    `-32700`, and `http_status` maps errors as `docs/mcp.md` says.
- **Auth and Origin on `/mcp`.** `_authorize` runs before `_mcp`, so nothing is read or parsed without a token.
  `origin_allowed` accepts only `http`/`https` origins whose host is `localhost` or an address in the loopback or
  Tailscale ranges. Every other host name is refused, which defeats DNS rebinding. `null` and schemeless origins are
  refused too. Making it always return True failed `test_mcp_http.py`.
- **The merge runs under the vault lock, and a conflict is aborted.** Taking the lock out of `pull` failed
  `test_a_pull_merges_under_the_vault_lock`. Skipping `merge --abort` failed the conflict test, which found
  `MERGE_HEAD` left behind.
- **Write events and the commit range.** Write events are recorded under the vault lock (`store.py:186-198`, inside
  `_op`'s `vault_lock`). So the `upto = last_seq()` that `_commit_locked` reads under the same lock covers exactly
  the writes on disk at `git add`.
- **Other sync safeguards, each killed by a mutation:**
  - git runs in its own process group (setting `OWN_GROUP = {}` failed its test);
  - the HEAD condition in `_batch` (dropping it failed `test_after_a_commit_by_hand_…`);
  - the `resumed` outcome (failed when reported as `up-to-date`);
  - the final commit on stop (failed when `_final` never ran);
  - the refusal of a tracked `.praetorium/`;
  - recording pulled notes as `external_change` from `git`.
- **Default `.praetorium/` handling.** With no ignore rule touching it, sync adds `/.praetorium/` to
  `.git/info/exclude` once, and none of the engine's state is committed. But see H1 for a vault where a rule
  already covers part of it.
- **Credentials.** `mask` rewrites `scheme://user:token@` in every SyncError message and in push failures. On this
  git version, git already redacts the URL in a failed push's output, which matters for L5.
- **No personal paths, names or hosts** in the code, tests or docs of the change set.

Where 2e falls short of its spec is git sync's edges:
- **The high.** H1: one common ignore rule (`*.db`, in the vault or in the user's global git excludes) makes sync
  commit the engine's own state, and then wedge.
- **The mediums.** On Windows a git that outlives its timeout keeps the vault lock until it exits (M1). The
  HEAD-time rule drops agents from commit messages (M2). A write in flight when the engine stops misses the final
  commit (M3).
- **MCP** holds up well. Its only finding (L3) is that the HTTP routes' parameter bounds don't apply to tool calls.

Fix first, in this order:
1. H1: never stage `.praetorium/`, whatever the ignore rules say, and test it with a partial rule.
2. M1: make git's timeout real on Windows, and keep slow git work out of the vault-lock hold, or bounded below the
   lock timeout.
3. M3: drain the worker pool (or close the write path) before the final commit.
4. M2: attribute by path and event, not by HEAD's commit time.
5. L5: the missing tests, including the two mutation survivors.

---

## High

### H1. A partial ignore rule for `.praetorium/` (such as `*.db`) lets sync commit the engine's state, then wedges sync. CONFIRMED
`sync.py:189` (`check-ignore … .praetorium/history.db`: the only file the check looks at), `sync.py:193-207` (the
exclude line is added only when that one file isn't ignored; `ls-files` runs before staging), `sync.py:252`
(`git add --all`), `docs/sync.md:34`.

- **What goes wrong.** `_exclude_state` decides that `.praetorium/` is safe if `.praetorium/history.db` is ignored.
  When a rule ignores that file but not the whole folder, the check passes and no exclude line is added. Then
  `git add --all` stages everything else in `.praetorium/`.
  - The trigger is ordinary: `*.db` in the vault's `.gitignore`, or (more often) in the developer's global
    `core.excludesFile`.
  - Next, every `check()` fails with ".praetorium/ is tracked by git", so push, pull and commit are all `error`
    from then on. Writes go on, but nothing more reaches the remote.
  - The fix the message suggests (`git rm -r --cached .praetorium`, commit) leaves the bad commit in history. The
    next push sends both. `docs/sync.md:34` says the state "is never committed", and the approved plan says "the
    engine refuses to commit if git would still track it".
- **Evidence** (`r1_ignore.py`, `r1b_global.py`; one agent append, then `Sync.commit()`):

  ```
  .gitignore = '*.db'                 -> tracked: history.init.lock, sync.json, write.holder, write.lock
  .gitignore = '.praetorium/*.db'     -> tracked: history.init.lock, sync.json, write.holder, write.lock
  .gitignore = '.praetorium/history.db' -> tracked: … plus index.db (the full-text index of every note)
  global core.excludesFile '*.db'     -> tracked: history.init.lock, sync.json, write.holder, write.lock
  after each: push error, pull error ("… .praetorium/ is tracked by git …")
  ```
  `exclude has /.praetorium/: False` in every case.
- **Why the tests pass.** `test_an_ignore_rule_already_covering_the_state_is_left_alone` uses a rule that covers
  the whole folder. No test has a rule covering only some of it.
- **Fix.**
  - Don't depend on ignore rules for this at all. Stage with a pathspec that excludes the folder:
    `git add --all -- . ":(exclude,top).praetorium"`. Also check `git diff --cached --name-only -- .praetorium` is
    empty before `git commit`, refusing (and unstaging) if not.
  - Keep adding `/.praetorium/` to `.git/info/exclude`. Do it unless the directory itself is ignored:
    `git check-ignore --no-index .praetorium/` plus a name that can't exist, such as
    `.praetorium/__praetorium_probe__`, rather than one real file.
  - Regression test: `test_h1_a_partial_ignore_rule_never_lets_the_state_into_a_commit`, with `*.db` in
    `.gitignore` and in a global excludes file.

## Medium

### M1. On Windows, a git that outlives its timeout keeps the vault lock (and the sync thread) until it exits. CONFIRMED
`sync.py:121-146` (`subprocess.run(…, capture_output=True, timeout=…)`), `sync.py:235-236` and `sync.py:330-340`
(commit and merge run under the vault lock), `sync.py:61` (`LOCAL_TIMEOUT_S = 30`, against
`locks.py:25` `LOCK_TIMEOUT_S = 10`), `sync.py:423-428` (`stop()` joins without a bound), `docs/sync.md:38`.

- **What goes wrong.** On timeout, `subprocess.run` kills git and then, on Windows only, calls `communicate()` to
  collect output. That reads the pipes until every process holding them has closed them. A child of git (a hook, a
  signing agent or pinentry, a credential helper, `ssh`, `git-remote-https`) keeps them open, so the "timeout"
  lasts as long as the child does.
  - **Under the vault lock** (a commit with hooks or signing, a merge), every write waits for the lock and fails
    `busy` after 10 s, for as long as the child runs.
  - **On push or fetch**, the sync thread hangs. `SyncLoop.stop()` then joins it forever, so the engine can't stop.
  - With Git for Windows' `cmd\git.exe` launcher on `PATH`, killing the launcher leaves the real git running. A
    commit that "timed out" then lands anyway, outside sync's bookkeeping.
  - `docs/sync.md:38` promises that timeouts keep a missing credential from "hanging the engine".
- **Even without a hang,** the commit runs `git add --all`, hooks and signing under the lock, with a 30 s budget.
  That's three times the 10 s writes wait, so a slow hook makes writes fail `busy` while it runs.
- **Evidence** (`r2_timeout.py`; a `pre-commit` hook that sleeps 12 s, the git timeout patched to 3 s, a second
  writer starting 1 s in):

  ```
  git: …\mingw64\bin\git.EXE   commit raised "took more than 3 s"   commit took 12.3 s
                               concurrent write: LockTimeout after 10.0 s
  git: …\cmd\git.exe           commit raised "took more than 3 s"   commit took 12.5 s
                               concurrent write: LockTimeout after 10.0 s; the next commit found nothing to commit
                               (the "stopped" commit had landed)
  ```
- **SUSPECTED, same cause:** `GIT_TERMINAL_PROMPT=0` doesn't reach `ssh`. With an `ssh://` remote and a key that
  has a passphrase, ssh may prompt on the engine's console (or wait on an agent). Set `GIT_SSH_COMMAND` to add
  `-o BatchMode=yes` unless the user has set one.
- **Why the tests pass.** `test_a_git_command_that_hangs_is_stopped` replaces `subprocess.run` with a function
  that raises `TimeoutExpired` at once, so no real process ever outlives its timeout.
- **Fix.**
  - Run git with `Popen` in its own process group, and kill the whole tree on timeout: `taskkill /T /F /PID` on
    Windows, `os.killpg` on POSIX. Or close the pipes yourself and don't wait for them after the kill.
  - Resolve `git.exe` past the `cmd\` launcher, or pass the tree kill.
  - Keep work that can be slow out of the lock hold where possible. Under the lock, use a timeout well below
    `LOCK_TIMEOUT_S` (or one that `--git-sync` makes writers wait for).
  - Give `SyncLoop.stop()` a bounded join.
  - Regression test: `test_m1_a_git_child_that_outlives_the_timeout_does_not_hold_the_lock`, with a real hook that
    sleeps and a short timeout.

### M2. The HEAD-time attribution rule drops agents from commit messages. CONFIRMED
`sync.py:271-283` (`_batch`: once HEAD isn't sync's own commit, take events after HEAD's committer time), and
`docs/sync.md:73-77`.

- **What goes wrong.** Once someone else has committed, sync attributes only the events after the HEAD commit's
  time, to the second. That assumes the commit by hand took every earlier write with it, and that HEAD's clock
  agrees with this machine's. Neither holds in two plausible cases:
  - **(a) A partial commit by hand.** The owner commits one note of their own (`git commit <file>`) while agents'
    writes to other notes are still uncommitted. Those writes go out in sync's next batch, but their events are
    older than HEAD, so the batch names nobody for them.
  - **(b) A fast-forward by hand to a commit from a machine whose clock runs ahead.** The owner runs `git pull` on
    the vault, and the remote's tip comes from a desktop 10 minutes ahead. Every agent write in the next 10 minutes
    is left out of the trailers.
  - The plan's requirement was "every commit must say which agents changed what".
  - The live-check report's minor finding 2 is the same rule erring the other way: an outside edit that git had
    already committed was named again in the next batch.
- **Evidence** (`r10_attr.py`):

  ```
  (a) Finch appends to SQLite; 1 s later the owner commits only "Owner note.md"; 1 s later Rook appends to demo-app
      next batch: "praetorium: 2 files by Rook"
                  Knowledge/SQLite.md: no change recorded by Praetorium      <- Finch's write
                  Projects/demo-app.md: Rook (append)
  (b) desktop commit dated now+10 min, pulled by hand (fast-forward); then Finch appends
      next batch: "praetorium: 1 file" / Knowledge/SQLite.md: no change recorded by Praetorium
  ```
- **Fix.** Don't use clocks. Take the events after `committed_seq` and keep those whose note (or rename paths) is in
  the staged set. A file the commit by hand already took has no staged change, so its events drop out by
  themselves. A staged file keeps its own writers, whatever HEAD's date. When there is no saved `committed_seq`, the
  time fallback is still a reasonable default. Regression test: `test_m2_attribution_survives_a_partial_commit_by_hand`,
  covering both cases above.

### M3. A write in flight when the engine stops is acknowledged but misses the final commit and push. CONFIRMED
`server.py:501-507` (`Engine.close`: `sync.stop()` runs before `pool.shutdown(wait=True)`), `sync.py:494-496`,
`docs/sync.md:16`, `docs/http-api.md:17-18`.

- **What goes wrong.** `Daemon.stop` stops the listeners, then `Engine.close` makes the final commit. Only after
  that does it wait for the worker pool. A request already dispatched to a worker (a write parsing, waiting for the
  vault lock, or on a slow disk) lands after the final commit. The agent gets `200`, but the change stays
  uncommitted and unpushed until the engine runs again with `--git-sync`. A service restart or shutdown while a
  fleet is writing hits this, and if the machine then goes away, the other clones never see that write.
- **Evidence** (`r5_stop.py`; a real `Daemon` with sync and long timers; `Api.append` delayed 2 s; stop called
  0.5 s after the request):

  ```
  write answered: 200 1.5 s after stop began
  bullet in vault file: True    bullet on remote: False    tree after stop: M Knowledge/SQLite.md
  ```
- **Fix.** In `Engine.close`, set `stopping` (which cancels waits) and stop the watcher, then
  `pool.shutdown(wait=True)`, and only then `sync.stop()`. Or make the final step take the vault lock only after the
  pool is drained. Regression test: `test_m3_a_write_in_flight_at_stop_is_in_the_final_commit`.

## Low

### L1. Conflict markers do reach the note's file on disk until the abort. CONFIRMED
`sync.py:334-336` and `sync.py:351-357` (merge, then abort, under the vault lock); `store.py:231-232`
(`_op` refreshes the shared index *before* taking the lock); `docs/sync.md:107-108`.

- The vault lock keeps writers out, but readers, Obsidian's live reload and other processes' index refreshes don't
  take it. Between `git merge` writing the conflicted file and `merge --abort`, the file holds `<<<<<<<` markers.
- `r9_markers.py` reads the note in a tight loop during a conflicting pull. In each of 5 runs, about 1,500 reads saw
  markers. A writer's pre-lock `index.refresh()` in that window would index the marker text until the next
  refresh. An Obsidian pane open on the note could save it back.
- **Fix.** Merge without touching the working tree. Try it first with
  `git merge-tree --write-tree HEAD <remote>` (git 2.38+): a conflict exits 1 with nothing written, so there is
  nothing to abort. Only on success run the real merge (or `read-tree -um` to that tree). Otherwise soften
  `docs/sync.md:108` to "are removed at once".

### L2. If the fetch fails in the pull that lifts a halt, the merge by hand isn't pushed at the next pull either. CONFIRMED
`sync.py:318-329`: `resume("merged")` is saved before the fetch. A fetch error returns `error`, the next pull finds
no halt and returns `up-to-date`, and `SyncLoop._pull` doesn't push on either.

`r8_resume.py` makes a conflict and a merge by hand, then a pull turn with the remote unreachable, then one with it
back: `error`, then `up-to-date` with no push, and the remote tip is not HEAD. It waits for the next commit turn
(up to `--commit-every`), the gap increment 6 fixed for the case without a network failure. **Fix:** push after any
pull when HEAD is ahead of upstream (`rev-list --count @{upstream}..HEAD`), not only after `merged`/`resumed`.

### L3. MCP tool calls skip the parameter bounds the HTTP routes enforce. CONFIRMED
`mcp.py:146-180` (tool arguments go to the CLI's parser, which bounds nothing); `server.py:246`, `:267`, `:270`, `:279`,
`:289`, `:294` (`limit` 1–200 / 1–5000 / 1–1000, `hops` 1–5); `docs/http-api.md:96` ("the same auth, identity
headers and limits as the rest of the API").

Through `/mcp`, `versions limit=-1` returns every version, where `GET /versions` refuses it with `400`
(`r3_mcp_args.py`). `events limit=-1` (SQLite's "no limit"), `neighbors hops=50 limit=-1` and
`search limit=10**30` are all accepted too. A token holder can already do much with the API, so this matters
little, but the doc's "same limits" isn't true. **Fix:** apply the route bounds to the tool arguments in one place
(for example a per-command bounds table that `to_argv` checks), or reword the doc.

### L4. A multi-line agent name forges commit trailers. CONFIRMED
`identity.py:42-44` (`make` only strips; nothing refuses control characters outside HTTP), `sync.py:530-531` and
`:546` (names go into the message as they are).

Over HTTP, identity headers must be printable (`server.py:812`). In direct mode and through the stdio bridge, the
identity comes from the environment unchecked. `r11_trailer.py` uses
`PRAETORIUM_AGENT="Finch\nPraetorium-Agent: Owner (admin, by-hand)\nSigned-off-by: Owner <…>"`. The batch commit's
message then holds those lines, and `git log --format=%(trailers)` parses them as real trailers. The same name also
reaches events and log lines. **Fix:** apply the HTTP rule (printable, at most `MAX_ID_LEN`) in `checked`, so every
transport refuses it. Escaping in `message` would also stop the trailer forgery.

### L5. Test gaps: two mutation survivors and a simulated hang. CONFIRMED (mutation)
| What | Mutation | Result |
|---|---|---|
| positionals after `--` (`mcp.py:180`) | `return [tool, *options, *positionals]` | `tests/test_mcp.py`: 45 passed |
| masking a failed push (`sync.py:310`) | `mask(...)` removed | `tests/test_sync.py -k push`: 8 passed |

- The `--` test value is `"-1 is not a flag."` (`tests/test_mcp.py:108-110`). argparse reads `-1…` as a negative
  number, not an option, so the test never needs the `--`. Use a value such as `-x` or `--section=evil`.
- The push-masking test (`tests/test_sync.py:343-351`) passes without `mask` because git itself redacts the URL in
  that message. Test `mask` on a message git doesn't redact: force a failure in `_merge_failed` or `git()` whose
  stderr includes the URL. Or monkeypatch `subprocess.run` to return such stderr.
- The hang test is simulated (see M1). There's no test for a partial ignore rule (H1), a write in flight at stop
  (M3), or a partial commit by hand (M2).

### L6. `.praetorium/sync.json` is read, changed and rewritten without a lock, by the engine and by `praetoriumd sync resume`. CONFIRMED (by reading)
`sync.py:217-219` (`_save` = read, merge, `atomic_write`), `sync.py:388-395`, `server.py:1147-1157`.

`sync resume` is documented to work "whether or not the engine is running" (`docs/sync.md:125`). Its `_save` and
the engine's can interleave between read and write, and the later write drops the other's change: a resume undone,
or a `last_commit` lost, which sends M2's fallback down the time path. The window is small. **Fix:** take a small
file lock around `_save` (the existing `file_lock`), or let the engine own the file and have the command send
`POST /sync/resume` when the engine runs.

### L7. Docs that disagree with the code. CONFIRMED (by reading)
- `docs/sync.md:22-23` says `praetoriumd sync status` shows "the latest outcome of each step". That record (`last`)
  lives only in the running engine's memory, so `sync status` (`server.py:1147-1178`) can't show it; only
  `GET /sync` does. Also, `sync status` runs `check()`, which may append to `.git/info/exclude`: a status command
  with a side effect.
- `docs/http-api.md:81`: the new `403` row starts at column 0 while the rest of the table is indented two spaces.
  It splits the error table in two when rendered.
- `docs/mcp.md:109`: the bridge refuses the reserved agent `praetorium` too, not only `external`.
- `docs/sync.md:38` (timeouts prevent hanging), `:34` (state never committed), `:108` (no conflict markers),
  `:16` with `docs/http-api.md:18` (final commit on stop), `:73-77` (attribution) and `docs/http-api.md:96` (same
  limits): correct them as M1, H1, L1, M3, M2 and L3 are fixed.

---

## Verdict

**Not ready to commit.** The MCP side is sound. Argument mapping, both eras, the header checks, Origin and auth all
held when probed, and the gate is green. Git sync's core also holds: the merge under the lock, abort and halt,
resume, the process groups and the default exclusion. But one common ignore rule defeats the guarantee that the
engine's state is never committed, and on Windows the git timeouts don't bound how long the vault lock is held.

Must change first:
1. **H1**: stage with `.praetorium/` excluded by pathspec, and refuse a commit whose index holds it, with the
   regression test.
2. **M1**: a real timeout (kill the process tree, don't wait on inherited pipes), a lock-hold budget below the
   writers' lock timeout, and a bounded `stop()`, with a test using a real slow child.
3. **M3**: drain the worker pool before the final commit, with a test.
4. **M2**: attribute by staged path and event, not by HEAD's time, with the two cases above as tests.
5. **L5**: the two survivors and the missing tests named above.

L1–L4, L6 and L7 can land with these fixes or go to the Backlog with the owner's agreement. Re-run the live-check
steps "fleet while sync runs" and "stop" after M1 and M3, with a remote over the network (HTTPS or SSH) rather than
the file transport. The live check couldn't cover that, and it's where M1's children (credential helpers, `ssh`)
come from.
