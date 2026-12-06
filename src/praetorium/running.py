"""One engine per vault, and a clean stop on request (Task 2h). Standard library only.

- **`.praetorium/engine.lock`**: an OS lock the engine holds for as long as it serves (`locks.try_hold`), so a second
  engine on the same vault is refused. The OS frees it when the engine exits, however it exits, so a crash never
  leaves a vault claimed.
- **`.praetorium/engine.json`**: who holds it (process id, version, start time, addresses, git sync), for messages.
  Removed on a clean stop; one left by a crash means nothing without the lock.
- **`.praetorium/stop`**: a stop request, written by `praetoriumd stop`. The engine looks for it every
  `STOP_POLL_S` and then stops exactly as on Ctrl+Break or SIGTERM. This is the only clean stop for an engine that
  Task Scheduler runs: its own End kills the process outright (Task 2h, increment 1). Who may ask is whoever may
  write the vault's state folder, so on the hub the vault fence decides it. A request left over from before is
  removed when an engine claims the vault, so it never stops the next one.
"""

from __future__ import annotations

import getpass
import json
import os
import time
from contextlib import suppress
from pathlib import Path
from typing import Any

from praetorium import __version__
from praetorium.errors import UsageError
from praetorium.history import now_iso
from praetorium.locks import release, try_hold
from praetorium.private import private_dir
from praetorium.store import atomic_write

STOP_POLL_S = 0.5  # how often the engine looks for a stop request
# How long `praetoriumd stop` waits: the engine finishes the requests it took, then waits up to 60 s for git sync's
# last commit and push (sync.STOP_WAIT_S), then closes its databases.
STOP_WAIT_S = 90.0
CLAIM_WAIT_S = 1.0  # how long a starting engine retries the lock before it refuses (audit 2h L2)
LOCK, INFO, REQUEST = "engine.lock", "engine.json", "stop"


def _read(path: Path) -> dict[str, Any] | None:
    """A small JSON file, or None if it's missing; an unreadable or half-written one reads as `{}`."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def describe(info: dict[str, Any] | None) -> str:
    """` (pid 1234, since <time>, on <urls>)` for what engine.json says, or nothing."""
    if not info:
        return ""
    parts = [f"pid {info['pid']}" if "pid" in info else "", f"since {info['started']}" if "started" in info else ""]
    if info.get("urls"):
        parts.append("on " + ", ".join(info["urls"]))
    shown = ", ".join(p for p in parts if p)
    return f" ({shown})" if shown else ""


class Claim:
    """The engine's hold on a vault, from before it opens anything until after it has closed everything."""

    def __init__(self, vault: Path, wait: float = CLAIM_WAIT_S):
        self.vault = vault
        self.state = vault / ".praetorium"
        if not self.state.exists():
            with suppress(FileExistsError):  # made meanwhile (by `prae`, say): it is checked at `serve` instead
                private_dir(self.state)  # owner-only: whoever writes it can stop the engine (audit 2h L5)
        # `running()` takes the lock for a moment to test it, so retry briefly before refusing: a real engine holds
        # it for its whole life (audit 2h L2)
        deadline = time.monotonic() + wait
        while (fd := try_hold(self.state / LOCK)) is None and time.monotonic() < deadline:
            time.sleep(0.02)
        if fd is None:
            raise UsageError(
                f"Another engine is already serving {vault}{describe(_read(self.state / INFO))}. "
                f"Stop it first: praetoriumd stop --vault {vault}"
            )
        self._fd: int | None = fd
        try:
            (self.state / REQUEST).unlink(missing_ok=True)  # a request left from before isn't for this engine
        except BaseException:
            self.release()
            raise

    def announce(self, urls: list[str], git_sync: bool, started: str) -> None:
        """Say who holds the vault, once the engine listens, and again when it listens on more. `started` is when
        the engine started, as `GET /health` says (audit 2h L3)."""
        info = {
            "pid": os.getpid(),
            "version": __version__,
            "started": started,
            "urls": urls,
            "git_sync": git_sync,
        }
        atomic_write(self.state / INFO, json.dumps(info, indent=2) + "\n")

    def stop_request(self) -> dict[str, Any] | None:
        """The pending stop request (`{}` if it can't be read yet), or None."""
        return _read(self.state / REQUEST)

    def release(self) -> None:
        """Let the vault go: engine.json and any stop request first, so a waiting `stop` sees a tidy state."""
        if self._fd is None:
            return
        try:
            for name in (INFO, REQUEST):
                with suppress(OSError):
                    (self.state / name).unlink(missing_ok=True)
        finally:
            fd, self._fd = self._fd, None
            release(fd)


def engine_info(vault: Path) -> dict[str, Any] | None:
    """What `.praetorium/engine.json` says about the engine serving `vault` (meaningful only while `running`)."""
    return _read(vault / ".praetorium" / INFO)


def running(vault: Path) -> bool:
    """Whether an engine holds the vault now."""
    lock = vault / ".praetorium" / LOCK
    try:
        os.stat(lock)  # not Path.exists(), which reads an access error as "no such file" (audit 2h L1)
    except FileNotFoundError:
        return False
    fd = try_hold(lock)
    if fd is None:
        return True
    release(fd)
    return False


def request_stop(vault: Path, wait: float = STOP_WAIT_S, poll: float = 0.1) -> tuple[str, dict[str, Any] | None]:
    """Ask the engine serving `vault` to stop, and wait up to `wait` seconds for it to let the vault go.
    Returns (`none` | `stopped` | `running`, what engine.json said about it). An account that may not write the
    vault's state folder is refused with a UsageError, whichever step its access fails at (audit 2h L1)."""
    try:
        return _request_stop(vault, wait, poll)
    except PermissionError:
        raise UsageError(
            f"Access to {vault / '.praetorium'} is denied: only an account that may write the vault's state folder "
            "can stop its engine."
        ) from None


def _request_stop(vault: Path, wait: float, poll: float) -> tuple[str, dict[str, Any] | None]:
    state = vault / ".praetorium"
    if not running(vault):
        return "none", None
    info = _read(state / INFO)
    try:
        user = getpass.getuser()
    except OSError:  # no user name in the environment or the account database
        user = "?"
    request = {"pid": os.getpid(), "user": user, "requested": now_iso()}
    atomic_write(state / REQUEST, json.dumps(request) + "\n")
    deadline = time.monotonic() + wait
    while running(vault):
        if time.monotonic() >= deadline:
            return "running", info
        time.sleep(poll)
    return "stopped", info
