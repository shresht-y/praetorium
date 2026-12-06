"""The engine's log as a file that rotates by size (`praetoriumd serve --log-file`, Task 2h). Standard library only.

An engine run by Task Scheduler has nobody reading its standard error, so `serve --log-file PATH` sends standard
error there: the start lines, the request log, git sync's lines, and any traceback. Past `MAX_BYTES` the file
becomes `PATH.1` (replacing the previous one) and a new one starts, so the log never holds more than about twice
that. A write that fails (a full disk, a viewer holding the file during a rotation) is dropped or retried later,
never raised: the log must not stop the engine.
"""

from __future__ import annotations

import io
import os
import threading
from contextlib import suppress
from pathlib import Path
from typing import TextIO

from praetorium.private import private_dir

MAX_BYTES = 10 * 1024 * 1024
RETRY_BYTES = 1024 * 1024  # after a rotation fails, how much more is written before it is tried again


class RotatingLog(io.TextIOBase):
    """A text stream to stand in for `sys.stderr`. Thread-safe."""

    def __init__(self, path: Path, max_bytes: int = MAX_BYTES):
        self.path = path
        self.max_bytes = max_bytes
        self._lock = threading.Lock()  # first: close() runs even when opening fails (from __del__)
        self._stopped = False
        if not path.parent.exists():
            with suppress(FileExistsError):
                private_dir(path.parent)
        self._file: TextIO = self._open()
        self._size = self.path.stat().st_size
        self._limit = max_bytes

    def _open(self) -> TextIO:
        return open(self.path, "a", encoding="utf-8", errors="backslashreplace", newline="")

    def writable(self) -> bool:
        return True

    def write(self, text: str) -> int:
        with self._lock:
            if self._stopped:
                return 0
            data = len(text.encode("utf-8", "backslashreplace"))
            try:
                if self._file.closed:  # a rotation couldn't open the new file: try again now
                    self._file = self._open()
                if self._size and self._size + data > self._limit:
                    self._rotate()
                self._file.write(text)
                self._file.flush()
            except OSError:
                return 0  # dropped: the log must never stop the engine
            self._size += data
            return len(text)

    def _rotate(self) -> None:
        self._file.close()
        try:
            os.replace(self.path, self.path.with_name(self.path.name + ".1"))
        except OSError:  # Windows: someone has the file open without sharing it; carry on and try again later
            self._limit = self._size + RETRY_BYTES
        else:
            self._size, self._limit = 0, self.max_bytes
        self._file = self._open()

    def flush(self) -> None:
        with self._lock:
            file = getattr(self, "_file", None)
            if file is not None and not file.closed:
                with suppress(OSError):
                    file.flush()

    def close(self) -> None:
        with self._lock:
            self._stopped = True
            if (file := getattr(self, "_file", None)) is not None:
                file.close()
        super().close()
