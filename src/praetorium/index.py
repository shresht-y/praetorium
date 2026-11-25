"""The metadata cache and search index: one SQLite file at `<vault>/.praetorium/index.db`.

The index is disposable: it is rebuilt from the markdown files whenever it is missing, from an older layout, or
damaged. `refresh()` brings it up to date by comparing each file's modification time and size with what was indexed,
so only changed notes are parsed again. The engine calls it on a timer; the CLI calls it before each command.

Tables:
- `files`: every vault file (notes and attachments) with its modification time and size;
- `notes`: one row per note, with its frontmatter as JSON and its full text, so results never re-read the file;
- `links`: every link with its position and the path it resolves to (`dest`, NULL when unresolved);
- FTS5 tables `bullet`, `section` and `note` for ranked search (see search.py).
"""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path

from praetorium.links import Resolver
from praetorium.parse import BLOCK_ID, LIST_ITEM, Note, Props, mask_links, parse_note
from praetorium.schema import Schema
from praetorium.vault import AmbiguousNote, NoteNotFound, read_text

LAYOUT = "2"  # bump when the tables change; an index with another layout is rebuilt
PARSE_CACHE = 256

TABLES = """
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE files(path TEXT PRIMARY KEY, mtime_ns INTEGER, size INTEGER, is_note INTEGER);
CREATE TABLE notes(path TEXT PRIMARY KEY, id TEXT, hash TEXT, tokens INTEGER, fm TEXT, tags TEXT, text TEXT);
CREATE INDEX notes_id ON notes(id);
CREATE TABLE links(src TEXT, n INTEGER, line INTEGER, start INTEGER, end_ INTEGER, kind TEXT, embed INTEGER,
                   target TEXT, heading TEXT, block TEXT, alias TEXT, dest TEXT, PRIMARY KEY(src, n));
CREATE INDEX links_dest ON links(dest);
"""
FTS_COLUMNS = "path UNINDEXED, idx UNINDEXED, superseded UNINDEXED, title, aliases, {third}, body"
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


def clean_block(text: str) -> str:
    """Block text for the index: no list marker, no block ID."""
    return BLOCK_ID.sub("", LIST_ITEM.sub("", text))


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
        self._load_meta()

    # --- setup -------------------------------------------------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        """Open the index, creating its tables, or rebuilding them when they come from another layout. Tables are
        dropped in place rather than deleting the file, which Windows refuses while another process has it open.
        Only a file SQLite can't read at all is deleted; if that fails too, the OSError reaches open_index."""
        db: sqlite3.Connection | None = None
        try:
            db = self._open(self.db_path)
            names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}
            layout = _one(db, "SELECT value FROM meta WHERE key = 'layout'") if "meta" in names else None
        except sqlite3.DatabaseError:
            if db is not None:
                db.close()
            for suffix in ("", "-wal", "-shm"):
                with contextlib.suppress(FileNotFoundError):
                    os.remove(self.db_path + suffix)
            db, names, layout = self._open(self.db_path), set(), None
        if layout == (LAYOUT,):
            return db
        db.execute("BEGIN IMMEDIATE")
        try:
            for name in sorted(names, key=lambda n: n not in {t for t, _ in FTS_TABLES}):
                db.execute(f'DROP TABLE IF EXISTS "{name}"')  # FTS tables first: they drop their shadow tables
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.executescript(TABLES)
        for table, third in FTS_TABLES:
            db.execute(
                f"CREATE VIRTUAL TABLE {table} USING fts5({FTS_COLUMNS.format(third=third)}, "
                "tokenize='porter unicode61')"
            )
        db.execute("INSERT INTO meta VALUES ('layout', ?)", (LAYOUT,))
        return db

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

    def _load_meta(self) -> None:
        self.meta = {}
        self._seen_generation = self._generation()
        for path, nid, h, tokens, fm, tags in self.db.execute("SELECT path, id, hash, tokens, fm, tags FROM notes"):
            self.meta[path] = NoteMeta(path, nid, h, tokens, json.loads(fm), json.loads(tags))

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

    # --- refresh -----------------------------------------------------------------------------------------------
    def scan(self) -> dict[str, tuple[int, int, bool]]:
        """Every vault file outside the skipped folders: path -> (mtime_ns, size, is_note)."""
        skip = self.schema.skip_dirs
        found: dict[str, tuple[int, int, bool]] = {}
        for root, dirs, files in os.walk(self.vault):
            dirs[:] = sorted(d for d in dirs if d not in skip and not d.startswith("."))
            rel_root = Path(root).relative_to(self.vault).as_posix()
            for name in files:
                if name.startswith("."):
                    continue
                full = os.path.join(root, name)
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                rel = name if rel_root == "." else f"{rel_root}/{name}"
                found[rel] = (st.st_mtime_ns, st.st_size, name.endswith(".md"))
        return found

    def _generation(self) -> int:
        row = _one(self.db, "SELECT value FROM meta WHERE key = 'generation'")
        return int(row[0]) if row else 0

    def refresh(self, force: list[str] | None = None) -> list[str]:
        """Bring the index up to date with the files. Returns the note paths that changed (added, edited, removed).

        `force` lists notes to re-read even if their modification time and size look unchanged. Several processes
        may share one index file: each commit bumps a generation number, and a process that sees a newer one
        reloads its in-memory note records first.
        """
        on_disk = self.scan()
        forced = set(force or [])
        self.db.execute("BEGIN IMMEDIATE")
        try:
            if self._generation() != self._seen_generation:
                self._load_meta()
            known = {p: (m, s) for p, m, s in self.db.execute("SELECT path, mtime_ns, size FROM files")}
            removed = [p for p in known if p not in on_disk]
            stale = [p for p, (m, s, _) in on_disk.items() if known.get(p) != (m, s) or p in forced]
            if not removed and not stale:
                self.db.execute("COMMIT")
                return []
            paths_changed = bool(removed) or any(p not in known for p in stale)
            resolver = Resolver(on_disk)
            changed: list[str] = []
            for p in removed:
                self._delete(p)
                self.db.execute("DELETE FROM files WHERE path = ?", (p,))
                if p.endswith(".md"):
                    changed.append(p)
            for p in stale:
                mtime, size, is_note = on_disk[p]
                self.db.execute("INSERT OR REPLACE INTO files VALUES (?,?,?,?)", (p, mtime, size, int(is_note)))
                if not is_note:
                    continue
                try:
                    text = read_text(self.vault / p)
                except OSError:
                    continue
                note = parse_note(p, text)
                old = self.meta.get(p)
                if old is not None and old.hash == note.hash and p not in forced:
                    continue
                self._delete(p)
                self._insert(note, resolver)
                changed.append(p)
            if paths_changed:
                self._relink(resolver)
            self._seen_generation = self._generation() + 1
            self.db.execute("INSERT OR REPLACE INTO meta VALUES ('generation', ?)", (str(self._seen_generation),))
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            self._load_meta()
            raise
        return changed

    def _delete(self, path: str) -> None:
        for table in ("notes", "bullet", "section", "note"):
            self.db.execute(f"DELETE FROM {table} WHERE path = ?", (path,))
        self.db.execute("DELETE FROM links WHERE src = ?", (path,))
        self.meta.pop(path, None)

    def _insert(self, note: Note, resolver: Resolver) -> None:
        db, path = self.db, note.path
        db.execute(
            "INSERT INTO notes VALUES (?,?,?,?,?,?,?)",
            (
                path,
                note.id,
                note.hash,
                note.tokens,
                json.dumps(note.fm, ensure_ascii=False),
                json.dumps(note.tags, ensure_ascii=False),
                note.text,
            ),
        )
        self.meta[path] = NoteMeta(path, note.id, note.hash, note.tokens, note.fm, note.tags)
        title, aliases, marker = note.title, " ".join(note.prop_list("aliases")), self.schema.superseded_marker
        db.executemany(
            "INSERT INTO bullet VALUES (?,?,?,?,?,?,?)",
            [
                (path, i, int(marker in b.text.split("\n")[0]), title, aliases, b.section, clean_block(b.text))
                for i, b in enumerate(note.blocks)
            ],
        )
        db.executemany(
            "INSERT INTO section VALUES (?,?,0,?,?,?,?)",
            [
                (path, i, title, aliases, s.heading, note.slice(s.start, s.own_end))
                for i, s in enumerate(note.sections)
                if note.slice(s.start, s.own_end).strip()
            ],
        )
        db.execute(
            "INSERT INTO note VALUES (?,0,0,?,?,?,?)",
            (path, title, aliases, note.prop("summary") or "", note.slice(note.body_start, len(note.lines))),
        )
        db.executemany(
            "INSERT INTO links VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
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
                    resolver.resolve(ln.target, path),
                )
                for n, ln in enumerate(note.link_refs)
            ],
        )

    def _relink(self, resolver: Resolver) -> None:
        rows = self.db.execute("SELECT src, n, target, dest FROM links").fetchall()
        updates = [(new, src, n) for src, n, target, dest in rows if (new := resolver.resolve(target, src)) != dest]
        self.db.executemany("UPDATE links SET dest = ? WHERE src = ? AND n = ?", updates)

    def rebuild(self) -> None:
        self.db.execute("BEGIN IMMEDIATE")
        for table in ("files", "notes", "links", "bullet", "section", "note"):
            self.db.execute(f"DELETE FROM {table}")
        self.db.execute("COMMIT")
        self.meta = {}
        self._parsed.clear()
        self.refresh()

    # --- notes -------------------------------------------------------------------------------------------------
    def note(self, path: str) -> Note:
        """The parsed note, from the indexed text (cached by content hash)."""
        meta = self.meta.get(path)
        if meta is None:
            raise NoteNotFound(f"No note at '{path}'.")
        key = (path, meta.hash)
        if key in self._parsed:
            self._parsed.move_to_end(key)
            return self._parsed[key]
        row = _one(self.db, "SELECT text FROM notes WHERE path = ?", (path,))
        if row is None:  # removed by another process since this one last refreshed
            raise NoteNotFound(f"No note at '{path}'.")
        note = parse_note(path, row[0])
        self._parsed[key] = note
        if len(self._parsed) > PARSE_CACHE:
            self._parsed.popitem(last=False)
        return note

    def resolve(self, ref: str) -> str:
        """A note `id`, vault path (with or without .md), title or alias -> its path. Earlier kinds win."""
        key = ref.strip().replace("\\", "/").removesuffix(".md").lower()
        metas = self.meta.values()
        tiers = [
            [m for m in metas if m.id and m.id.lower() == key],
            [m for m in metas if m.path.removesuffix(".md").lower() == key],
            [m for m in metas if m.title.lower() == key],
            [m for m in metas if key in (a.lower() for a in m.prop_list("aliases"))],
        ]
        for matches in tiers:
            if len(matches) == 1:
                return matches[0].path
            if matches:
                raise AmbiguousNote(ref, sorted(m.path for m in matches))
        raise NoteNotFound(f"No note matches '{ref}'. Try `prae search` to find it.")

    # --- links -------------------------------------------------------------------------------------------------
    def _link_rows(self, where: str, args: tuple) -> list[LinkRow]:
        return [
            LinkRow(src, line + 1, kind, bool(embed), target, heading, block, alias, dest, start, end)
            for src, line, kind, embed, target, heading, block, alias, dest, start, end in self.db.execute(
                "SELECT src, line, kind, embed, target, heading, block, alias, dest, start, end_ FROM links "
                f"WHERE {where} ORDER BY src, n",
                args,
            )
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
        its aliases outside a link, as Obsidian's "unlinked mentions"."""
        meta = self.meta[path]
        names = [n for n in dict.fromkeys([meta.title, *meta.prop_list("aliases")]) if n.strip()]
        found: dict[tuple[str, int], tuple[str, int, str]] = {}
        for name in names:
            words = " ".join(w for w in name.replace('"', " ").split())
            if not words:
                continue
            rows = self.db.execute(
                "SELECT path, idx FROM bullet WHERE bullet MATCH ? AND path != ?", (f'body : "{words}"', path)
            ).fetchall()
            low = name.lower()
            for src, idx in rows:
                block = self.note(src).blocks[idx]
                if low in mask_links(block.text).lower() and (src, idx) not in found:
                    found[(src, idx)] = (src, block.start + 1, block.text)
                if len(found) >= limit:
                    break
        return sorted(found.values())

    def neighbors(self, path: str, hops: int = 1, inbound: bool = True, outbound: bool = True) -> list[dict]:
        """Notes within `hops` links of this one, nearest first. Unresolved targets appear with `path` None."""
        seen = {path: 0}
        frontier = [path]
        out: list[dict] = []
        unresolved: set[str] = set()
        for depth in range(1, hops + 1):
            nxt: list[str] = []
            for p in frontier:
                edges: list[tuple[str | None, str, str]] = []
                if outbound:
                    edges += [(ln.dest, "out", ln.target) for ln in self.outlinks(p)]
                if inbound:
                    edges += [(ln.src, "in", "") for ln in self.backlinks(p)]
                for dest, direction, target in edges:
                    if dest is None:
                        if depth == 1 and target not in unresolved:
                            unresolved.add(target)
                            out.append({"path": None, "target": target, "hops": 1, "direction": "out"})
                        continue
                    if dest not in self.meta:
                        continue  # an attachment
                    if dest in seen:
                        if seen[dest] == depth:
                            for item in out:
                                if item["path"] == dest and item["direction"] != direction:
                                    item["direction"] = "both"
                        continue
                    seen[dest] = depth
                    nxt.append(dest)
                    m = self.meta[dest]
                    out.append(
                        {
                            "path": dest,
                            "title": m.title,
                            "type": m.prop("type"),
                            "status": m.prop("status"),
                            "summary": m.prop("summary"),
                            "hops": depth,
                            "direction": direction,
                            "tokens": m.tokens,
                        }
                    )
            frontier = nxt
        return out

    def stats(self) -> dict:
        def count(sql: str) -> int:
            row = _one(self.db, sql)
            return int(row[0]) if row else 0

        return {
            "notes": len(self.meta),
            "files": count("SELECT count(*) FROM files"),
            "bullets": count("SELECT count(*) FROM bullet"),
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
