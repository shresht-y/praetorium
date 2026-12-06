"""An exclusive lock between processes, held by the operating system.

The lock is a byte-range lock (`msvcrt.locking` on Windows) or `flock` (POSIX) on a file that is never deleted. The
OS releases it when its holder exits or crashes, so there is no staleness to guess: a slow writer keeps its lock
for as long as it works, and a dead one never blocks the next. Standard library only.

The lock is per open file, not per process: a second `file_lock` on the same path from the same process waits like
any other writer (and times out), so code must not nest it.
"""

from __future__ import annotations

import json
import os
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

from praetorium.errors import LockTimeout
from praetorium.identity import identity

POLL_S = 0.02
LOCK_TIMEOUT_S = 10.0  # how long a write waits for the vault write lock by default; writes hold it for milliseconds

if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _QUERY_LIMITED_INFORMATION, _ACCESS_DENIED, _STILL_ACTIVE = 0x1000, 5, 259

    def pid_alive(pid: int) -> bool:
        """Whether a process with this id is running on this machine. (`os.kill(pid, 0)` would kill it here.)"""
        handle = _kernel32.OpenProcess(_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return ctypes.get_last_error() == _ACCESS_DENIED  # it exists, but belongs to someone else
        try:
            code = wintypes.DWORD()
            return not _kernel32.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value == _STILL_ACTIVE
        finally:
            _kernel32.CloseHandle(handle)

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

    def pid_alive(pid: int) -> bool:
        """Whether a process with this id is running on this machine."""
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True  # it exists, but belongs to someone else
        return True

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


def try_hold(path: Path) -> int | None:
    """Take the lock on `path` (created if missing) without waiting, for as long as the caller likes: the open
    descriptor that holds it, to give to `release`, or None if someone else holds it. The OS frees it when the
    process exits, however it exits."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o644)
    if _try_lock(fd):
        return fd
    os.close(fd)
    return None


def release(fd: int) -> None:
    """Release a lock taken by `try_hold`."""
    try:
        _unlock(fd)
    finally:
        os.close(fd)


@contextmanager
def vault_lock(vault: Path, timeout: float = LOCK_TIMEOUT_S) -> Iterator[None]:
    """The vault-wide write lock: an OS lock on `.praetorium/write.lock`, released when the holder exits, however it
    exits. Every file write takes it, and so does granting a lease (leases.py), so a lease is never granted between
    a write's checks and its file change. `.praetorium/write.holder` says who holds it, for the timeout message."""
    state = vault / ".praetorium"
    state.mkdir(exist_ok=True)
    holder = state / "write.holder"
    with file_lock(state / "write.lock", timeout, f"The vault write lock is held ({_holder(holder)}). Try again."):
        who = identity()
        info = {
            "agent": who["agent"],
            "session": who["session"],
            "pid": os.getpid(),
            "since": time.time(),
        }
        with suppress(OSError):
            holder.write_text(json.dumps(info), encoding="utf-8")
        yield


def _holder(holder: Path) -> str:
    try:
        info = json.loads(holder.read_text(encoding="utf-8"))
        return f"by {info.get('agent', '?')}, pid {info.get('pid', '?')}"
    except (OSError, ValueError):
        return "holder unknown"
