"""The search query language: Obsidian's search grammar plus Praetorium's fleet filters (docs/cli.md).

- Words and `"exact phrases"`. At the top level they only rank: a result needs at least one of them, and BM25
  ranks results by how many match and how well. Inside parentheses or an `OR` they must match.
- `-x` excludes anything: a word, a phrase, a filter or a group.
- `a OR b` (upper case) and parentheses. `OR` binds tighter than the implicit AND between terms, so
  `sqlite wal OR journal` means sqlite, and wal or journal.
- `/regex/` matches the unit's text (Python syntax, case-sensitive; add `(?i)` to ignore case).
- Note filters: `path:` `file:` `type:` `status:` `tag:` `repo:` `agent:` `[property:value]` `[property]`.
  `agent:Finch` matches notes that agent read or wrote in the last 30 days (from the event log).
- Content scopes: `line:(…)`, `block:(…)` and `section:(…)` match when one line, block or section of the result
  satisfies the inner query. Inside a scope, words match as case-insensitive substrings, as in Obsidian.

Filter values may be quoted: `path:"Old trick"`.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field

from praetorium.parse import Props

WORD = re.compile(r"\w+")
NOTE_FILTERS = ("path", "file", "type", "status", "tag", "repo", "agent")
SCOPES = ("line", "block", "section")
FUTURE: dict[str, str] = {}  # filter names reserved for later phases, with the message to show
STOPWORDS = frozenset(
    [
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "for",
        "from",
        "how",
        "in",
        "is",
        "it",
        "of",
        "on",
        "or",
        "that",
        "the",
        "this",
        "to",
        "was",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "will",
        "with",
    ]
)


class QueryError(ValueError):
    pass


# --- AST ---------------------------------------------------------------------------------------------------------
@dataclass
class Term:
    text: str  # one word, or a phrase of words joined by spaces
    phrase: bool = False

    def fts(self) -> str:
        return '"' + self.text.replace('"', '""') + '"'


@dataclass
class Regex:
    pattern: re.Pattern[str]


@dataclass
class Filter:
    key: str  # one of NOTE_FILTERS, or "prop"
    value: str
    prop: str = ""
    # agent: needs the event log; search fills in the notes that agent touched before evaluating the query
    paths: frozenset[str] | None = field(default=None, compare=False, repr=False)

    def matches(self, note: Props) -> bool:
        v = self.value.lower()
        path = note.path.lower()  # type: ignore[attr-defined]
        if self.key == "path":
            return v in path
        if self.key == "file":
            return v in path.rsplit("/", 1)[-1]
        if self.key in ("type", "status"):
            return (note.prop(self.key) or "").lower() == v
        if self.key == "tag":
            tags = getattr(note, "tags", None) or note.prop_list("tags")
            v = v.lstrip("#")
            return any(t.lower().lstrip("#") == v or t.lower().lstrip("#").startswith(v + "/") for t in tags)
        if self.key == "agent":
            return note.path in (self.paths or frozenset())  # type: ignore[attr-defined]
        if self.key == "repo":
            return (
                path == f"projects/{v}.md"
                or path.startswith(f"projects/{v}/")
                or (note.prop("repo") or "").lower() == v
            )
        if self.prop not in note.fm:
            return False
        if not v:
            return True
        return v in (x.lower() for x in note.prop_list(self.prop))


@dataclass
class Scope:
    scope: str  # one of SCOPES
    node: Node


@dataclass
class Not:
    node: Node


@dataclass
class And:
    nodes: list[Node] = field(default_factory=list)


@dataclass
class Or:
    nodes: list[Node] = field(default_factory=list)


Node = Term | Regex | Filter | Scope | Not | And | Or


# --- Lexer and parser --------------------------------------------------------------------------------------------
_ATOM_END = set(" \t\r\n()")


class _Parser:
    def __init__(self, text: str):
        self.s, self.i = text, 0

    def peek(self) -> str:
        while self.i < len(self.s) and self.s[self.i].isspace():
            self.i += 1
        return self.s[self.i] if self.i < len(self.s) else ""

    def at_or(self) -> bool:
        if self.peek() and self.s.startswith("OR", self.i):
            after = self.s[self.i + 2 : self.i + 3]
            return not after or after in _ATOM_END
        return False

    def parse(self) -> And:
        root = self.and_expr(top=True)
        if self.peek():
            raise QueryError(f"Unexpected '{self.s[self.i]}' at position {self.i + 1}.")
        return root

    def and_expr(self, top: bool = False) -> And:
        nodes: list[Node] = []
        while (c := self.peek()) and c != ")":
            if self.at_or():
                raise QueryError("OR needs a term on both sides.")
            node = self.or_expr()
            if node is not None:
                nodes.append(node)
        if not top and not nodes:
            raise QueryError("Empty parentheses.")
        return And(nodes)

    def or_expr(self) -> Node | None:
        first = self.unary()
        alts = [first] if first is not None else []
        while self.at_or():
            self.i += 2
            if not self.peek() or self.peek() == ")":
                raise QueryError("OR needs a term on both sides.")
            nxt = self.unary()
            if nxt is not None:
                alts.append(nxt)
        if not alts:
            return None
        return alts[0] if len(alts) == 1 else Or(alts)

    def unary(self) -> Node | None:
        if self.peek() == "-" and self.i + 1 < len(self.s) and not self.s[self.i + 1].isspace():
            self.i += 1
            node = self.unary()
            return Not(node) if node is not None else None
        return self.primary()

    def group(self) -> And:
        self.i += 1  # "("
        inner = self.and_expr()
        if self.peek() != ")":
            raise QueryError("Missing ')'.")
        self.i += 1
        return inner

    def quoted(self) -> str:
        end = self.s.find('"', self.i + 1)
        if end == -1:
            raise QueryError("Missing closing quote.")
        text = self.s[self.i + 1 : end]
        self.i = end + 1
        return text

    def bare(self) -> str:
        start = self.i
        while self.i < len(self.s) and self.s[self.i] not in _ATOM_END:
            self.i += 1
        return self.s[start : self.i]

    def primary(self) -> Node | None:
        c = self.peek()
        if c == "(":
            inner = self.group()
            return inner.nodes[0] if len(inner.nodes) == 1 else inner
        if c == '"':
            return _words(self.quoted(), phrase=True)
        if c == "[":
            end = self.s.find("]", self.i)
            if end == -1:
                raise QueryError("Missing ']'.")
            prop, _, value = self.s[self.i + 1 : end].partition(":")
            self.i = end + 1
            return Filter("prop", value.strip().strip('"'), prop.strip())
        if c == "/":
            return self.regex()
        m = re.compile(r"([A-Za-z]+):").match(self.s, self.i)
        if m and m.group(1).lower() in NOTE_FILTERS + SCOPES + tuple(FUTURE):
            key = m.group(1).lower()
            if key in FUTURE:
                raise QueryError(FUTURE[key])
            self.i = m.end()
            nxt = self.s[self.i : self.i + 1]
            if key in SCOPES:
                if nxt == "(":
                    return Scope(key, self.group())
                if nxt == '"':
                    return Scope(key, And([Term(self.quoted().lower(), True)]))
                value = self.bare()
                if not value:
                    raise QueryError(f"{key}: needs a value, e.g. {key}:(word other).")
                return Scope(key, And([Term(value.lower())]))
            value = self.quoted() if nxt == '"' else self.bare()
            if not value:
                raise QueryError(f"{key}: needs a value.")
            return Filter(key, value)
        return _words(self.bare())

    def regex(self) -> Regex:
        j = self.i + 1
        while j < len(self.s):
            if self.s[j] == "\\":
                j += 2
                continue
            if self.s[j] == "/" and (j + 1 == len(self.s) or self.s[j + 1] in _ATOM_END):
                break
            j += 1
        else:
            raise QueryError("Missing closing '/' for the regular expression.")
        source = self.s[self.i + 1 : j].replace("\\/", "/")
        self.i = j + 1
        try:
            return Regex(re.compile(source, re.MULTILINE))
        except re.error as exc:
            raise QueryError(f"Bad regular expression /{source}/: {exc}") from None


def _words(raw: str, phrase: bool = False) -> Term | None:
    words = WORD.findall(raw)
    if not phrase:
        words = words if len(words) > 1 else [w for w in words if w.lower() not in STOPWORDS]
    if not words:
        return None
    return Term(" ".join(words), phrase or len(words) > 1)


# --- Query -------------------------------------------------------------------------------------------------------
@dataclass
class Unit:
    """What a content predicate looks at: the result's own text, plus its lines, blocks and sections."""

    text: str
    lines: list[str]
    blocks: list[str]
    sections: list[str]


class Query:
    def __init__(self, root: And):
        self.root = root
        # Top-level positive words and phrases rank: a result needs at least one of them, not all.
        # Everything else (groups, OR, NOT, filters, scopes, regexes) is a constraint.
        self.soft = [n for n in root.nodes if isinstance(n, Term)]
        self.hard = [n for n in root.nodes if not isinstance(n, Term)]

    @property
    def is_empty(self) -> bool:
        return not self.root.nodes

    @property
    def is_note_level(self) -> bool:
        """True when the query has only note filters: it lists notes rather than ranking content."""
        return not any(isinstance(n, (Term, Regex, Scope)) for n in _walk(self.root))

    @property
    def has_terms(self) -> bool:
        """True when every result must contain one of `positive_terms()`, so BM25 can find and rank them."""
        return bool(self.soft) or any(_has_term(c) for c in self.hard)

    def filters_status(self) -> bool:
        return any(isinstance(n, Filter) and n.key == "status" for n in _walk(self.root))

    def positive_terms(self) -> list[Term]:
        """Words and phrases not under a NOT or inside a scope: the ones BM25 ranks by."""
        out: dict[str, Term] = {}

        def visit(node: Node) -> None:
            if isinstance(node, Term):
                out.setdefault(node.text, node)
            elif isinstance(node, (And, Or)):
                for child in node.nodes:
                    visit(child)

        visit(self.root)
        return list(out.values())

    def fts(self) -> str | None:
        """FTS5 expression that finds every candidate: the positive terms OR-ed."""
        return " OR ".join(t.fts() for t in self.positive_terms()) if self.has_terms else None

    def accepts_note(self, note: Props) -> bool:
        """Note filters only, for queries where `is_note_level` holds."""
        return all(_eval(c, note, None, lambda t: True) for c in self.hard)

    def accepts(self, note: Props, unit: Callable[[], Unit] | None, has_term: Callable[[Term], bool]) -> bool:
        """`has_term(term)` says whether the result contains a word or phrase (by the search index's rules)."""
        if self.soft and not any(has_term(t) for t in self.soft):
            return False
        return all(_eval(c, note, unit, has_term) for c in self.hard)


def agent_filters(query: Query) -> list[Filter]:
    return [n for n in _walk(query.root) if isinstance(n, Filter) and n.key == "agent"]


def _walk(node: Node):
    yield node
    if isinstance(node, (And, Or)):
        for child in node.nodes:
            yield from _walk(child)
    elif isinstance(node, (Not, Scope)):
        yield from _walk(node.node)


def _has_term(node: Node) -> bool:
    if isinstance(node, Term):
        return True
    if isinstance(node, And):
        return any(_has_term(c) for c in node.nodes)
    if isinstance(node, Or):
        return all(_has_term(c) for c in node.nodes)
    return False


def _eval(node: Node, note: Props, unit: Callable[[], Unit] | None, has_term: Callable[[Term], bool]) -> bool:
    if isinstance(node, And):
        return all(_eval(c, note, unit, has_term) for c in node.nodes)
    if isinstance(node, Or):
        return any(_eval(c, note, unit, has_term) for c in node.nodes)
    if isinstance(node, Not):
        return not _eval(node.node, note, unit, has_term)
    if isinstance(node, Filter):
        return node.matches(note)
    if isinstance(node, Term):
        return has_term(node)
    u = unit() if unit else None
    if u is None:
        return True
    if isinstance(node, Regex):
        return bool(node.pattern.search(u.text))
    texts = {"line": u.lines, "block": u.blocks, "section": u.sections}[node.scope]
    return any(_eval_text(node.node, t, t.lower()) for t in texts)


def _eval_text(node: Node, text: str, low: str) -> bool:
    """Evaluate inside a scope: words are case-insensitive substrings."""
    if isinstance(node, And):
        return all(_eval_text(c, text, low) for c in node.nodes)
    if isinstance(node, Or):
        return any(_eval_text(c, text, low) for c in node.nodes)
    if isinstance(node, Not):
        return not _eval_text(node.node, text, low)
    if isinstance(node, Term):
        return node.text.lower() in low
    if isinstance(node, Regex):
        return bool(node.pattern.search(text))
    raise QueryError("Note filters (path:, type:, …) can't go inside line:, block: or section:.")


def parse_query(text: str) -> Query:
    return Query(_Parser(text).parse())
