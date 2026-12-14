"""The metadata cache and search index: one SQLite file at `<vault>/.praetorium/index.db`.

The index is disposable: it is rebuilt from the markdown files whenever it is missing, from an older layout, or
damaged. `refresh()` brings it up to date by comparing each file's modification time and size with what was
indexed, so only changed notes are parsed again. The engine calls it on a timer; the CLI calls it before each
command.

Tables:
- `files`: every vault file (notes and attachments) with its modification time and size;
- `notes`: one row per note: frontmatter as JSON, the full text (so results never re-read the file), and the
  `gen`eration that last wrote it;
- `units`: every searchable unit (bullet, section, note) with its note, position and line. Its rowid is the rowid
  of the unit's row in the matching FTS5 table, so a note's units are found and deleted through the `path` index
  instead of scanning the FTS tables;
- `links`: every link with its position, the last segment of its target (`name`, for targeted relinking) and the
  path it resolves to (`dest`, NULL when unresolved);
- FTS5 tables `bullet`, `section` and `note` (columns title, aliases, heading or summary, body) for ranked search.

**Several processes share one index file.** Each commit bumps a generation number (`meta.generation`) and stamps
the notes it wrote with it. Before any read, a process checks `PRAGMA data_version` (which moves when another
connection commits) and reloads only the notes written since the generation it last saw. Every change happens in
one `BEGIN IMMEDIATE` transaction, which also re-scans the files if another process committed during the scan.

A `VaultIndex` is not thread-safe: the 2d server gives each worker thread its own instance (`check_same_thread`
is off only so that garbage collection may close a connection from any thread).
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
from collections import OrderedDict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

from praetorium.links import Resolver
from praetorium.parse import BLOCK_ID, LIST_ITEM, Note, Props, mask_links, parse_note
from praetorium.schema import Schema
from praetorium.vault import AmbiguousNote, NoteNotFound, read_text

LAYOUT = "3"  # bump when the tables change; an index with another layout is rebuilt
PARSE_CACHE = 256
IN_CHUNK = 500  # SQLite variables per IN (...) list
CORRUPT = frozenset({"SQLITE_NOTADB", "SQLITE_CORRUPT"})

TABLES = [
    "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, mtime_ns INTEGER, size INTEGER, is_note INTEGER)",
    "CREATE TABLE IF NOT EXISTS notes(path TEXT PRIMARY KEY, id TEXT, hash TEXT, tokens INTEGER, fm TEXT, "
    "tags TEXT, text TEXT, gen INTEGER)",
    "CREATE INDEX IF NOT EXISTS notes_gen ON notes(gen)",
    "CREATE TABLE IF NOT EXISTS units(rowid INTEGER PRIMARY KEY, kind TEXT, path TEXT, idx INTEGER, "
    "superseded INTEGER, line INTEGER)",
    "CREATE INDEX IF NOT EXISTS units_path ON units(path, kind, idx)",
    "CREATE INDEX IF NOT EXISTS units_kind ON units(kind)",
    "CREATE TABLE IF NOT EXISTS links(src TEXT, n INTEGER, line INTEGER, start INTEGER, end_ INTEGER, kind TEXT, "
    "embed INTEGER, target TEXT, heading TEXT, block TEXT, alias TEXT, name TEXT, dest TEXT, PRIMARY KEY(src, n))",
    "CREATE INDEX IF NOT EXISTS links_dest ON links(dest)",
    "CREATE INDEX IF NOT EXISTS links_name ON links(name)",
]
FTS_TABLES = (("bullet", "heading"), ("section", "heading"), ("note", "summary"))


@dataclass
class NoteMeta(Props):
    """What the index keeps in memory for every note: enough to filter and address it without parsing."""

    path: str
    id: str | None
    hash: str
    tokens: int
    fm: dict = field(default_factory=dict)
    tags: list[str] = field(default_factory=list)

    @property
    def title(self) -> str:
        return self.path.rsplit("/", 1)[-1].removesuffix(".md")


@dataclass
class LinkRow:
    src: str
    line: int  # 1-based
    kind: str
    embed: bool
    target: str
    heading: str | None
    block: str | None
    alias: str | None
    dest: str | None
    start: int = 0  # column of the link's first character
    end: int = 0  # exclusive column


def _one(db: sqlite3.Connection, sql: str, args: tuple = ()) -> tuple | None:
    """First row of a query. Reads every row, because a half-read statement keeps its read transaction open, and
    in WAL mode that pins this connection to an old snapshot: it would miss other processes' commits."""
    rows = db.execute(sql, args).fetchall()
    return rows[0] if rows else None


def _chunks(items: list[str]) -> Iterator[list[str]]:
    for i in range(0, len(items), IN_CHUNK):
        yield items[i : i + IN_CHUNK]


def clean_block(text: str) -> str:
    """Block text for the index: no list marker, no block ID."""
    return BLOCK_ID.sub("", LIST_ITEM.sub("", text))


def link_name(target: str) -> str:
    """The last segment of a link target, lower-cased: what file additions and removals are matched against."""
    return target.strip().replace("\\", "/").rsplit("/", 1)[-1].lower()


def _names_for(paths: Iterable[str]) -> set[str]:
    """The `link_name`s that can resolve to these files: `note.md` is reached by both `note.md` and `note`."""
    out: set[str] = set()
    for p in paths:
        base = p.rsplit("/", 1)[-1].lower()
        out.add(base)
        if base.endswith(".md"):
            out.add(base[:-3])
    return out


class VaultIndex:
    def __init__(self, vault: Path, schema: Schema, db_path: Path | str | None = None):
        """`db_path` None keeps the index at `<vault>/.praetorium/index.db`; ":memory:" keeps it in memory."""
        self.vault = vault
        self.schema = schema
        if db_path is None:
            state = vault / ".praetorium"
            state.mkdir(exist_ok=True)
            db_path = state / "index.db"
        self.db_path = str(db_path)
        self.db = self._connect()
        self.meta: dict[str, NoteMeta] = {}
        self._parsed: OrderedDict[tuple[str, str], Note] = OrderedDict()
        self._lookup: dict[str, dict[str, list[str]]] | None = None
        self._seen = 0
        self._data_version = -1
        self._load_meta()

    # --- setup -------------------------------------------------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        """Open the index and make sure its tables have this layout. Only a file SQLite reports as corrupt or not a
        database is deleted; any other error (busy, locked, I/O) is raised, so open_index can fall back to memory
        without destroying an index other processes are using."""
        db: sqlite3.Connection | None = None
        try:
            db = self._open(self.db_path)
            self._setup(db)
            return db
        except sqlite3.DatabaseError as exc:
            if db is not None:
                db.close()
            if getattr(exc, "sqlite_errorname", "") not in CORRUPT or self.db_path == ":memory:":
                raise
        for suffix in ("", "-wal", "-shm"):
            with contextlib.suppress(FileNotFoundError):
                os.remove(self.db_path + suffix)
        db = self._open(self.db_path)
        self._setup(db)
        return db

    @staticmethod
    def _layout(db: sqlite3.Connection) -> str | None:
        names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}
        row = _one(db, "SELECT value FROM meta WHERE key = 'layout'") if "meta" in names else None
        return row[0] if row else None

    def _setup(self, db: sqlite3.Connection) -> None:
        """Create or rebuild the tables in one transaction, re-checking the layout under the write lock so that
        processes upgrading at the same time don't trip over each other."""
        if self._layout(db) == LAYOUT:
            return
        db.execute("BEGIN IMMEDIATE")
        try:
            if self._layout(db) != LAYOUT:
                names = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()]
                fts = {t for t, _ in FTS_TABLES}
                for name in sorted(names, key=lambda n: n not in fts):  # FTS first: it drops its shadow tables
                    if not name.startswith("sqlite_"):
                        db.execute(f'DROP TABLE IF EXISTS "{name}"')
                for statement in TABLES:
                    db.execute(statement)
                for table, third in FTS_TABLES:
                    db.execute(
                        f"CREATE VIRTUAL TABLE {table} USING fts5(title, aliases, {third}, body, "
                        "tokenize='porter unicode61')"
                    )
                db.execute("INSERT OR REPLACE INTO meta VALUES ('layout', ?)", (LAYOUT,))
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise

    @staticmethod
    def _open(path: str) -> sqlite3.Connection:
        db = sqlite3.connect(path, timeout=30, isolation_level=None, check_same_thread=False)
        try:
            db.execute("PRAGMA busy_timeout = 30000").fetchall()
            if path != ":memory:":
                db.execute("PRAGMA journal_mode = WAL").fetchall()
                db.execute("PRAGMA synchronous = NORMAL").fetchall()
        except sqlite3.Error:
            db.close()  # an open handle would stop the caller deleting a damaged file on Windows
            raise
        return db

    def close(self) -> None:
        self.db.close()

    def __enter__(self) -> VaultIndex:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def __del__(self) -> None:  # a safety net; callers should close() or use `with`
        db = getattr(self, "db", None)
        if db is not None:
            db.close()

    # --- in-memory records and other processes' commits ---------------------------------------------------------
    def _generation(self) -> int:
        row = _one(self.db, "SELECT value FROM meta WHERE key = 'generation'")
        return int(row[0]) if row else 0

    @staticmethod
    def _meta_row(row: tuple) -> NoteMeta:
        path, nid, h, tokens, fm, tags = row
        return NoteMeta(path, nid, h, tokens, json.loads(fm), json.loads(tags))

    def _load_meta(self) -> None:
        self._seen = self._generation()
        rows = self.db.execute("SELECT path, id, hash, tokens, fm, tags FROM notes").fetchall()
        self.meta = {r[0]: self._meta_row(r) for r in rows}
        self._lookup = None

    def _catch_up(self) -> None:
        """Reload the notes other processes wrote since this one last looked."""
        gen = self._generation()
        if gen == self._seen:
            return
        rows = self.db.execute("SELECT path, id, hash, tokens, fm, tags FROM notes WHERE gen > ?", (self._seen,))
        for r in rows.fetchall():
            self.meta[r[0]] = self._meta_row(r)
        count = _one(self.db, "SELECT count(*) FROM notes")
        if count and count[0] != len(self.meta):  # some notes were removed: drop them
            live = {r[0] for r in self.db.execute("SELECT path FROM notes").fetchall()}
            self.meta = {p: m for p, m in self.meta.items() if p in live}
        self._seen = gen
        self._lookup = None

    def sync(self) -> None:
        """Pick up other processes' commits. Cheap when there are none: one PRAGMA."""
        version = self.db.execute("PRAGMA data_version").fetchall()[0][0]
        if version != self._data_version:
            self._data_version = version
            self._catch_up()

    @contextlib.contextmanager
    def snapshot(self) -> Iterator[None]:
        """Read from one consistent snapshot: FTS rows, units, links and note texts all agree. Inside another
        snapshot it joins it, without catching up: the outer one's rows must stay what its reader already saw."""
        if self.db.in_transaction:
            yield
            return
        self.sync()
        self.db.execute("BEGIN")
        try:
            yield
        finally:
            self.db.execute("COMMIT")

    @contextlib.contextmanager
    def _write(self) -> Iterator[None]:
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            self._load_meta()
            raise
        self._data_version = self.db.execute("PRAGMA data_version").fetchall()[0][0]

    # --- refresh -----------------------------------------------------------------------------------------------
    def scan(self) -> dict[str, tuple[int, int, bool]]:
        """Every vault file outside the skipped folders: path -> (mtime_ns, size, is_note).

        Uses `os.scandir`, whose entries already carry the modification time and size on Windows.
        """
        skip = self.schema.skip_dirs
        found: dict[str, tuple[int, int, bool]] = {}
        stack: list[tuple[str, str]] = [(str(self.vault), "")]
        while stack:
            folder, rel = stack.pop()
            try:
                entries = os.scandir(folder)
            except OSError:
                continue
            with entries:
                for entry in entries:
                    name = entry.name
                    if name.startswith("."):
                        continue
                    path = f"{rel}/{name}" if rel else name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if name not in skip:
                                stack.append((entry.path, path))
                            continue
                        st = entry.stat()
                    except OSError:
                        continue
                    found[path] = (st.st_mtime_ns, st.st_size, name.endswith(".md"))
        return found

    def refresh(self, force: list[str] | None = None) -> list[str]:
        """Bring the index up to date with the files. Returns the note paths that changed (added, edited, removed).

        `force` lists notes to re-read even if their modification time and size look unchanged.
        """
        before = self._generation()
        on_disk = self.scan()  # the slow part runs outside the write lock
        with self._write():
            if self._generation() != before:  # another process committed during the scan: its listing is newer
                on_disk = self.scan()
            self._catch_up()
            return self._apply(on_disk, set(force or []))

    def rebuild(self) -> None:
        """Re-index every file, in one transaction, so no other process ever sees a half-empty index."""
        on_disk = self.scan()
        with self._write():
            for table in ("files", "notes", "units", "links", *(t for t, _ in FTS_TABLES)):
                self.db.execute(f"DELETE FROM {table}")
            self.meta = {}
            self._parsed.clear()
            self._apply(on_disk, set(), wiped=True)

    def _apply(self, on_disk: dict[str, tuple[int, int, bool]], forced: set[str], wiped: bool = False) -> list[str]:
        known = {p: (m, s) for p, m, s in self.db.execute("SELECT path, mtime_ns, size FROM files").fetchall()}
        removed = [p for p in known if p not in on_disk]
        stale = [p for p, (m, s, _) in on_disk.items() if known.get(p) != (m, s) or p in forced]
        if not removed and not stale and not wiped:
            return []
        gen = self._generation() + 1
        added = [p for p in stale if p not in known]
        resolver = Resolver(on_disk)
        next_rowid = (_one(self.db, "SELECT coalesce(max(rowid), 0) FROM units") or (0,))[0] + 1
        changed: list[str] = []
        for p in removed:
            self._delete(p)
            self.db.execute("DELETE FROM files WHERE path = ?", (p,))
            if p.endswith(".md"):
                changed.append(p)
        for p in stale:
            mtime, size, is_note = on_disk[p]
            if is_note:
                try:
                    text = read_text(self.vault / p)
                except OSError:
                    continue  # keep the old files row, so the next refresh tries again
                note = parse_note(p, text)
                old = self.meta.get(p)
                if old is None or old.hash != note.hash or p in forced:
                    if old is not None:
                        self._delete(p)
                    next_rowid = self._insert(note, resolver, gen, next_rowid)
                    changed.append(p)
            self.db.execute("INSERT OR REPLACE INTO files VALUES (?,?,?,?)", (p, mtime, size, int(is_note)))
        if (added or removed) and not wiped:
            self._relink(resolver, added, removed)
        self.db.execute("INSERT OR REPLACE INTO meta VALUES ('generation', ?)", (str(gen),))
        self._seen = gen
        self._lookup = None
        return changed

    def _delete(self, path: str) -> None:
        rows = self.db.execute("SELECT rowid, kind FROM units WHERE path = ?", (path,)).fetchall()
        for table, _ in FTS_TABLES:
            self.db.executemany(f"DELETE FROM {table} WHERE rowid = ?", [(r,) for r, k in rows if k == table])
        for table, column in (("units", "path"), ("notes", "path"), ("links", "src")):
            self.db.execute(f"DELETE FROM {table} WHERE {column} = ?", (path,))
        self.meta.pop(path, None)

    def _insert(self, note: Note, resolver: Resolver, gen: int, rowid: int) -> int:
        """Index one note; returns the next free unit rowid."""
        db, path = self.db, note.path
        db.execute(
            "INSERT INTO notes VALUES (?,?,?,?,?,?,?,?)",
            (
                path,
                note.id,
                note.hash,
                note.tokens,
                json.dumps(note.fm, ensure_ascii=False),
                json.dumps(note.tags, ensure_ascii=False),
                note.text,
                gen,
            ),
        )
        self.meta[path] = NoteMeta(path, note.id, note.hash, note.tokens, note.fm, note.tags)
        title, aliases, marker = note.title, " ".join(note.prop_list("aliases")), self.schema.superseded_marker
        units: list[tuple] = []
        rows: dict[str, list[tuple]] = {t: [] for t, _ in FTS_TABLES}
        for i, b in enumerate(note.blocks):
            units.append((rowid, "bullet", path, i, int(marker in b.text.split("\n")[0]), b.start + 1))
            rows["bullet"].append((rowid, title, aliases, b.section, clean_block(b.text)))
            rowid += 1
        for i, s in enumerate(note.sections):
            body = note.slice(s.start, s.own_end)
            if body.strip():
                units.append((rowid, "section", path, i, 0, s.start + 1))
                rows["section"].append((rowid, title, aliases, s.heading, body))
                rowid += 1
        units.append((rowid, "note", path, 0, 0, 1))
        rows["note"].append(
            (rowid, title, aliases, note.prop("summary") or "", note.slice(note.body_start, len(note.lines)))
        )
        rowid += 1
        db.executemany("INSERT INTO units VALUES (?,?,?,?,?,?)", units)
        for table, values in rows.items():
            db.executemany(
                f"INSERT INTO {table}(rowid, title, aliases, {dict(FTS_TABLES)[table]}, body) VALUES (?,?,?,?,?)",
                values,
            )
        db.executemany(
            "INSERT INTO links VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    path,
                    n,
                    ln.line,
                    ln.start,
                    ln.end,
                    ln.kind,
                    int(ln.embed),
                    ln.target,
                    ln.heading,
                    ln.block,
                    ln.alias,
                    link_name(ln.target),
                    resolver.resolve(ln.target, path),
                )
                for n, ln in enumerate(note.link_refs)
            ],
        )
        return rowid

    def _relink(self, resolver: Resolver, added: list[str], removed: list[str]) -> None:
        """Re-resolve only the links a change of file set can affect: those whose target names an added or removed
        file, and those that pointed at a removed one."""
        names = sorted(_names_for(added + removed))
        candidates: dict[tuple[str, int], tuple[str, str | None]] = {}
        for chunk in _chunks(names):
            marks = ",".join("?" * len(chunk))
            for src, n, target, dest in self.db.execute(
                f"SELECT src, n, target, dest FROM links WHERE name IN ({marks})", chunk
            ).fetchall():
                candidates[(src, n)] = (target, dest)
        for chunk in _chunks(removed):
            marks = ",".join("?" * len(chunk))
            for src, n, target, dest in self.db.execute(
                f"SELECT src, n, target, dest FROM links WHERE dest IN ({marks})", chunk
            ).fetchall():
                candidates[(src, n)] = (target, dest)
        updates = [
            (new, src, n)
            for (src, n), (target, dest) in candidates.items()
            if (new := resolver.resolve(target, src)) != dest
        ]
        self.db.executemany("UPDATE links SET dest = ? WHERE src = ? AND n = ?", updates)

    # --- notes -------------------------------------------------------------------------------------------------
    def note(self, path: str) -> Note:
        """The parsed note, from the indexed text. The cache is keyed by the hash read from the database, so a parse
        always matches the rows read in the same snapshot."""
        row = _one(self.db, "SELECT hash FROM notes WHERE path = ?", (path,))
        if row is None:
            raise NoteNotFound(f"No note at '{path}'.")
        key = (path, row[0])
        if key in self._parsed:
            self._parsed.move_to_end(key)
            return self._parsed[key]
        text = _one(self.db, "SELECT text FROM notes WHERE path = ?", (path,))
        if text is None:
            raise NoteNotFound(f"No note at '{path}'.")
        note = parse_note(path, text[0])
        self._parsed[key] = note
        if len(self._parsed) > PARSE_CACHE:
            self._parsed.popitem(last=False)
        return note

    def text(self, path: str) -> str | None:
        row = _one(self.db, "SELECT text FROM notes WHERE path = ?", (path,))
        return row[0] if row else None

    def _tiers(self) -> dict[str, dict[str, list[str]]]:
        if self._lookup is None:
            tiers: dict[str, dict[str, list[str]]] = {"id": {}, "path": {}, "title": {}, "alias": {}}
            for m in self.meta.values():
                if m.id:
                    tiers["id"].setdefault(m.id.lower(), []).append(m.path)
                tiers["path"].setdefault(m.path.removesuffix(".md").lower(), []).append(m.path)
                tiers["title"].setdefault(m.title.lower(), []).append(m.path)
                for alias in dict.fromkeys(a.lower() for a in m.prop_list("aliases")):
                    tiers["alias"].setdefault(alias, []).append(m.path)
            self._lookup = tiers
        return self._lookup

    def resolve(self, ref: str) -> str:
        """A note `id`, vault path (with or without .md), title or alias -> its path. Earlier kinds win."""
        self.sync()
        key = ref.strip().replace("\\", "/").removesuffix(".md").lower()
        for tier in self._tiers().values():
            matches = tier.get(key, [])
            if len(matches) == 1:
                return matches[0]
            if matches:
                raise AmbiguousNote(ref, sorted(matches))
        raise NoteNotFound(f"No note matches '{ref}'. Try `prae search` to find it.")

    # --- links -------------------------------------------------------------------------------------------------
    def _link_rows(self, where: str, args: tuple) -> list[LinkRow]:
        return [
            LinkRow(src, line + 1, kind, bool(embed), target, heading, block, alias, dest, start, end)
            for src, line, kind, embed, target, heading, block, alias, dest, start, end in self.db.execute(
                "SELECT src, line, kind, embed, target, heading, block, alias, dest, start, end_ FROM links "
                f"WHERE {where} ORDER BY src, n",
                args,
            ).fetchall()
        ]

    def outlinks(self, path: str) -> list[LinkRow]:
        return self._link_rows("src = ?", (path,))

    def backlinks(self, path: str) -> list[LinkRow]:
        """Links from other notes that resolve to this one."""
        return self._link_rows("dest = ? AND src != ?", (path, path))

    def unresolved(self) -> list[LinkRow]:
        return self._link_rows("dest IS NULL", ())

    def all_links(self) -> list[LinkRow]:
        return self._link_rows("1", ())

    def file_paths(self) -> list[str]:
        """Every indexed vault file, notes and attachments."""
        return [r[0] for r in self.db.execute("SELECT path FROM files").fetchall()]

    def unlinked_mentions(self, path: str, limit: int = 50) -> list[tuple[str, int, str]]:
        """(source path, 1-based line, block text) for blocks in other notes that name this note's title or one of
        its aliases as a whole word outside a link, as Obsidian's "unlinked mentions". Reads the indexed block text;
        parses nothing."""
        self.sync()
        meta = self.meta[path]
        names = [n for n in dict.fromkeys([meta.title, *meta.prop_list("aliases")]) if n.strip()]
        found: dict[tuple[str, int], tuple[str, int, str]] = {}
        for name in names:
            words = " ".join(name.replace('"', " ").split())
            if not words:
                continue
            pattern = re.compile(r"(?<!\w)" + re.escape(name) + r"(?!\w)", re.IGNORECASE)
            rows = self.db.execute(
                "SELECT u.path, u.line, b.body FROM bullet b JOIN units u ON u.rowid = b.rowid "
                "WHERE bullet MATCH ? AND u.path != ? ORDER BY u.path, u.line",
                (f'body : "{words}"', path),
            ).fetchall()
            for src, line, body in rows:
                if (src, line) not in found and pattern.search(mask_links(body)):
                    found[(src, line)] = (src, line, body)
                    if len(found) >= limit:
                        return sorted(found.values())
        return sorted(found.values())

    def _edges(self, frontier: list[str], outbound: bool) -> list[tuple[str, str | None, str]]:
        """(from, to, target) for every link leaving (outbound) or reaching (inbound) the frontier, batched."""
        out: list[tuple[str, str | None, str]] = []
        for chunk in _chunks(frontier):
            marks = ",".join("?" * len(chunk))
            if outbound:
                sql = f"SELECT src, dest, target FROM links WHERE src IN ({marks}) ORDER BY src, n"
                out += [(s, d, t) for s, d, t in self.db.execute(sql, chunk).fetchall()]
            else:
                sql = f"SELECT dest, src, target FROM links WHERE dest IN ({marks}) AND src != dest ORDER BY src, n"
                out += [(d, s, t) for d, s, t in self.db.execute(sql, chunk).fetchall()]
        return out

    def neighbors(
        self, path: str, hops: int = 1, inbound: bool = True, outbound: bool = True, limit: int | None = 50
    ) -> list[dict]:
        """Notes within `hops` links of this one, nearest first, at most `limit` of them. `direction` says how the
        note was first reached (`out`, `in`, or `both` when one hop away in both directions). Unresolved targets of
        the note itself appear with `path` None."""
        self.sync()
        found: dict[str, dict] = {}
        unresolved: list[dict] = []
        seen = {path}
        frontier = [path]
        for depth in range(1, hops + 1):
            nxt: list[str] = []
            for direction, wanted in (("out", outbound), ("in", inbound)):
                if not wanted:
                    continue
                for _, other, target in self._edges(frontier, direction == "out"):
                    if other is None:
                        if depth == 1 and all(u["target"] != target for u in unresolved):
                            unresolved.append({"path": None, "target": target, "hops": 1, "direction": "out"})
                        continue
                    if other not in self.meta:
                        continue  # an attachment
                    item = found.get(other)
                    if item is not None:
                        if depth == 1 and item["hops"] == 1 and item["direction"] != direction:
                            item["direction"] = "both"
                        continue
                    if other in seen:
                        continue
                    seen.add(other)
                    nxt.append(other)
                    m = self.meta[other]
                    found[other] = {
                        "path": other,
                        "title": m.title,
                        "type": m.prop("type"),
                        "status": m.prop("status"),
                        "summary": m.prop("summary"),
                        "hops": depth,
                        "direction": direction,
                        "tokens": m.tokens,
                    }
            frontier = nxt
        items = [*found.values(), *unresolved]
        items.sort(key=lambda i: i["hops"])
        return items if limit is None else items[:limit]

    def stats(self) -> dict:
        def count(sql: str) -> int:
            row = _one(self.db, sql)
            return int(row[0]) if row else 0

        self.sync()
        return {
            "notes": len(self.meta),
            "files": count("SELECT count(*) FROM files"),
            "bullets": count("SELECT count(*) FROM units WHERE kind = 'bullet'"),
            "links": count("SELECT count(*) FROM links"),
            "unresolved": count("SELECT count(*) FROM links WHERE dest IS NULL"),
            "tokens": sum(m.tokens for m in self.meta.values()),
        }


def open_index(vault: Path, schema: Schema, persistent: bool = True) -> VaultIndex:
    """Open and refresh the vault's index. Falls back to an in-memory index if the file can't be used."""
    try:
        index = VaultIndex(vault, schema, None if persistent else ":memory:")
    except (OSError, sqlite3.Error):
        index = VaultIndex(vault, schema, ":memory:")
    index.refresh()
    return index
