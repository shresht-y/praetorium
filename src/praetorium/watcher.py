"""The engine's file watcher: picks up edits made outside the engine, such as Obsidian or a git pull (PLAN.md,
"Storage").

About once a second it refreshes the index from the files (`VaultIndex.refresh` compares modification times and
sizes, then hashes), so every reader sees the edit, and records an `external_change` event for each note whose
text isn't what Praetorium last knew of it (`History.known_contents`: its last stored version, last outside change, or
its move by a rename, whichever is newest), including a note that is gone (docs/events.md).

**Finding changes.** The index database is shared by every worker and every direct-mode command, any of which may
apply an outside edit to it before the watcher looks, so what `refresh()` returns says nothing about outside edits.
The watcher keeps its own record of the hash it last saw for each note and compares the index with that.

**Attribution.** Every write through Praetorium, the engine's or a direct-mode CLI's, stores its version under the
vault write lock before releasing it. So the watcher decides under that same lock: by then any write it happened to
see half-way has stored its version (and a rename its event), and a note whose text matches what Praetorium knows
was written by Praetorium or already reported. A write that finds an unknown text in a file it is about to change
reports it first (`store`), so an outside edit can't be folded into the next write. Edits made while the engine was
down are reported once at start, for notes the history knows.
"""

from __future__ import annotations

import threading
import traceback
from collections.abc import Callable
from pathlib import Path

from praetorium.history import History
from praetorium.index import VaultIndex, open_index
from praetorium.locks import vault_lock
from praetorium.parse import content_hash
from praetorium.schema import load_schema, schema_stamp
from praetorium.vault import read_text

INTERVAL_S = 1.0


class Watcher:
    def __init__(self, vault: Path, *, interval: float = INTERVAL_S, log: Callable[[str], None] | None = None):
        self.vault = vault
        self.interval = interval
        self.log = log or (lambda line: None)
        self._index: VaultIndex | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._seen: dict[str, str] | None = None  # path -> hash, as the watcher last saw the index
        self._stamp: tuple[int, int] | None = None  # the schema file its index was opened with
        self._reopened = False  # the index was reopened for a new schema since the last look

    @property
    def index(self) -> VaultIndex:
        stamp = schema_stamp(self.vault)
        if self._index is not None and stamp != self._stamp:  # the schema changed (skipped folders, say): reopen
            self._index.close()
            self._index, self._reopened = None, True
        if self._index is None:
            self._stamp = stamp
            self._index = open_index(self.vault, load_schema(self.vault))
        return self._index

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="praetoriumd-watcher", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join()
        if self._index is not None:
            self._index.close()
            self._index = None

    def _run(self) -> None:
        """Never ends before `stop()`: an error (a busy database, a vault lock held too long, anything else) is
        logged and the next poll tries again. Changes not yet recorded stay pending until then."""
        step = self.catch_up
        while True:
            try:
                step()
                step = self.poll
            except Exception as exc:  # the watcher must outlive any one failure
                frames = traceback.extract_tb(exc.__traceback__)
                where = f" at {Path(frames[-1].filename).name}:{frames[-1].lineno}" if frames else ""
                self.log(f"watcher: {exc!r}{where}; trying again")
            if self._stop.wait(self.interval):
                return

    # --- checks ------------------------------------------------------------------------------------------------
    def poll(self) -> list[str]:
        """Refresh the index and record the notes changed outside Praetorium. Returns their paths."""
        if self._seen is None:
            self._seen = self._look()
            return []
        now = self._look()
        # after a schema change, notes may enter or leave the index because folders are now skipped or not; only
        # notes in both views are judged this once
        paths = now.keys() & self._seen.keys() if self._reopened else now.keys() | self._seen.keys()
        self._reopened = False
        changed = sorted(p for p in paths if now.get(p) != self._seen.get(p))
        recorded = self._record(changed)  # raises before `_seen` moves on, so a failed poll is retried
        self._seen = now
        return recorded

    def catch_up(self) -> list[str]:
        """At start: report notes whose files no longer hold what Praetorium last knew of them (edited while the
        engine was down): their last stored version, last recorded outside change or move by a rename, whichever is
        newest. Notes it has no record of can't be judged and are left alone.

        The files are looked at first and the history read after, so the baseline the next poll compares with is
        never newer than what was judged here: a note written and then edited outside in between (no record when the
        history was read, or the look taken after it) would otherwise enter the baseline unreported. A write through
        Praetorium in between is no outside change: `_record` checks the file again, under the vault lock."""
        now = self._look()
        with History(self.vault) as history:
            known = history.known_contents()
        recorded = self._record(sorted(p for p, hashes in known.items() if now.get(p) not in hashes))
        self._seen = now
        return recorded

    def _look(self) -> dict[str, str]:
        """Each note's hash, as the index holds it once brought up to date with the files."""
        index = self.index
        index.refresh()
        return {path: meta.hash for path, meta in index.meta.items()}

    def _current(self, path: str) -> str | None:
        try:
            return content_hash(read_text(self.vault / path))
        except FileNotFoundError:
            return None

    def _changed(self, history: History, paths: list[str]) -> list[str]:
        """The paths whose file doesn't hold what Praetorium knows of it. With no record, any change counts: the
        watcher saw it change, and every write through Praetorium leaves a record."""
        known = history.known_contents(paths)
        return [p for p in paths if p not in known or self._current(p) not in known[p]]

    def _record(self, paths: list[str]) -> list[str]:
        if not paths:
            return []
        with History(self.vault) as history:
            candidates = self._changed(history, paths)
        if not candidates:
            return []
        recorded = []
        with vault_lock(self.vault), History(self.vault) as history:
            # under the lock: a write through Praetorium seen half-way has left its record by now
            for path in self._changed(history, candidates):
                history.record_outside_change(path, self._current(path), "watcher")
                recorded.append(path)
        if recorded:
            self.log("watcher: external change to " + ", ".join(recorded))
        return recorded
