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
import sqlite3
import zlib
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from praetorium.errors import LockTimeout, UsageError
from praetorium.identity import OBSERVER_KINDS, RESERVED, identity, observing
from praetorium.locks import file_lock

EVENT_DAYS = 30
OUTSIDE = {"agent": RESERVED, "role": "watcher", "session": ""}  # whom outside changes are recorded under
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


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc_time(value: str, name: str) -> str:
    """An ISO time as events store theirs (`2026-11-24T14:02:11.483Z`), so it compares with `ts` as text. A time
    with an offset is converted to UTC; one without is taken as UTC; a date alone is its midnight. Anything else is
    a usage error naming the parameter."""
    try:
        when = datetime.fromisoformat(value.strip())
        when = when.replace(tzinfo=UTC) if when.tzinfo is None else when.astimezone(UTC)
    except (ValueError, OverflowError):  # OverflowError: an offset that takes it past year 1 or 9999 (audit L2)
        raise UsageError(f"{name} must be an ISO time, such as 2026-11-25T09:00 or 2026-11-25T09:00Z.") from None
    return when.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def kinds_of(value: str | None) -> list[str]:
    """`append,supersede` -> the kinds it names: comma-separated, spaces around them ignored, empty ones dropped."""
    return [k.strip() for k in (value or "").split(",") if k.strip()]


def _fold(text: str | None) -> str | None:
    """Python's lower-casing, for SQL: SQLite's own `lower()` folds only ASCII, so `łukasz` didn't find `Łukasz`, and
    the stream (which folds in Python) and the listing disagreed (Task 3g)."""
    return None if text is None else text.lower()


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
    revision: int = 0  # its 1-based place in the note's whole history, as `versions` counts it (Task 3g)


class History:
    def __init__(self, vault: Path):
        state = vault / ".praetorium"
        state.mkdir(exist_ok=True)
        self.db = sqlite3.connect(state / "history.db", timeout=30, isolation_level=None, check_same_thread=False)
        self.db.create_function("fold", 1, _fold, deterministic=True)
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

    def known_contents(self, paths: Iterable[str] | None = None) -> dict[str, set[str | None]]:
        """What each path last held as far as Praetorium knows, for the file watcher: the hash of its last stored
        version, of its last outside change (`external_change`), or None if a rename through Praetorium moved the
        note away, whichever is newest, and all of them when they carry the same millisecond. None means the file
        was last seen gone. Paths with no record are left out. `paths` limits the answer to those paths.

        An outside change is recorded as an event, not a stored version, so comparing with versions alone would
        report each outside edit again at every start; and a rename moves the note's versions to its new path, so
        only the rename event says the old path was emptied by Praetorium."""
        wanted = None if paths is None else sorted(set(paths))
        if wanted is not None and not wanted:
            return {}
        among = "IN (SELECT value FROM json_each(?))" if wanted is not None else "IS NOT NULL"
        args = (json.dumps(wanted),) if wanted is not None else ()
        versions = self.db.execute(
            "SELECT v.path, v.ts, v.hash FROM versions v JOIN (SELECT path, max(seq) AS seq FROM versions "
            f"WHERE path {among} GROUP BY path) m ON v.seq = m.seq",
            args,
        ).fetchall()
        changes = self.db.execute(
            "SELECT e.note, e.ts, e.detail FROM events e JOIN (SELECT note, max(seq) AS seq FROM events "
            f"WHERE kind = 'external_change' AND note {among} GROUP BY note) m ON e.seq = m.seq",
            args,
        ).fetchall()
        renames = self.db.execute(
            "SELECT old, ts FROM (SELECT json_extract(detail, '$.renamed_from') AS old, ts, seq FROM events "
            f"WHERE kind = 'rename') WHERE old {among} ORDER BY seq",
            args,
        ).fetchall()
        newest: dict[str, tuple[str, set[str | None]]] = {}

        def saw(path: str, ts: str, digest: str | None) -> None:
            if path not in newest or ts > newest[path][0]:
                newest[path] = (ts, {digest})
            elif ts == newest[path][0]:
                newest[path][1].add(digest)

        for path, ts, digest in versions:
            saw(path, ts, digest)
        for path, ts, detail in changes:
            saw(path, ts, json.loads(detail or "{}").get("hash"))
        for path, ts in renames:
            saw(path, ts, None)
        return {path: hashes for path, (_, hashes) in newest.items()}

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
        """The note's newest `limit` versions, newest first. Each carries its `revision`: its place in the note's
        whole history (1 = the first version stored), counted over every version, not just the page returned."""
        where, args = ("note_id = ? OR path = ?", (note_id, path)) if note_id else ("path = ?", (path,))
        rows = self.db.execute(
            "SELECT * FROM (SELECT seq, ts, path, note_id, hash, parent, agent, role, session, op, review, detail, "
            f"row_number() OVER (ORDER BY seq) FROM versions WHERE {where}) ORDER BY seq DESC LIMIT ?",
            (*args, limit),
        ).fetchall()
        return [
            Version(
                seq, ts, p, nid, h, parent, agent, role, session, op, bool(review), json.loads(detail or "{}"), revision
            )
            for seq, ts, p, nid, h, parent, agent, role, session, op, review, detail, revision in rows
        ]

    def text(self, digest: str) -> str | None:
        rows = self.db.execute("SELECT data FROM blobs WHERE hash = ?", (digest,)).fetchall()
        return zlib.decompress(rows[0][0]).decode("utf-8") if rows else None

    # --- events ------------------------------------------------------------------------------------------------
    def record_outside_change(self, path: str, digest: str | None, source: str) -> None:
        """An `external_change`: the note's file holds `digest` (None: it is gone), which Praetorium didn't write.
        Recorded under the outside editor's identity, `external`/`watcher`."""
        detail: dict[str, object] = {"hash": digest, "source": source}
        if digest is None:
            detail["deleted"] = True
        self.record_event("external_change", path, None, detail, who=OUTSIDE)

    def record_event(
        self, kind: str, note: str | None, section: str | None, detail: dict, who: Mapping[str, str] | None = None
    ) -> None:
        """`who` defaults to this process's identity; an expired lease is recorded under its holder's. What someone
        watching from the hub does (reads, searches) isn't recorded at all (identity.observed)."""
        if kind in OBSERVER_KINDS and observing():
            return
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
        kinds: Iterable[str] = (),
        since: str | None = None,
        limit: int = 50,
        *,
        until: str | None = None,
        before: int | None = None,
        after: int | None = None,
    ) -> list[dict]:
        """Newest first; with `after` (a `seq`), the events after it, oldest first, as a stream replays them.
        `agent` matches in any letter case (Python's folding); `kinds` is any of them (none: every kind); `since`
        and `until` are ISO times, `since` included and `until` not (`utc_time` puts them in the stored form);
        `before` is a `seq`, for the page older than one already shown. Each event carries its `seq`."""
        clauses: list[str] = []
        args: list[object] = []
        for column, value in (("fold(agent)", agent and agent.lower()), ("note", note)):
            if value:
                clauses.append(f"{column} = ?")
                args.append(value)
        if kinds := list(kinds):
            clauses.append(f"kind IN ({','.join('?' * len(kinds))})")
            args.extend(kinds)
        if since:
            clauses.append("ts >= ?")
            args.append(utc_time(since, "since"))
        if until:
            clauses.append("ts < ?")
            args.append(utc_time(until, "until"))
        if before is not None:
            clauses.append("seq < ?")
            args.append(before)
        if after is not None:
            clauses.append("seq > ?")
            args.append(after)
        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        order = "ASC" if after is not None else "DESC"
        rows = self.db.execute(
            f"SELECT seq, ts, agent, role, session, kind, note, section, detail FROM events {where} "
            f"ORDER BY seq {order} LIMIT ?",
            (*args, limit),
        ).fetchall()
        return [
            {
                "v": 1,
                "seq": seq,
                "ts": ts,
                "agent": a,
                "role": r,
                "session": s,
                "kind": k,
                "note": n,
                "section": sec,
                "detail": json.loads(d or "{}"),
            }
            for seq, ts, a, r, s, k, n, sec, d in rows
        ]

    def events_between(self, after: int, upto: int, kinds: Iterable[str], since: str | None = None) -> list[dict]:
        """The events of `kinds` with `after < seq <= upto` (and at or after the ISO time `since`), oldest first:
        what one git sync commit is made of."""
        kinds = list(kinds)
        marks = ",".join("?" * len(kinds))
        rows = self.db.execute(
            f"SELECT seq, ts, agent, role, session, kind, note, section, detail FROM events "
            f"WHERE seq > ? AND seq <= ? AND kind IN ({marks}) AND ts >= ? ORDER BY seq",
            (after, upto, *kinds, since or ""),
        ).fetchall()
        return [
            {
                "seq": seq,
                "ts": ts,
                "agent": a,
                "role": r,
                "session": sess,
                "kind": k,
                "note": n,
                "section": sec,
                "detail": json.loads(d or "{}"),
            }
            for seq, ts, a, r, sess, k, n, sec, d in rows
        ]

    def last_seq(self) -> int:
        rows = self.db.execute("SELECT max(seq) FROM events").fetchall()
        return int(rows[0][0] or 0)

    def latest_by_agent(self, since: str) -> list[dict]:
        """Each agent's newest event at or after `since` (an ISO time), newest agent first: what presence and the
        Agents list are built from."""
        rows = self.db.execute(
            "SELECT e.ts, e.agent, e.role, e.session, e.kind, e.note, e.section, e.detail FROM events e "
            "JOIN (SELECT max(seq) AS seq FROM events WHERE ts >= ? GROUP BY agent) m ON e.seq = m.seq "
            "ORDER BY e.seq DESC",
            (since,),
        ).fetchall()
        return [
            {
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
        """Drop events older than `days`. Versions are never pruned, and neither is each note's newest outside change
        or rename away: `known_contents` needs them, or an old outside edit would be reported again."""
        cutoff = (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        return self.db.execute(
            "DELETE FROM events WHERE ts < ? AND seq NOT IN ("
            "SELECT max(seq) FROM events WHERE kind = 'external_change' GROUP BY note UNION "
            "SELECT max(seq) FROM events WHERE kind = 'rename' GROUP BY json_extract(detail, '$.renamed_from'))",
            (cutoff,),
        ).rowcount


@contextmanager
def open_history(vault: Path) -> Iterator[History]:
    history = History(vault)
    try:
        yield history
    finally:
        history.close()
