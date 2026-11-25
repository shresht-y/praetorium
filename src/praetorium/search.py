"""Ranked search over the index with SQLite FTS5 (BM25), at bullet, section or note granularity.

1. Candidates come from FTS5: every unit containing at least one of the query's positive words or phrases, best
   BM25 score first.
2. Each candidate is checked against the rest of the query in order: note filters, the default status and
   superseded rules, then words that must or mustn't appear (FTS5 membership, so stemming matches ranking), then
   regexes and line/block/section scopes on the unit's text.
3. Results stop at `limit`, then `budget` trims them by token cost.

A query without words (only filters, scopes or regexes) has no ranking: note-filter queries list notes newest
first, and the others scan every unit of the matching notes in note order.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from dataclasses import dataclass

from praetorium.history import History
from praetorium.index import NoteMeta, VaultIndex
from praetorium.parse import Note, estimate_tokens
from praetorium.query import Query, Term, Unit, agent_filters

UNITS = ("bullet", "section", "note")
# BM25 column weights. Each table's columns: path, idx, superseded (unindexed), title, aliases, <third>, body.
# The third column is the heading for bullets and sections, and the summary for notes. The note's own title and
# aliases give every chunk its context (as in contextual retrieval), but the chunk's own words decide most.
WEIGHTS = {
    "bullet": (0, 0, 0, 3.0, 2.0, 2.0, 1.0),
    "section": (0, 0, 0, 3.0, 2.0, 3.0, 1.0),
    "note": (0, 0, 0, 10.0, 6.0, 4.0, 1.0),
}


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


def search(
    index: VaultIndex,
    query: Query,
    *,
    unit: str = "bullet",
    limit: int = 8,
    budget: int | None = None,
    include_all: bool = False,
) -> list[Hit]:
    if unit not in UNITS:
        raise ValueError(f"unit must be one of {', '.join(UNITS)}")
    active = index.schema.active_statuses
    status_free = include_all or query.filters_status()

    def note_ok(m: NoteMeta) -> bool:
        return status_free or (m.prop("status") or "active") in active

    wanted = agent_filters(query)
    if wanted:
        try:
            with History(index.vault) as history:
                for f in wanted:
                    f.paths = frozenset(history.notes_touched_by(f.value))
        except (OSError, sqlite3.Error):
            for f in wanted:
                f.paths = frozenset()

    if query.is_note_level:
        notes = [m for m in index.meta.values() if note_ok(m) and query.accepts_note(m)]
        notes.sort(key=lambda m: (m.prop("updated") or "", m.path), reverse=True)
        listed = [Hit("note", index.note(m.path), "", m.prop("summary") or "", 0.0, 1) for m in notes[:limit]]
        return fit(listed, limit, budget)

    members: dict[str, set[tuple[str, int]]] = {}

    def has_term(path: str, idx: int):
        def check(term: Term) -> bool:
            if term.text not in members:
                rows = index.db.execute(f"SELECT path, idx FROM {unit} WHERE {unit} MATCH ?", (term.fts(),))
                members[term.text] = set(rows)
            return (path, idx) in members[term.text]

        return check

    hits: list[Hit] = []
    for path, idx, superseded, score in _candidates(index, query, unit):
        meta = index.meta.get(path)
        if meta is None or not note_ok(meta) or (superseded and not include_all):
            continue

        def unit_text(path: str = path, idx: int = idx) -> Unit:  # built only if a regex or scope needs it
            return _unit(index.note(path), unit, idx)

        if not query.accepts(meta, unit_text, has_term(path, idx)):
            continue
        hits.append(_hit(index.note(path), unit, idx, score))
        if len(hits) >= limit:
            break
    return fit(hits, limit, budget)


def _candidates(index: VaultIndex, query: Query, unit: str) -> Iterator[tuple[str, int, int, float]]:
    expr = query.fts()
    if expr is not None:
        weights = ", ".join(str(w) for w in WEIGHTS[unit])
        yield from (
            (p, i, s, -score)
            for p, i, s, score in index.db.execute(
                f"SELECT path, idx, superseded, bm25({unit}, {weights}) AS score FROM {unit} WHERE {unit} MATCH ? "
                "ORDER BY score",
                (expr,),
            )
        )
        return
    order = sorted(index.meta.values(), key=lambda m: (m.prop("updated") or "", m.path), reverse=True)
    for m in order:
        yield from (
            (m.path, i, s, 0.0)
            for i, s in index.db.execute(f"SELECT idx, superseded FROM {unit} WHERE path = ? ORDER BY idx", (m.path,))
        )


def _unit(note: Note, unit: str, idx: int) -> Unit:
    if unit == "bullet":
        b = note.blocks[idx]
        sec = note.section_at(b.start)
        return Unit(b.text, b.text.split("\n"), [b.text], [note.slice(sec.start, sec.own_end)])
    if unit == "section":
        s = note.sections[idx]
        text = note.slice(s.start, s.own_end)
        blocks = [b.text for b in note.blocks if s.start <= b.start < s.own_end]
        return Unit(text, text.splitlines(), blocks, [text])
    text = note.slice(note.body_start, len(note.lines))
    sections = [note.slice(s.start, s.own_end) for s in note.sections]
    return Unit(text, text.splitlines(), [b.text for b in note.blocks], sections)


def _hit(note: Note, unit: str, idx: int, score: float) -> Hit:
    if unit == "bullet":
        b = note.blocks[idx]
        return Hit(unit, note, b.section, b.text, score, b.start + 1, b.block_id)
    if unit == "section":
        s = note.sections[idx]
        return Hit(unit, note, s.heading, note.slice(s.start, s.own_end).rstrip(), score, s.start + 1)
    return Hit(unit, note, "", note.prop("summary") or "", score, 1)


def fit(hits: list[Hit], limit: int, budget: int | None) -> list[Hit]:
    hits = hits[:limit]
    if budget is None:
        return hits
    kept: list[Hit] = []
    used = 0
    for h in hits:
        if kept and used + h.tokens > budget:
            break
        kept.append(h)
        used += h.tokens
    return kept
