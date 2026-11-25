"""The search query language: a Phase 1 subset of Obsidian's search grammar.

Supported: `word`, `"exact phrase"`, `-word`, and the filters `path:` `file:` `type:` `status:` `tag:`
`[property:value]` `[property]`, each negatable with a leading `-`.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from praetorium.parse import Note

TOKEN = re.compile(r'-?\[[^\]]*\]|-?"[^"]*"|-?\S+')
WORD = re.compile(r"\w+")
FILTER_KEYS = ("path", "file", "type", "status", "tag")
STOPWORDS = frozenset("a an and are as at be by for from how in is it of on or that the this to was what when "
                      "where which who why will with".split())


@dataclass
class Filter:
    key: str  # one of FILTER_KEYS, or "prop"
    value: str
    negated: bool = False
    prop: str = ""

    def matches(self, note: Note) -> bool:
        return self._test(note) != self.negated

    def _test(self, note: Note) -> bool:
        v = self.value.lower()
        if self.key == "path":
            return v in note.path.lower()
        if self.key == "file":
            return v in note.path.rsplit("/", 1)[-1].lower()
        if self.key in ("type", "status"):
            return (note.prop(self.key) or "").lower() == v
        if self.key == "tag":
            return v.lstrip("#") in (t.lower().lstrip("#") for t in note.prop_list("tags"))
        if self.prop not in note.fm:
            return False
        if not v:
            return True
        return v in (x.lower() for x in note.prop_list(self.prop))


@dataclass
class Query:
    words: list[str] = field(default_factory=list)
    phrases: list[str] = field(default_factory=list)
    excluded: list[str] = field(default_factory=list)
    filters: list[Filter] = field(default_factory=list)

    @property
    def has_terms(self) -> bool:
        return bool(self.words or self.phrases)

    def filters_status(self) -> bool:
        return any(f.key == "status" for f in self.filters)

    def accepts(self, note: Note) -> bool:
        return all(f.matches(note) for f in self.filters)

    def fts(self) -> str | None:
        """FTS5 match expression: positive terms OR-ed (BM25 ranks by how many match), exclusions NOT-ed."""
        if not self.has_terms:
            return None
        expr = " OR ".join(_quote(t) for t in self.words + self.phrases)
        if self.excluded:
            expr = f"({expr}) NOT ({' OR '.join(_quote(t) for t in self.excluded)})"
        return expr


def _quote(term: str) -> str:
    return '"' + term.replace('"', '""') + '"'


def parse_query(text: str) -> Query:
    q = Query()
    for tok in TOKEN.findall(text):
        negated = tok.startswith("-") and len(tok) > 1
        body = tok[1:] if negated else tok
        if body.startswith("[") and body.endswith("]"):
            prop, _, value = body[1:-1].partition(":")
            q.filters.append(Filter("prop", value.strip(), negated, prop.strip()))
            continue
        key, sep, value = body.partition(":")
        if sep and key.lower() in FILTER_KEYS and value:
            q.filters.append(Filter(key.lower(), value.strip('"'), negated))
            continue
        if body.startswith('"') and body.endswith('"') and len(body) > 1:
            phrase = " ".join(WORD.findall(body[1:-1]))
            if phrase:
                (q.excluded if negated else q.phrases).append(phrase)
            continue
        words = [w for w in WORD.findall(body) if w.lower() not in STOPWORDS]
        (q.excluded if negated else q.words).extend(words)
    q.words = list(dict.fromkeys(q.words))
    return q
