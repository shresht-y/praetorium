"""Version history and the event log: one SQLite file at `<vault>/.praetorium/history.db`.

It is kept apart from the index (`index.db`) because it is not rebuildable from the files: it records who wrote
what. Losing it loses attribution, never content, since the markdown files and the vault's git history remain the
source of truth. The index can be dropped and rebuilt at any time without touching this file.

- `blobs`: note texts by content hash, zlib-compressed, stored once however many versions share them.
- `versions`: one row per write, with the note's path and `id`, the new hash, the previous hash (`parent`), who
  wrote it, the operation, and whether the review policy wants a human to look at it.
- `events`: every read and write (docs/events.md), kept 30 days.
- `leases` and `waits`: who is editing what right now, and who is queued for it (`leases.py`). Short-lived state,
  kept here so that every process on the vault sees the same leases.
"""

from __future__ import annotations

import json
import os
import sqlite3
import zlib
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from praetorium.errors import LockTimeout
from praetorium.locks import file_lock

EVENT_DAYS = 30
INIT_TIMEOUT_S = 30.0  # how long a process waits for another to finish setting up history.db
LAYOUT = 3  # PRAGMA user_version; a newer layout migrates in place (versions and events are never dropped)
TABLES = """
CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS versions(
    seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, path TEXT NOT NULL, note_id TEXT, hash TEXT NOT NULL, parent TEXT,
    agent TEXT, role TEXT, session TEXT, op TEXT NOT NULL, review INTEGER NOT NULL DEFAULT 0, detail TEXT);
CREATE INDEX IF NOT EXISTS versions_path ON versions(path, seq);
CREATE INDEX IF NOT EXISTS versions_note ON versions(note_id, seq);
CREATE TABLE IF NOT EXISTS events(
    seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, agent TEXT, role TEXT, session TEXT, kind TEXT NOT NULL,
    note TEXT, section TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS events_note ON events(note, seq);
CREATE INDEX IF NOT EXISTS events_agent ON events(agent, seq);
CREATE TABLE IF NOT EXISTS leases(
    token TEXT PRIMARY KEY, note TEXT NOT NULL, path TEXT NOT NULL, section TEXT NOT NULL, heading TEXT, block TEXT,
    agent TEXT, role TEXT, session TEXT, holder TEXT NOT NULL, since REAL NOT NULL, expires REAL NOT NULL);
CREATE INDEX IF NOT EXISTS leases_note ON leases(note);
CREATE INDEX IF NOT EXISTS leases_holder ON leases(holder);
CREATE TABLE IF NOT EXISTS waits(
    ticket INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, session TEXT, pid INTEGER, host TEXT,
    since REAL NOT NULL, seen REAL NOT NULL);
CREATE TABLE IF NOT EXISTS wait_scopes(
    ticket INTEGER NOT NULL, note TEXT NOT NULL, path TEXT NOT NULL, section TEXT NOT NULL, heading TEXT, block TEXT);
CREATE INDEX IF NOT EXISTS wait_scopes_note ON wait_scopes(note, ticket);
"""
# Queue tickets are short-lived, so a layout that changes their shape drops them instead of migrating them.
DROP_BEFORE = {3: "DROP TABLE IF EXISTS waits;"}


def identity() -> dict[str, str]:
    return {
        "agent": os.environ.get("PRAETORIUM_AGENT") or "guest",
        "role": os.environ.get("PRAETORIUM_ROLE", ""),
        "session": os.environ.get("PRAETORIUM_SESSION", ""),
    }


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass
class Version:
    seq: int
    ts: str
    path: str
    note_id: str | None
    hash: str
    parent: str | None
    agent: str
    role: str
    session: str
    op: str
    review: bool
    detail: dict


class History:
    def __init__(self, vault: Path):
        state = vault / ".praetorium"
        state.mkdir(exist_ok=True)
        self.db = sqlite3.connect(state / "history.db", timeout=30, isolation_level=None, check_same_thread=False)
        try:
            self.db.execute("PRAGMA busy_timeout = 30000").fetchall()
            if self._version() != LAYOUT:
                self._init(state)
        except (sqlite3.Error, LockTimeout):
            self.db.close()
            raise

    def _version(self) -> int:
        return int(self.db.execute("PRAGMA user_version").fetchall()[0][0])

    def _init(self, state: Path) -> None:
        """Create the tables, or upgrade an older layout. Several processes may open a new database at once, and
        switching to WAL needs an exclusive lock that SQLite won't wait for (it fails "database is locked" at once),
        so they take turns under a file lock and only the first does the work (M4)."""
        with file_lock(state / "history.init.lock", INIT_TIMEOUT_S, "history.db is being set up. Try again."):
            version = self._version()  # another process may have done it while this one waited
            if version == LAYOUT:
                return
            self.db.execute("PRAGMA journal_mode = WAL").fetchall()  # persistent: set once with the tables
            drops = "".join(sql for layout, sql in DROP_BEFORE.items() if 0 < version < layout)
            self.db.executescript(drops + TABLES)
            self.db.execute(f"PRAGMA user_version = {LAYOUT}")

    def close(self) -> None:
        self.db.close()

    def __enter__(self) -> History:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # --- versions ----------------------------------------------------------------------------------------------
    def _blob(self, text: str, digest: str) -> None:
        self.db.execute(
            "INSERT OR IGNORE INTO blobs VALUES (?, ?)", (digest, zlib.compress(text.encode("utf-8"), level=6))
        )

    def last_hash(self, path: str) -> str | None:
        rows = self.db.execute("SELECT hash FROM versions WHERE path = ? ORDER BY seq DESC LIMIT 1", (path,)).fetchall()
        return rows[0][0] if rows else None

    def record_version(
        self,
        path: str,
        *,
        note_id: str | None,
        before: tuple[str, str] | None,
        after: tuple[str, str],
        op: str,
        review: bool,
        **detail: object,
    ) -> int:
        """Store a write. `before` and `after` are (text, hash); `before` is None for a new note.

        If the history has no version of the note's previous text (it predates the engine, or was edited outside
        it), that text is stored first as a `baseline` version, so every write can be diffed and reverted.
        """
        who = identity()
        ts = now_iso()
        self.db.execute("BEGIN IMMEDIATE")
        try:
            parent = None
            if before is not None:
                parent = before[1]
                if self.last_hash(path) != parent:
                    self._blob(*before)
                    self.db.execute(
                        "INSERT INTO versions(ts, path, note_id, hash, parent, agent, role, session, op, review, "
                        "detail) VALUES (?,?,?,?,?,?,?,?,?,0,?)",
                        (ts, path, note_id, parent, self.last_hash(path), "", "", "", "baseline", "{}"),
                    )
            self._blob(*after)
            cur = self.db.execute(
                "INSERT INTO versions(ts, path, note_id, hash, parent, agent, role, session, op, review, detail) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (
                    ts,
                    path,
                    note_id,
                    after[1],
                    parent,
                    who["agent"],
                    who["role"],
                    who["session"],
                    op,
                    int(review),
                    json.dumps(detail, ensure_ascii=False),
                ),
            )
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        return int(cur.lastrowid or 0)

    def record_move(self, old: str, new: str) -> None:
        """After a rename, earlier versions follow the note to its new path."""
        self.db.execute("UPDATE versions SET path = ? WHERE path = ?", (new, old))

    def versions(self, path: str, note_id: str | None = None, limit: int = 20) -> list[Version]:
        where, args = ("note_id = ? OR path = ?", (note_id, path)) if note_id else ("path = ?", (path,))
        rows = self.db.execute(
            "SELECT seq, ts, path, note_id, hash, parent, agent, role, session, op, review, detail FROM versions "
            f"WHERE {where} ORDER BY seq DESC LIMIT ?",
            (*args, limit),
        ).fetchall()
        return [
            Version(seq, ts, p, nid, h, parent, agent, role, session, op, bool(review), json.loads(detail or "{}"))
            for seq, ts, p, nid, h, parent, agent, role, session, op, review, detail in rows
        ]

    def text(self, digest: str) -> str | None:
        rows = self.db.execute("SELECT data FROM blobs WHERE hash = ?", (digest,)).fetchall()
        return zlib.decompress(rows[0][0]).decode("utf-8") if rows else None

    # --- events ------------------------------------------------------------------------------------------------
    def record_event(
        self, kind: str, note: str | None, section: str | None, detail: dict, who: Mapping[str, str] | None = None
    ) -> None:
        """`who` defaults to this process's identity; an expired lease is recorded under its holder's."""
        who = who or identity()
        self.db.execute(
            "INSERT INTO events(ts, agent, role, session, kind, note, section, detail) VALUES (?,?,?,?,?,?,?,?)",
            (
                now_iso(),
                who["agent"],
                who["role"],
                who["session"],
                kind,
                note,
                section,
                json.dumps(detail, ensure_ascii=False),
            ),
        )

    def events(
        self,
        agent: str | None = None,
        note: str | None = None,
        kind: str | None = None,
        since: str | None = None,
        limit: int = 50,
    ) -> list[dict]:
        """Newest first. `since` is an ISO time; `agent` matches case-insensitively."""
        clauses, args = [], []
        for column, value in (("lower(agent)", agent and agent.lower()), ("note", note), ("kind", kind)):
            if value:
                clauses.append(f"{column} = ?")
                args.append(value)
        if since:
            clauses.append("ts >= ?")
            args.append(since)
        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = self.db.execute(
            f"SELECT ts, agent, role, session, kind, note, section, detail FROM events {where} "
            "ORDER BY seq DESC LIMIT ?",
            (*args, limit),
        ).fetchall()
        return [
            {
                "v": 1,
                "ts": ts,
                "agent": a,
                "role": r,
                "session": s,
                "kind": k,
                "note": n,
                "section": sec,
                "detail": json.loads(d or "{}"),
            }
            for ts, a, r, s, k, n, sec, d in rows
        ]

    def notes_touched_by(self, agent: str, days: int = EVENT_DAYS) -> set[str]:
        """Notes an agent read or wrote recently: what the `agent:` search filter matches."""
        since = (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        rows = self.db.execute(
            "SELECT DISTINCT note FROM events WHERE lower(agent) = ? AND note IS NOT NULL AND ts >= ?",
            (agent.lower(), since),
        ).fetchall()
        return {r[0] for r in rows}

    def prune(self, days: int = EVENT_DAYS) -> int:
        """Drop events older than `days`. Versions are never pruned."""
        cutoff = (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        return self.db.execute("DELETE FROM events WHERE ts < ?", (cutoff,)).rowcount


@contextmanager
def open_history(vault: Path) -> Iterator[History]:
    history = History(vault)
    try:
        yield history
    finally:
        history.close()
