"""An exclusive lock between processes, held by the operating system.

The lock is a byte-range lock (`msvcrt.locking` on Windows) or `flock` (POSIX) on a file that is never deleted. The
OS releases it when its holder exits or crashes, so there is no staleness to guess: a slow writer keeps its lock
for as long as it works, and a dead one never blocks the next. Standard library only.

The lock is per open file, not per process: a second `file_lock` on the same path from the same process waits like
any other writer (and times out), so code must not nest it.
"""

from __future__ import annotations

import os
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from praetorium.errors import LockTimeout

POLL_S = 0.02

if sys.platform == "win32":
    import msvcrt

    def _try_lock(fd: int) -> bool:
        os.lseek(fd, 0, os.SEEK_SET)
        try:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        except OSError:
            return False
        return True

    def _unlock(fd: int) -> None:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)

else:
    import fcntl

    def _try_lock(fd: int) -> bool:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        return True

    def _unlock(fd: int) -> None:
        fcntl.flock(fd, fcntl.LOCK_UN)


@contextmanager
def file_lock(path: Path, timeout: float, busy_message: str = "") -> Iterator[None]:
    """Hold an exclusive lock on `path` (created if missing), waiting up to `timeout` seconds for it."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        deadline = time.monotonic() + timeout
        while not _try_lock(fd):
            if time.monotonic() >= deadline:
                raise LockTimeout(busy_message or f"{path.name} stayed locked for {timeout:g} s. Try again shortly.")
            time.sleep(POLL_S)
        try:
            yield
        finally:
            _unlock(fd)
    finally:
        os.close(fd)
