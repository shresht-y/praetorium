"""Ranked search over the index with SQLite FTS5 (BM25), at bullet, section or note granularity.

1. The query becomes a plan (`Query.plan`): an FTS5 expression that enforces every word-only part of it. Soft
   words are OR-ed for ranking; words in groups, ORs and exclusions are AND-ed and NOT-ed in.
2. Note filters and the default status rule decide which notes are allowed before any ranking, so a selective
   filter never makes FTS5 score units it will throw away.
3. Candidates come from FTS5, best BM25 score first, read in pages. Each is checked against what the expression
   couldn't express (filters mixed with words, regexes, line/block/section scopes) until `limit` pass.
4. `budget` then trims the results by token cost.

A query without a positive word part has no ranking: note-filter queries list notes newest first, and the others
scan the units of the allowed notes, newest note first, skipping notes whose text can't match a top-level regex
or scope before parsing them. Everything is read from one snapshot of the index.

`recall` answers a different question: which bullets, if any, to attach to a message someone typed (the
per-message recall hook). The message is plain words, never query grammar; chat words are dropped; only list items
of allowed note types count; and a bullet must clear the vault's `[recall]` rule, or nothing is attached.
"""

from __future__ import annotations

import math
import re
import sqlite3
from collections.abc import Callable, Generator, Iterator
from dataclasses import dataclass

from praetorium.history import History
from praetorium.index import NoteMeta, VaultIndex
from praetorium.parse import Note, estimate_tokens
from praetorium.query import Plan, Query, Term, Unit, agent_filters, parse_query
from praetorium.schema import RecallRule

UNITS = ("bullet", "section", "note")
# BM25 column weights. Each FTS table's columns: title, aliases, <third>, body. The third column is the heading for
# bullets and sections, and the summary for notes. The note's own title and aliases give every chunk its context
# (as in contextual retrieval), but the chunk's own words decide most.
WEIGHTS = {
    "bullet": (3.0, 2.0, 2.0, 1.0),
    "section": (3.0, 2.0, 3.0, 1.0),
    "note": (10.0, 6.0, 4.0, 1.0),
}
PAGE = 200  # candidate rows fetched at a time

# Recall: a message's words. Stop words are function words plus the words of asking for coding help ("fix",
# "write", "file"), which say nothing about which bullet fits. Taken from the recall hook this replaces.
WORD = re.compile(r"[a-z0-9][a-z0-9_.+#-]*[a-z0-9+#]|[a-z0-9]")
STOP_WORDS = """
a about above after again against all also am an and any are as at be because been before being below between both
but by can could did do does doing down during each few for from further had has have having he her here hers him
his how i if in into is it its itself just let lets like me more most my no nor not now of off on once only or other
our out over own same she should so some such than that the their them then there these they this those through to
too under until up us very was we were what when where which while who whom why will with would you your yours yes
ok okay please thanks want need make get got use using used see look one two cant don't im i'm it's that's there's
what's let's go going think know tell show give take work working way thing things something anything really still
even new write add fix create update change remove rename function variable file files code button page explain
decide decides clearer better help start stop run done isn aren wasn doesn didn don won wont shouldn couldn wouldn
try trying summarize summary changes nothing
"""
STOP = frozenset(STOP_WORDS.split())
MAX_MESSAGE = 4000  # characters of a message that count
CANDIDATES = 60  # BM25 candidates examined per message, at most


@dataclass
class Hit:
    unit: str
    note: Note
    section: str
    text: str
    score: float
    line: int  # 1-based line in the file
    block_id: str | None = None
    strength: float | None = None  # recall only: how much of the message's information the bullet holds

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
    _bind_agents(index, query)
    with index.snapshot():
        allowed = _allowed(index, query, include_all)
        if query.is_note_level:
            notes = sorted(allowed, key=lambda m: (m.prop("updated") or "", m.path), reverse=True)
            listed = [Hit("note", index.note(m.path), "", m.prop("summary") or "", 0.0, 1) for m in notes[:limit]]
            return fit(listed, limit, budget)
        plan = query.plan()
        hits: list[Hit] = []
        for rowid, path, idx, score in _candidates(index, query, plan, unit=unit, allowed=allowed, all_=include_all):
            meta = index.meta[path]

            def unit_text(path: str = path, idx: int = idx) -> Unit:  # built only if a regex or scope needs it
                return _unit(index.note(path), unit, idx)

            if not query.accepts(meta, unit_text, _has_term(index, unit, rowid), plan):
                continue
            hits.append(_hit(index.note(path), unit, idx, score))
            if len(hits) >= limit:
                break
        return fit(hits, limit, budget)


def message_words(message: str) -> list[str]:
    """A message's search words: lower-case, each once, in order, without stop words and one-letter words."""
    words: list[str] = []
    for w in WORD.findall(message[:MAX_MESSAGE].lower()):
        if len(w) > 1 and w not in STOP and w not in words:
            words.append(w)
    return words


def recall(index: VaultIndex, message: str, rule: RecallRule, *, limit: int | None = None) -> list[Hit]:
    """The bullets to attach to a message, best first, or none.

    Candidates come from BM25 over the message's words, from active notes outside `rule.skip_types`, skipping
    superseded bullets and paragraphs. A candidate is attached when its own text holds at least `min_words` of the
    words and their strength (summed IDF over ln(1 + bullets), so it means the same in any vault size) reaches
    `min_strength`; runners-up also need `relative` of the best one's score.
    """
    words = message_words(message)
    if not words:
        return []
    skip = " ".join(f"-type:{t}" for t in rule.skip_types)
    query = parse_query(" ".join(f'"{w}"' for w in words) + (f" {skip}" if skip else ""))
    terms = list({t.text.lower(): t for t in query.soft}.values())  # two spellings can make one FTS phrase
    if not terms:
        return []
    want = limit or rule.limit
    hits: list[Hit] = []
    with index.snapshot():
        n = index.db.execute("SELECT count(*) FROM units WHERE kind = 'bullet'").fetchall()[0][0]
        scale = math.log(1 + n)
        idf = {t.text: _idf(index, t, n) for t in terms}
        best: float | None = None
        candidates = _candidates(
            index, query, query.plan(), unit="bullet", allowed=_allowed(index, query, False), all_=False
        )
        try:
            for seen, (rowid, path, idx, score) in enumerate(candidates):
                if seen >= CANDIDATES or (best is not None and score < rule.relative * best):
                    break
                note = index.note(path)
                if note.blocks[idx].kind != "bullet":
                    continue
                has = _has_term(index, "bullet", rowid)
                matched = [t for t in terms if has(t)]
                strength = sum(idf[t.text] for t in matched) / scale
                if len(matched) < rule.min_words or strength < rule.min_strength:
                    continue
                best = score if best is None else best
                hit = _hit(note, "bullet", idx, score)
                hit.strength = strength
                hits.append(hit)
                if len(hits) >= want:
                    break
        finally:
            candidates.close()
    return hits


def _idf(index: VaultIndex, term: Term, n: int) -> float:
    """BM25's IDF for a word over the bullets' own text."""
    rows = index.db.execute("SELECT count(*) FROM bullet WHERE bullet MATCH ?", (f"body : {term.fts()}",)).fetchall()
    df = rows[0][0]
    return math.log(1 + (n - df + 0.5) / (df + 0.5))


def _bind_agents(index: VaultIndex, query: Query) -> None:
    wanted = agent_filters(query)
    if not wanted:
        return
    try:
        with History(index.vault) as history:
            for f in wanted:
                f.paths = frozenset(history.notes_touched_by(f.value))
    except (OSError, sqlite3.Error):
        for f in wanted:
            f.paths = frozenset()


def _allowed(index: VaultIndex, query: Query, include_all: bool) -> list[NoteMeta]:
    """Notes that pass the status rule and the query's top-level note filters."""
    status_free = include_all or query.filters_status()
    active = index.schema.active_statuses
    filters = query.note_filters()
    return [
        m
        for m in index.meta.values()
        if (status_free or (m.prop("status") or "active") in active) and query.accepts_filters(m, filters)
    ]


def _restrict(index: VaultIndex, allowed: list[NoteMeta]) -> str:
    """SQL that limits units to the allowed notes; empty when every note is allowed."""
    if len(allowed) == len(index.meta):
        return ""
    index.db.execute("CREATE TEMP TABLE IF NOT EXISTS allowed(path TEXT PRIMARY KEY)")
    index.db.execute("DELETE FROM temp.allowed")
    index.db.executemany("INSERT INTO temp.allowed VALUES (?)", [(m.path,) for m in allowed])
    return " AND u.path IN (SELECT path FROM temp.allowed)"


def _candidates(
    index: VaultIndex, query: Query, plan: Plan, *, unit: str, allowed: list[NoteMeta], all_: bool
) -> Generator[tuple[int, str, int, float]]:
    """(rowid, path, idx, score), best first. The cursor is read in pages and always closed."""
    skip_superseded = "" if all_ else " AND u.superseded = 0"
    if plan.expr is not None:
        weights = ", ".join(str(w) for w in WEIGHTS[unit])
        sql = (
            f"SELECT u.rowid, u.path, u.idx, bm25({unit}, {weights}) AS score FROM {unit} "
            f"JOIN units u ON u.rowid = {unit}.rowid WHERE {unit} MATCH ?{_restrict(index, allowed)}"
            f"{skip_superseded} ORDER BY score"
        )
        yield from ((r, p, i, -s) for r, p, i, s in _paged(index.db.execute(sql, (plan.expr,))))
        return
    test = query.prefilter()
    for m in sorted(allowed, key=lambda m: (m.prop("updated") or "", m.path), reverse=True):
        if test is not None and not test(index.text(m.path) or ""):
            continue
        rows = index.db.execute(
            f"SELECT rowid, idx FROM units u WHERE path = ? AND kind = ?{skip_superseded} ORDER BY idx", (m.path, unit)
        ).fetchall()
        yield from ((r, m.path, i, 0.0) for r, i in rows)


def _paged(cursor: sqlite3.Cursor) -> Iterator[tuple]:
    try:
        while rows := cursor.fetchmany(PAGE):
            yield from rows
    finally:
        cursor.close()  # a half-read statement would pin this connection's snapshot


def _has_term(index: VaultIndex, unit: str, rowid: int) -> Callable[[Term], bool]:
    """Whether one unit's own text contains a word or phrase, by FTS5's rules (so stemming matches ranking)."""

    def check(term: Term) -> bool:
        rows = index.db.execute(
            f"SELECT 1 FROM {unit} WHERE {unit} MATCH ? AND rowid = ?", (f"body : {term.fts()}", rowid)
        ).fetchall()
        return bool(rows)

    return check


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
