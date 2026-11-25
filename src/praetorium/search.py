"""Ranked search over a vault with SQLite FTS5 (BM25), at bullet, section or note granularity.

Phase 1 builds the index in memory on every call; at a few hundred notes that takes well under a second.
The engine (Phase 2) keeps the same tables on disk and updates them as files change.
"""

from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass

from praetorium.parse import BLOCK_ID, Note, estimate_tokens
from praetorium.query import Query
from praetorium.schema import Schema

UNITS = ("bullet", "section", "note")
# BM25 column weights. Each table's columns: path, idx, superseded (unindexed), title, aliases, <third>, body.
# The third column is the heading for bullets and sections, and the summary for notes. The note's own title and
# aliases give every chunk its context (as in contextual retrieval), but the chunk's own words decide most.
WEIGHTS = {
    "bullet": (0, 0, 0, 3.0, 2.0, 2.0, 1.0),
    "section": (0, 0, 0, 3.0, 2.0, 3.0, 1.0),
    "note": (0, 0, 0, 10.0, 6.0, 4.0, 1.0),
}
LIST_MARKER = re.compile(r"^([-*+]|\d+[.)])\s+")


@dataclass
class Hit:
    unit: str
    note: Note
    section: str
    text: str
    score: float
    line: int  # 1-based line in the file
    block_id: str | None = None

    @property
    def tokens(self) -> int:
        return estimate_tokens(self.text)


def _clean(text: str) -> str:
    return BLOCK_ID.sub("", LIST_MARKER.sub("", text))


class Index:
    def __init__(self, notes: list[Note], schema: Schema):
        self.schema = schema
        self.notes = {n.path: n for n in notes}
        self.db = sqlite3.connect(":memory:")
        cols = "path UNINDEXED, idx UNINDEXED, superseded UNINDEXED, title, aliases, {third}, body"
        for unit, third in (("bullet", "heading"), ("section", "heading"), ("note", "summary")):
            self.db.execute(f"CREATE VIRTUAL TABLE {unit} USING fts5({cols.format(third=third)}, "
                            "tokenize='porter unicode61')")
        self.db.execute("CREATE TEMP TABLE allowed(path TEXT PRIMARY KEY)")
        marker = schema.superseded_marker
        for note in notes:
            title, aliases = note.title, " ".join(note.prop_list("aliases"))
            for i, b in enumerate(note.blocks):
                self.db.execute("INSERT INTO bullet VALUES (?,?,?,?,?,?,?)",
                                (note.path, i, int(marker in b.text.split("\n")[0]), title, aliases, b.section,
                                 _clean(b.text)))
            for i, s in enumerate(note.sections):
                body = note.slice(s.start, s.own_end)
                if body.strip():
                    self.db.execute("INSERT INTO section VALUES (?,?,0,?,?,?,?)",
                                    (note.path, i, title, aliases, s.heading, body))
            self.db.execute("INSERT INTO note VALUES (?,0,0,?,?,?,?)",
                            (note.path, title, aliases, note.prop("summary") or "", note.slice(note.body_start,
                                                                                                len(note.lines))))

    def _allow(self, query: Query, include_all: bool) -> list[Note]:
        active = self.schema.active_statuses
        allowed = [n for n in self.notes.values() if query.accepts(n) and (
            include_all or query.filters_status() or (n.prop("status") or "active") in active)]
        self.db.execute("DELETE FROM allowed")
        self.db.executemany("INSERT INTO allowed VALUES (?)", [(n.path,) for n in allowed])
        return allowed

    def search(self, query: Query, unit: str = "bullet", limit: int = 8, budget: int | None = None,
               include_all: bool = False) -> list[Hit]:
        if unit not in UNITS:
            raise ValueError(f"unit must be one of {', '.join(UNITS)}")
        allowed = self._allow(query, include_all)
        expr = query.fts()
        if expr is None:  # filters only: list the matching notes, newest first
            allowed.sort(key=lambda n: (n.prop("updated") or "", n.path), reverse=True)
            hits = [Hit("note", n, "", n.prop("summary") or "", 0.0, 1) for n in allowed]
            return _fit(hits, limit, budget)
        weights = ", ".join(str(w) for w in WEIGHTS[unit])
        rows = self.db.execute(
            f"SELECT path, idx, bm25({unit}, {weights}) AS s FROM {unit} "
            f"WHERE {unit} MATCH ? AND path IN (SELECT path FROM allowed) AND (? OR superseded = 0) "
            f"ORDER BY s LIMIT ?", (expr, int(include_all), limit)).fetchall()
        return _fit([self._hit(unit, path, idx, -s) for path, idx, s in rows], limit, budget)

    def _hit(self, unit: str, path: str, idx: int, score: float) -> Hit:
        note = self.notes[path]
        if unit == "bullet":
            b = note.blocks[idx]
            return Hit(unit, note, b.section, b.text, score, b.start + 1, b.block_id)
        if unit == "section":
            s = note.sections[idx]
            return Hit(unit, note, s.heading, note.slice(s.start, s.own_end).rstrip(), score, s.start + 1)
        return Hit(unit, note, "", note.prop("summary") or "", score, 1)


def _fit(hits: list[Hit], limit: int, budget: int | None) -> list[Hit]:
    hits = hits[:limit]
    if budget is None:
        return hits
    kept, used = [], 0
    for h in hits:
        if kept and used + h.tokens > budget:
            break
        kept.append(h)
        used += h.tokens
    return kept
