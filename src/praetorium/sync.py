"""Git sync (docs/sync.md): the engine is the only thing that commits and pushes the vault. Standard library only;
git itself is run as a program.

- **Checks first** (`check`): the vault is the root of a git repository, on a branch with a remote upstream, with
  no merge or rebase in progress, a committer identity set, and `.praetorium/` ignored and untracked (the engine
  adds `/.praetorium/` to `.git/info/exclude` itself, never to a file in the vault).
- **Batch commits** (`commit`): everything that changed is staged under the vault write lock, so no write lands
  half-way through, then committed outside it: the index holds the batch, and hooks or signing that take a while
  don't keep writers waiting. The message comes from the history: each changed file with the agents
  whose writes changed it, then a `Praetorium-Agent:` trailer per agent and `Praetorium-Events:` naming the event
  range, so `prae events` shows each bullet behind a commit. The vault repository's own git user is the author.
- **Push** (`push`) runs outside the lock: the network may be slow, and it doesn't touch the files.
- **Pull** (`pull`) fetches outside the lock too. If the remote moved on, it commits what changed here and merges,
  both in one hold of the vault lock, so writes wait for the merge as for any writer. The notes the merge changed
  are recorded as outside changes (`external_change`, source `git`), so the watcher doesn't report them again.
- **Conflicts:** a merge that would conflict is found first, without touching the files (`git merge-tree`), so no
  conflict marker ever reaches a note (with a git older than 2.38, the merge runs and is aborted at once). Both this
  clone's commit and the remote's stay intact, and sync halts: a `conflict` event, and no commit, push or pull until
  someone merges by hand. Sync resumes by itself once HEAD contains the remote commit that conflicted, or when
  `resume()` forces it. Writes go on.
- **The loop** (`SyncLoop`, run by `praetoriumd serve --git-sync`): a pull at start and every `pull_every` seconds,
  a commit and push every `commit_every`, a push after every pull that leaves this clone ahead, a pull and a second
  push after a rejected push, and a last commit and push when the engine stops. A failure is recorded and tried
  again next time; it never stops the loop.
- **Records:** each commit and push (or its failure) is a `sync` event under the reserved agent `praetorium`.
  `.praetorium/sync.json` keeps the last event committed, and a commit names the writers of the files it changes
  only (`_batch`). It is disposable: without it, the next commit takes the events after HEAD's time (to the second).

git runs without prompts (`GIT_TERMINAL_PROMPT=0`, and ssh in batch mode unless an ssh command is configured) and
with timeouts, so missing credentials fail at once instead of hanging the engine. A git that outlives its timeout is
killed with every process it started (hooks, credential helpers, ssh), and an `index.lock` it leaves is removed.
Everything git does under the vault lock shares one budget (`LOCKED_BUDGET_S`), below the time writers wait for the
lock, so a slow merge fails the pull rather than the writes (audit 2e M1). Credentials in a remote's URL are masked
in every message the engine keeps. Each git runs in a process group of its own, so a Ctrl+C or Ctrl+Break meant for
the engine doesn't kill git half-way through a commit or merge (which would leave `index.lock` behind); the engine
then makes its last commit and stops.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Any

from praetorium.errors import LockTimeout
from praetorium.history import History, now_iso
from praetorium.identity import ENGINE, acting_as
from praetorium.locks import LOCK_TIMEOUT_S, file_lock, vault_lock
from praetorium.parse import content_hash
from praetorium.schema import load_schema
from praetorium.store import atomic_write
from praetorium.vault import read_text

SYNC_IDENTITY = {"agent": ENGINE, "role": "sync", "session": ""}
LOCAL_TIMEOUT_S = 30.0  # a git command on this machine (status, add, commit)
NETWORK_TIMEOUT_S = 120.0  # a push or fetch
FINAL_PUSH_TIMEOUT_S = 20.0  # the push when the engine stops: a service manager won't wait for long
LOCKED_BUDGET_S = 8.0  # all git work in one hold of the vault lock; writers wait LOCK_TIMEOUT_S (10 s) for it
STOP_WAIT_S = 60.0  # how long stopping the engine waits for sync's last commit and push
KILL_WAIT_S = 5.0  # after killing a git that timed out, how long to wait for it to go
BATCH_SSH = "ssh -o BatchMode=yes"  # ssh never prompts (GIT_TERMINAL_PROMPT doesn't reach it)
PULL_EVERY_S = 60.0  # the owner's choice (Task 2e planning)
COMMIT_EVERY_S = 300.0
MIN_EVERY_S, MAX_EVERY_S = 5.0, 86_400.0  # what --pull-every and --commit-every accept
# `refused` counts only for the notes a write rewrote before it stopped partway (`rewritten`, audit 2g M2)
WRITE_KINDS = ("append", "supersede", "set-props", "write", "create", "draft", "rename", "external_change", "refused")
MAX_LISTED = 50  # files named in one commit message; the rest are counted
EXCLUDE_LINE = "/.praetorium/"
STATE_DIR = ".praetorium"
PROBE = ".praetorium/__praetorium_probe__"  # a name in the state folder that no rule can single out (audit 2e H1)
CREDENTIALS = re.compile(r"(\w+://)[^/@\s]+@")  # user:token@ in a URL
MERGE_PROBE_GIT = (2, 38)  # `git merge-tree --write-tree`: a conflict found without touching the files (L1)


OWN_GROUP: dict[str, Any]  # how each git is started: in a process group (POSIX: a session) of its own
if sys.platform == "win32":  # a console's Ctrl+C and Ctrl+Break go to the engine's process group only
    OWN_GROUP = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
else:  # a terminal's Ctrl+C goes to the foreground process group, not to another session
    OWN_GROUP = {"start_new_session": True}


def parse_git_version(text: str) -> tuple[int, ...] | None:
    """The version in `git --version`'s answer ("git version 2.37.3.windows.1" -> (2, 37, 3)), or None."""
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", text)
    return tuple(int(n) for n in m.groups() if n is not None) if m else None


class SyncError(Exception):
    """Git sync can't go on: a check failed, or git did. The message says what to fix."""


@dataclass(frozen=True)
class Target:
    branch: str  # the vault's branch, e.g. main
    remote: str  # its upstream's remote, e.g. origin
    merge: str  # the upstream branch on that remote, e.g. refs/heads/main


def is_note(path: str, skip_dirs: set[str]) -> bool:
    """Whether a vault path is a note the index knows: markdown, outside hidden and skipped folders."""
    parts = path.split("/")
    return (
        path.endswith(".md")
        and not any(part.startswith(".") for part in parts)
        and not any(part in skip_dirs for part in parts[:-1])
    )


def mask(text: str) -> str:
    """`text` without credentials embedded in URLs."""
    return CREDENTIALS.sub(r"\1***@", text)


def _after_second(iso: str) -> str:
    """The start of the second after an ISO time with any offset, as the history writes times (UTC, milliseconds,
    `Z`). Commit times have whole seconds, so a write in the commit's own second is taken as part of it."""
    later = datetime.fromisoformat(iso).astimezone(UTC) + timedelta(seconds=1)
    return later.isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Sync:
    def __init__(self, vault: Path, *, log: Callable[[str], None] | None = None):
        self.vault = vault
        self.log = log or (lambda line: None)
        self.state_path = vault / ".praetorium" / "sync.json"
        self.lock_timeout = LOCK_TIMEOUT_S  # how long a commit or merge waits for a write in progress
        self._git = shutil.which("git")
        self._deadline: float | None = None  # while sync holds the vault lock: when its budget runs out
        self._git_dir: Path | None = None
        self._own_ssh = bool(os.environ.get("GIT_SSH_COMMAND") or os.environ.get("GIT_SSH"))
        self.state_excluded = True  # whether `.praetorium/` was found excluded by the last check

    # --- git -----------------------------------------------------------------------------------------------------
    def git(
        self,
        *args: str,
        timeout: float | None = None,
        stdin: str | None = None,
        check: bool = True,
        bounded: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        """Run git in the vault. `timeout` defaults to `LOCAL_TIMEOUT_S`; under the vault lock it is cut to what is
        left of the hold's budget, unless `bounded` is False (cleaning up after a failure must run)."""
        if self._git is None:
            raise SyncError("git isn't installed (or isn't on PATH); git sync needs it.")
        limit = LOCAL_TIMEOUT_S if timeout is None else timeout
        if bounded and self._deadline is not None:
            left = self._deadline - time.monotonic()
            if left <= 0:
                raise SyncError(
                    f"git {args[0]} wasn't run: sync's work under the vault lock took its whole budget "
                    f"({LOCKED_BUDGET_S:g} s); trying again next time."
                )
            limit = min(limit, left)
        env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"}
        if not self._own_ssh:
            env["GIT_SSH_COMMAND"] = BATCH_SSH
        cmd = [self._git, "-C", str(self.vault), "-c", "core.quotepath=false", "-c", "color.ui=false", *args]
        started = time.time()
        proc = subprocess.Popen(  # noqa: S603 - a fixed git executable and arguments; no shell
            cmd,
            stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            **OWN_GROUP,
        )
        group = _Group(proc)
        try:
            out, err = proc.communicate(stdin, timeout=limit)
        except subprocess.TimeoutExpired:
            group.kill()
            with suppress(subprocess.TimeoutExpired):  # never wait on pipes a survivor might still hold
                proc.communicate(timeout=KILL_WAIT_S)
            self._clear_index_lock(started)
            raise SyncError(f"git {args[0]} took more than {limit:g} s; it was stopped.") from None
        finally:
            group.close()
        done = subprocess.CompletedProcess(cmd, proc.returncode, out, err)
        if check and done.returncode != 0:
            said = (done.stderr.strip() or done.stdout.strip()).splitlines()
            raise SyncError(mask(f"git {args[0]} failed: {' '.join(said[-3:]) or f'exit {done.returncode}'}"))
        return done

    def _clear_index_lock(self, started: float) -> None:
        """Remove the `index.lock` a git killed on its timeout left behind (one made since it started): it would
        block every later commit, sync's and the owner's."""
        if self._git_dir is None:
            return
        lock = self._git_dir / "index.lock"
        with suppress(OSError):
            if lock.stat().st_mtime >= started - 1.0:
                lock.unlink()
                self.log("sync: removed the index.lock a stopped git left behind")

    def _config(self, key: str) -> str | None:
        done = self.git("config", "--get", key, check=False)
        return done.stdout.strip() or None if done.returncode == 0 else None

    # --- checks --------------------------------------------------------------------------------------------------
    def git_version(self) -> tuple[int, ...] | None:
        """This git's version, as numbers (2, 37, 3); None when its answer has none."""
        return parse_git_version(self.git("--version", check=False).stdout)

    def old_git(self) -> str | None:
        """A warning when this git can't find a conflict before merging (older than 2.38), else None. Sync still
        works with it, but a conflicting pull then runs the merge and aborts it (docs/sync.md, Conflicts)."""
        version = self.git_version()
        if version is None or version >= MERGE_PROBE_GIT:
            return None
        return (
            f"git {'.'.join(map(str, version))} is older than 2.38: a conflicting pull will run the merge and abort "
            "it, so readers and Obsidian may see conflict markers in a note for an instant. Upgrade git."
        )

    def line_endings(self) -> str:
        """Which line-ending settings git applies to the vault, and where each is set: `core.autocrlf true
        (system), core.eol unset`. Git for Windows' installer sets `core.autocrlf` system-wide, so an engine run
        under another account or a scheduled task may see different settings than you do (Task 2h)."""
        shown = []
        for key in ("core.autocrlf", "core.eol"):
            done = self.git("config", "--show-scope", "--get", key, check=False)
            scope, _, value = done.stdout.strip().partition("	")
            shown.append(f"{key} {value} ({scope})" if done.returncode == 0 and value else f"{key} unset")
        return ", ".join(shown)

    def check(self, *, repair: bool = True) -> Target:
        """What sync pushes to, after checking the repository is fit for it. Raises `SyncError` saying what to fix.
        With `repair` False (`praetoriumd sync status`) nothing is written: `.praetorium/` not yet excluded is only
        noted, in `self.state_excluded`."""
        top = self.git("rev-parse", "--show-toplevel", check=False)
        if top.returncode != 0:
            raise SyncError(f"{self.vault} isn't in a git repository. Clone the vault, or run `git init` there.")
        if not os.path.samefile(top.stdout.strip(), self.vault):
            raise SyncError(
                f"The vault must be the root of its git repository, but the repository's root is {top.stdout.strip()}."
            )
        self._git_dir = Path(self.git("rev-parse", "--absolute-git-dir").stdout.strip())
        self._own_ssh = self._own_ssh or bool(self._config("core.sshCommand"))
        branch = self.git("symbolic-ref", "--quiet", "--short", "HEAD", check=False).stdout.strip()
        if not branch:
            raise SyncError("The vault's checkout is on no branch (detached HEAD). Check out its branch first.")
        remote, merge = self._config(f"branch.{branch}.remote"), self._config(f"branch.{branch}.merge")
        if not remote or not merge or remote == ".":
            raise SyncError(
                f"Branch {branch} has no upstream on a remote. Set one once: git push -u <remote> {branch}."
            )
        if self.git("rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False).returncode == 0:
            raise SyncError(
                "A merge is in progress in the vault. Finish it (git commit) or abort it (git merge --abort)."
            )
        for name in ("rebase-merge", "rebase-apply"):
            if self._git_path(name).exists():
                raise SyncError("A rebase is in progress in the vault. Finish it or abort it (git rebase --abort).")
        if self.git("var", "GIT_COMMITTER_IDENT", check=False).returncode != 0:
            raise SyncError("git has no user to commit as. Set user.name and user.email for the vault's repository.")
        self.state_excluded = self._exclude_state(repair)
        return Target(branch, remote, merge)

    def _git_path(self, name: str) -> Path:
        path = Path(self.git("rev-parse", "--git-path", name).stdout.strip())
        return path if path.is_absolute() else self.vault / path

    def _exclude_state(self, repair: bool = True) -> bool:
        """Make sure git never tracks `.praetorium/`: ignored as a whole folder (through `.git/info/exclude` unless
        another rule ignores the folder itself) and not already in the index. A rule ignoring only some of its files
        (`*.db`) doesn't count: the probe is a name no such rule matches. A commit also refuses (and unstages) any
        staged path under `.praetorium/`, should something stage it anyway. Returns whether it is excluded (only
        False when `repair` is off)."""
        excluded = self.git("check-ignore", "--quiet", "--no-index", PROBE, check=False).returncode == 0
        if not excluded and repair:
            excluded = True
            exclude = self._git_path("info/exclude")
            exclude.parent.mkdir(parents=True, exist_ok=True)
            text = exclude.read_text(encoding="utf-8") if exclude.exists() else ""
            if EXCLUDE_LINE not in text.splitlines():
                lead = "" if not text or text.endswith("\n") else "\n"
                with open(exclude, "a", encoding="utf-8", newline="\n") as f:
                    f.write(
                        f"{lead}# Praetorium's engine state (index, history, locks): never committed\n{EXCLUDE_LINE}\n"
                    )
            if self.git("check-ignore", "--quiet", "--no-index", PROBE, check=False).returncode:
                raise SyncError(
                    "Something un-ignores .praetorium/ (a '!' pattern in a .gitignore). Remove it: the engine's "
                    "state must never be committed."
                )
        if self.git("ls-files", "-z", "--", ".praetorium").stdout:
            raise SyncError(
                ".praetorium/ is tracked by git. Untrack it once (git rm -r --cached .praetorium) and commit that."
            )
        return excluded

    # --- state ---------------------------------------------------------------------------------------------------
    def state(self) -> dict[str, Any]:
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def _save(self, **changes: Any) -> None:
        """Change some keys of sync.json, under a lock of its own: the engine and `praetoriumd sync resume` may both
        save at once, and neither may drop the other's change (audit 2e L6)."""
        self.state_path.parent.mkdir(exist_ok=True)
        with file_lock(self.state_path.with_name("sync.lock"), self.lock_timeout):
            atomic_write(self.state_path, json.dumps(self.state() | changes, indent=1) + "\n")

    def _record(self, action: str, outcome: str, **detail: Any) -> None:
        with History(self.vault) as history:
            history.record_event("sync", None, None, {"action": action, "outcome": outcome, **detail}, SYNC_IDENTITY)
        extra = " ".join(f"{k}={v}" for k, v in detail.items())
        self.log(f"sync: {action} {outcome}" + (f" {extra}" if extra else ""))

    # --- commit --------------------------------------------------------------------------------------------------
    def commit(self) -> str | None:
        """Commit everything that changed, as one batch. Returns the new commit, or None if nothing changed or sync
        is halted by a conflict."""
        if self.halted():
            return None
        try:
            self.check()
            with acting_as(SYNC_IDENTITY):
                with self._locked():
                    staged, upto = self._stage()
                return self._commit_staged(staged, upto)  # the index holds the batch; writes change only files
        except SyncError as exc:
            self._record("commit", "error", error=str(exc))
            raise

    @contextmanager
    def _locked(self) -> Iterator[None]:
        """The vault write lock, as writes take it; held too long by a write, it is a sync error, tried again."""
        try:
            with vault_lock(self.vault, self.lock_timeout):
                self._deadline = time.monotonic() + LOCKED_BUDGET_S
                try:
                    yield
                finally:
                    self._deadline = None
        except LockTimeout as exc:
            raise SyncError(f"The vault write lock stayed held ({exc}); trying again next time.") from None

    def _stage(self) -> tuple[list[tuple[str, str]], int]:
        """Stage every change and say what is staged, with the last event it holds; the caller holds the vault
        lock, so every write recorded so far is on disk and none is half-way."""
        self.git("add", "--all")
        staged = self._staged()
        if any(path == STATE_DIR or path.startswith(STATE_DIR + "/") for _, path in staged):
            self.git("reset", "--quiet", "--", STATE_DIR, check=False, bounded=False)
            raise SyncError(
                ".praetorium/ was staged for a commit. Nothing was committed; untrack it (git rm -r --cached "
                ".praetorium) and commit that."
            )
        with History(self.vault) as history:
            return staged, history.last_seq()

    def _commit_staged(self, staged: list[tuple[str, str]], upto: int) -> str | None:
        """Commit what `_stage` staged, with or without the vault lock."""
        if not staged:
            return None
        with History(self.vault) as history:
            batch = self._batch(history, upto, staged)
        self.git("commit", "--quiet", "--file=-", stdin=message(staged, batch))
        sha = self.git("rev-parse", "HEAD").stdout.strip()
        self._save(committed_seq=upto, last_commit=sha)
        span = f"{batch[0]['seq']}..{batch[-1]['seq']}" if batch else None
        self._record("commit", "ok", commit=sha[:12], files=len(staged), events=span)
        return sha

    def _staged(self) -> list[tuple[str, str]]:
        """(status letter, path) for every staged change, renames as a deletion and an addition."""
        out = self.git("diff", "--cached", "--name-status", "--no-renames", "-z").stdout.split("\0")
        return [(out[i][:1], out[i + 1]) for i in range(0, len(out) - 1, 2)]

    def _batch(self, history: History, upto: int, staged: list[tuple[str, str]]) -> list[dict]:
        """The write events this commit is made of, without clocks (audit 2e M2):
        - those after the last event sync committed (with no record of it, a first run or a lost sync.json: those
          after the second of the HEAD commit);
        - on a file this commit changes: a file a commit by hand already took, or whose change was undone, isn't
          staged, so its events drop out (a pull's own changes are before the range: the merge saves it);
        - if HEAD isn't sync's own commit (someone committed by hand), on each file only the events after the last
          one whose result HEAD holds already (the note's hash then equals HEAD's copy of it).
        So no writer of a staged file is left out, whatever the time on the machine a commit by hand came from."""
        state = self.state()
        seq = state.get("committed_seq")
        if isinstance(seq, int):
            events = history.events_between(seq, upto, WRITE_KINDS)
        else:
            when = self.git("log", "-1", "--format=%cI", check=False).stdout.strip()
            events = history.events_between(0, upto, WRITE_KINDS, since=_after_second(when) if when else None)
        changed = {path for _, path in staged}
        events = [e for e in events if changed.intersection(_paths(e))]
        head = self.git("rev-parse", "--quiet", "--verify", "HEAD", check=False).stdout.strip()
        if not head or state.get("last_commit") == head:
            return events
        cut: dict[str, int] = {}  # file -> the last event whose result HEAD already holds
        for path in changed & {p for e in events for p in _paths(e)}:
            held = self._head_hashes(path)
            for e in events:
                if path in _paths(e) and e["detail"].get("hash") in held:
                    cut[path] = e["seq"]
        return [e for e in events if any(e["seq"] > cut.get(p, -1) for p in _paths(e) if p in changed)]

    def _head_hashes(self, path: str) -> set[str]:
        """The note hashes HEAD's copy of `path` may have (git's output has LF line ends; the file may have CRLF)."""
        done = self.git("show", f"HEAD:{path}", check=False)
        if done.returncode != 0:
            return set()
        text = done.stdout
        return {content_hash(text), content_hash(text.replace("\n", "\r\n"))}

    # --- push ----------------------------------------------------------------------------------------------------
    def push(self, timeout: float = NETWORK_TIMEOUT_S) -> str:
        """Push the branch to its upstream: `pushed`, `up-to-date`, `rejected` (the remote has commits this one
        hasn't: pull first), `halted` (by a conflict) or `error` (network, credentials, a timeout; recorded, tried
        again next time)."""
        if self.halted():
            return "halted"
        try:
            target = self.check()
            ahead = self.git("rev-list", "--count", "@{upstream}..HEAD", check=False)
            if ahead.returncode == 0 and ahead.stdout.strip() == "0":
                return "up-to-date"
            sha = self.git("rev-parse", "HEAD").stdout.strip()
            done = self.git("push", "--porcelain", target.remote, f"HEAD:{target.merge}", timeout=timeout, check=False)
        except SyncError as exc:
            self._record("push", "error", error=str(exc))
            return "error"
        if done.returncode == 0:
            self._save(last_push=sha)
            self._record("push", "ok", commit=sha[:12], remote=target.remote, branch=target.merge)
            return "pushed"
        if any(line.startswith("!") for line in done.stdout.splitlines()):  # porcelain: a ref the remote refused
            self._record("push", "rejected", commit=sha[:12], remote=target.remote, branch=target.merge)
            return "rejected"
        said = (done.stderr.strip() or done.stdout.strip()).splitlines()
        self._record("push", "error", error=mask(f"git push failed: {' '.join(said[-3:])}"))
        return "error"

    # --- pull ----------------------------------------------------------------------------------------------------
    def pull(self) -> str:
        """Bring in the remote's commits: `up-to-date`, `merged`, `resumed` (a halt lifted because the conflict was
        merged by hand, and nothing newer to bring in: the merge is still to be pushed), `conflict` (aborted, and
        sync halted), `halted` (still waiting for a merge by hand) or `error` (recorded, tried again next time)."""
        resumed = False
        halt = self.halted()
        if halt is not None:
            if not self._contains(str(halt.get("remote", ""))):
                return "halted"
            resumed = self.resume("merged")  # someone merged the remote commit by hand
        try:
            target = self.check()
            self.git("fetch", "--quiet", "--no-tags", target.remote, target.merge, timeout=NETWORK_TIMEOUT_S)
            remote = self.git("rev-parse", "FETCH_HEAD").stdout.strip()
            if self._contains(remote):
                return "resumed" if resumed else "up-to-date"
            with acting_as(SYNC_IDENTITY):
                with self._locked():
                    staged, upto = self._stage()
                self._commit_staged(staged, upto)  # the batch so far, with hooks and signing outside the lock
                with self._locked():
                    self._commit_staged(*self._stage())  # writes since: the merge starts from a clean tree
                    before = self.git("rev-parse", "HEAD").stdout.strip()
                    name = f"{target.remote}/{target.merge.removeprefix('refs/heads/')}"
                    if conflicting := self._conflicts(remote):
                        return self._halt(remote, before, conflicting, aborted=True)  # the files weren't touched
                    done = self._merge(name, remote, before)
                    if done.returncode != 0:
                        return self._merge_failed(remote, before, done)
                    after = self.git("rev-parse", "HEAD", bounded=False).stdout.strip()
                    changed = self._record_pulled(before, after)
                    with History(self.vault) as history:  # every event so far is in a commit, the merge included
                        self._save(last_commit=after, committed_seq=history.last_seq())
        except SyncError as exc:
            self._record("pull", "error", error=str(exc))
            return "error"
        self._record("pull", "ok", commit=after[:12], remote=remote[:12], notes=len(changed))
        return "merged"

    def _conflicts(self, remote: str) -> list[str]:
        """The files merging `remote` into HEAD would leave conflicted, found without touching the index or the
        files (audit 2e L1): readers, Obsidian and other processes' index refreshes never see conflict markers. []
        when it merges cleanly, or when this git can't tell (older than 2.38): the merge itself then decides."""
        done = self.git("merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", remote, check=False)
        if done.returncode != 1:
            return []
        return list(dict.fromkeys(name for name in done.stdout.split("\0")[1:] if name))

    def _merge(self, name: str, remote: str, before: str) -> subprocess.CompletedProcess[str]:
        """The merge, under the vault lock and from a clean tree. If it runs out of the hold's budget (a slow hook),
        it is undone before the error: `merge --abort` when git left a merge in progress, else, if it was killed
        before its commit (in `pre-merge-commit`), a reset of the index and files it changed back to HEAD."""
        try:
            return self.git("merge", "--no-edit", "-m", f"praetorium: merge {name}", remote, check=False)
        except SyncError:
            if self.git("rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False, bounded=False).returncode == 0:
                self.git("merge", "--abort", check=False, bounded=False)
            elif self.git("rev-parse", "HEAD", check=False, bounded=False).stdout.strip() == before:
                self.git("reset", "--quiet", "--merge", check=False, bounded=False)
            raise

    def _contains(self, sha: str) -> bool:
        """Whether HEAD already has commit `sha`."""
        return bool(sha) and self.git("merge-base", "--is-ancestor", sha, "HEAD", check=False).returncode == 0

    def _merge_failed(self, remote: str, before: str, done: subprocess.CompletedProcess[str]) -> str:
        """After a failed merge, under the vault lock: abort it, so the tree is back at this clone's commit, then
        halt on a conflict. A merge that failed for another reason (a hook, say) is an error, tried again later."""
        out = self.git("diff", "--name-only", "--diff-filter=U", "-z", bounded=False).stdout
        files = [f for f in out.split("\0") if f]
        aborted = True
        if self.git("rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False, bounded=False).returncode == 0:
            aborted = self.git("merge", "--abort", check=False, bounded=False).returncode == 0
        if not files:
            said = (done.stderr.strip() or done.stdout.strip()).splitlines()
            raise SyncError(mask(f"git merge failed: {' '.join(said[-3:]) or f'exit {done.returncode}'}"))
        return self._halt(remote, before, files, aborted=aborted)

    def _halt(self, remote: str, before: str, files: list[str], *, aborted: bool) -> str:
        """Halt on a conflict in `files`: recorded, logged, and kept in sync.json until it is merged by hand."""
        halt = {"remote": remote, "local": before, "files": files, "since": now_iso(), "aborted": aborted}
        self._save(halted=halt)
        detail = {"source": "git", "files": files, "local": before[:12], "remote": remote[:12], "aborted": aborted}
        with History(self.vault) as history:
            history.record_event("conflict", None, None, detail, SYNC_IDENTITY)
        self.log(f"sync: conflict in {', '.join(files)}; halted until the remote commit {remote[:12]} is merged")
        return "conflict"

    def _record_pulled(self, before: str, after: str) -> list[str]:
        """Record the notes a merge changed as outside changes from git, under the vault lock, so that the watcher
        knows their new text and nobody's write based on the old text goes through."""
        out = self.git("diff", "--name-only", "--no-renames", "-z", before, after).stdout.split("\0")
        skip = load_schema(self.vault).skip_dirs
        notes = [p for p in out if p and is_note(p, skip)]
        with History(self.vault) as history:
            for path in notes:
                file = self.vault / path
                digest = content_hash(read_text(file)) if file.is_file() else None
                history.record_outside_change(path, digest, "git")
        return notes

    # --- halting -------------------------------------------------------------------------------------------------
    def halted(self) -> dict[str, Any] | None:
        """The conflict sync is halted on, or None."""
        halt = self.state().get("halted")
        return halt if isinstance(halt, dict) else None

    def resume(self, how: str = "forced") -> bool:
        """Lift a halt: `merged` when HEAD now has the remote commit, `forced` by hand. False if not halted."""
        halt = self.halted()
        if halt is None:
            return False
        self._save(halted=None)
        self._record("resume", "ok", how=how, remote=str(halt.get("remote", ""))[:12])
        return True


# --- the loop -------------------------------------------------------------------------------------------------
class SyncLoop:
    """Git sync on timers, in a thread of its own. Creating it checks the repository (`SyncError` if it isn't fit),
    so an engine asked to sync refuses to start rather than run without it."""

    def __init__(
        self,
        vault: Path,
        *,
        pull_every: float = PULL_EVERY_S,
        commit_every: float = COMMIT_EVERY_S,
        log: Callable[[str], None] | None = None,
    ):
        self.log = log or (lambda line: None)
        self.sync = Sync(vault, log=self.log)
        self.target = self.sync.check()
        self.pull_every, self.commit_every = pull_every, commit_every
        self.last: dict[str, dict[str, str]] = {}  # action -> its latest outcome and time
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="praetoriumd-sync", daemon=True)
        self._thread.start()

    def stop(self, wait: float = STOP_WAIT_S) -> None:
        """Stop after a last commit and push, waiting up to `wait` seconds for them (a step in progress finishes
        first). Past that the engine stops anyway: a git already running is left to finish on its own."""
        self._stop.set()
        if self._thread is not None:
            self._thread.join(wait)
            if self._thread.is_alive():
                self.log(f"sync: still busy after {wait:g} s; stopping without the last commit and push")

    def status(self) -> dict[str, Any]:
        state = self.sync.state()
        return {
            "enabled": True,
            "branch": self.target.branch,
            "remote": self.target.remote,
            "upstream": self.target.merge,
            "pull_every": self.pull_every,
            "commit_every": self.commit_every,
            "halted": self.sync.halted(),
            "last_commit": state.get("last_commit"),
            "last_push": state.get("last_push"),
            "last": dict(self.last),
        }

    def _run(self) -> None:
        clock = time.monotonic
        next_pull, next_commit = clock(), clock() + self.commit_every
        while not self._stop.wait(max(0.0, min(next_pull, next_commit) - clock())):
            if clock() >= next_pull:
                self._step(self._pull)
                next_pull = clock() + self.pull_every
            if clock() >= next_commit:
                self._step(self._commit)
                next_commit = clock() + self.commit_every
        self._step(self._final)

    def _step(self, action: Callable[[], None]) -> None:
        try:
            action()
        except SyncError:
            pass  # recorded where it happened; tried again next time
        except Exception as exc:  # a bug must not end sync for good
            frame = traceback.extract_tb(exc.__traceback__)[-1]
            self.log(f"sync: {exc!r} at {frame.filename}:{frame.lineno}; trying again next time")

    def _note(self, action: str, outcome: str) -> str:
        self.last[action] = {"outcome": outcome, "ts": now_iso()}
        return outcome

    def _pull(self) -> None:
        if self._note("pull", self.sync.pull()) in ("merged", "resumed", "up-to-date"):
            # whatever this clone has that the remote hasn't goes back now: a merge (sync's, or the owner's after a
            # conflict, even if the pull that saw it failed to fetch: audit 2e L2) or a commit made by hand. When
            # nothing is ahead, push() only compares two local refs.
            self._push()

    def _commit(self) -> None:
        self._commit_once()
        self._push()  # also retries a push that failed before

    def _commit_once(self) -> None:
        try:
            sha = self.sync.commit()
        except SyncError:
            self._note("commit", "error")
            raise
        if sha is not None:
            self._note("commit", "committed")
        else:
            self._note("commit", "halted" if self.sync.halted() is not None else "nothing")

    def _push(self, timeout: float = NETWORK_TIMEOUT_S) -> None:
        outcome = self._note("push", self.sync.push(timeout))
        if outcome == "rejected" and self._note("pull", self.sync.pull()) == "merged":
            self._note("push", self.sync.push(timeout))

    def _final(self) -> None:
        self._commit_once()
        self._push(FINAL_PUSH_TIMEOUT_S)


class _Group:
    """A git and every process it starts, to be killed as one when it times out: a hook, a credential helper or ssh
    could otherwise keep running, holding git's pipes (and so sync's thread) or finishing a commit sync gave up on.
    POSIX: git's own session is its process group. Windows: a job object, since a parent-child walk (taskkill /T)
    misses what Git for Windows' shell starts through its fork emulation."""

    def __init__(self, proc: subprocess.Popen[str]):
        self.proc = proc
        self.job = 0
        if sys.platform == "win32":
            job = _kernel32().CreateJobObjectW(None, None)
            if job and _kernel32().AssignProcessToJobObject(job, int(proc._handle)):  # type: ignore[attr-defined]
                self.job = job
            elif job:
                _kernel32().CloseHandle(job)

    def kill(self) -> None:
        if sys.platform == "win32":
            if self.job:
                _kernel32().TerminateJobObject(self.job, 1)
        else:
            with suppress(OSError):
                os.killpg(self.proc.pid, signal.SIGKILL)
        with suppress(OSError):
            self.proc.kill()

    def close(self) -> None:
        if sys.platform == "win32" and self.job:
            _kernel32().CloseHandle(self.job)  # not kill-on-close: a git still running when sync stops may finish
            self.job = 0


@cache
def _kernel32() -> Any:
    """Windows' kernel32, with the job object calls `_Group` makes."""
    import ctypes
    from ctypes import wintypes

    if sys.platform != "win32":
        raise OSError("job objects are Windows only")
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = wintypes.HANDLE
    k.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
    k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    return k


# --- the commit message ----------------------------------------------------------------------------------------
def _paths(event: dict) -> list[str]:
    """The files an event changed: its note; for a rename, the old path; and every note whose links it rewrote,
    which a create or draft with `--shared-name` lists too (audit 2g, M1)."""
    paths = [] if event["kind"] == "refused" else [event["note"]]  # a refusal's note is only what it was asked
    if event["kind"] == "rename":
        paths.append(event["detail"].get("renamed_from"))
    paths += event["detail"].get("rewritten") or []
    return [p for p in paths if p]


def _kind(event: dict) -> str:
    if event["kind"] == "external_change":
        return "delete" if event["detail"].get("deleted") else "edit"
    if event["kind"] == "refused":
        return f"{event['detail'].get('op')} stopped partway"
    return str(event["kind"])


def _one_line(text: str) -> str:
    """`text` with every control character (a line break above all) made a space: a name can't add lines."""
    return "".join(c if c.isprintable() else " " for c in text)


def _join(names: list[str], most: int = 3) -> str:
    if len(names) > most:
        return ", ".join(names[:most]) + f" and {len(names) - most} more"
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


def _counted(kinds: Counter[str]) -> str:
    return ", ".join(k if n == 1 else f"{k} ×{n}" for k, n in kinds.items())


def message(staged: list[tuple[str, str]], events: list[dict]) -> str:
    """A batch commit's message: a summary line, each changed file with the agents whose writes changed it, then the
    trailers naming every agent (with role and session) and the event range."""
    by_path: dict[str, dict[str, Counter[str]]] = {}
    writers: Counter[str] = Counter()
    identities: dict[str, None] = {}  # trailer values, in order of first appearance
    for e in events:
        for path in _paths(e):
            if path:
                by_path.setdefault(path, {}).setdefault(_one_line(e["agent"]), Counter())[_kind(e)] += 1
        writers[_one_line(e["agent"])] += 1
        extra = ", ".join(_one_line(x) for x in (e["role"], e["session"]) if x)
        identities[_one_line(e["agent"]) + (f" ({extra})" if extra else "")] = None
    count = len(staged)
    subject = f"praetorium: {count} file{'s' if count != 1 else ''}"
    if writers:
        subject += " by " + _join([a for a, _ in writers.most_common()])
    lines = []
    for status, path in staged[:MAX_LISTED]:
        mark = {"A": " (new)", "D": " (deleted)"}.get(status, "")
        doers = by_path.get(path)
        said = (
            ", ".join(f"{a} ({_counted(k)})" for a, k in doers.items()) if doers else "no change recorded by Praetorium"
        )
        lines.append(f"{path}{mark}: {said}")
    if count > MAX_LISTED:
        lines.append(f"… and {count - MAX_LISTED} more files")
    trailers = [f"Praetorium-Agent: {who}" for who in identities]
    if events:
        trailers.append(f"Praetorium-Events: {events[0]['seq']}..{events[-1]['seq']}")
    return "\n\n".join(part for part in (subject, "\n".join(lines), "\n".join(trailers)) if part) + "\n"
