"""The search query language: Obsidian's search grammar plus Praetorium's fleet filters (docs/cli.md).

- Words and `"exact phrases"`. In a plain top-level list they only rank: a result needs at least one of them, and
  BM25 ranks results by how many match and how well. This is where Praetorium differs from Obsidian, which requires
  every word. Inside parentheses or an `OR`, words must match, as in Obsidian.
- `-x` excludes anything: a word, a phrase, a filter or a group.
- `a b OR c d` (upper-case OR) means (a b) OR (c d): the implicit AND binds tighter, as in Obsidian. A query with an
  `OR` at the top level is evaluated strictly.
- `/regex/` matches the unit's text (Python syntax, case-sensitive; add `(?i)` to ignore case). A leading `/`
  without a closing one (`/etc/hosts`) is an ordinary word.
- Note filters: `path:` `file:` `type:` `status:` `tag:` `repo:` `agent:` `[property:value]` `[property]`.
  `agent:Finch` matches notes that agent read or wrote in the last 30 days (from the event log).
- Content scopes: `line:(…)`, `block:(…)` and `section:(…)` match when one line, block or section of the result
  satisfies the inner query. Inside a scope, words and quoted text match as case-insensitive substrings, punctuation
  and all, as in Obsidian. Note filters can't go inside a scope.

Words that must or mustn't match are checked against the unit's own text, not its note's title or aliases.
Filter values may be quoted: `path:"Old trick"`.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterator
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
    """Bad query syntax. `position` is where the problem is (1-based, as the message counts) and `length` how many
    characters it covers, so a query box can underline it (Task 3f); position None when it has no one place."""

    def __init__(self, message: str, position: int | None = None, length: int = 1):
        super().__init__(message)
        self.position, self.length = position, length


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
        path = note.path.lower()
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
            return note.path in (self.paths or frozenset())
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
    """Recursive descent over: expr := and_expr ("OR" and_expr)* ; and_expr := unary+ ;
    unary := "-" unary | primary ; primary := "(" expr ")" | atom. As in Obsidian, the implicit AND binds tighter than
    OR: `meeting work OR meetup personal` is (meeting work) OR (meetup personal)."""

    def __init__(self, text: str):
        self.s, self.i = text, 0
        self.scope = 0  # > 0 inside line:/block:/section:, where words are raw substrings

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
        root = self.expr(top=True)
        if self.peek():
            raise QueryError(f"Unexpected '{self.s[self.i]}' at position {self.i + 1}.", self.i + 1)
        return root if isinstance(root, And) else And([root])

    def expr(self, top: bool = False) -> Node:
        branches = [self.and_expr(top)]
        ors: list[int] = []  # where each OR is
        while self.at_or():
            ors.append(self.i)
            self.i += 2
            if not self.peek() or self.peek() == ")" or self.at_or():
                raise QueryError("OR needs a term on both sides.", ors[-1] + 1, 2)
            branches.append(self.and_expr(False))
        if len(branches) == 1:
            return branches[0]
        if empty := [k for k, b in enumerate(branches) if not b.nodes]:  # only stopwords on one side
            raise QueryError("OR needs a term on both sides.", ors[max(empty[0] - 1, 0)] + 1, 2)
        return Or([b.nodes[0] if len(b.nodes) == 1 else b for b in branches])

    def and_expr(self, top: bool) -> And:
        nodes: list[Node] = []
        consumed = False
        while (c := self.peek()) and c != ")" and not self.at_or():
            consumed = True
            node = self.unary()
            if node is not None:
                nodes.append(node)
        if not consumed and self.at_or():
            raise QueryError("OR needs a term on both sides.", self.i + 1, 2)
        return And(nodes)

    def unary(self) -> Node | None:
        if self.peek() == "-" and self.i + 1 < len(self.s) and not self.s[self.i + 1].isspace():
            self.i += 1
            node = self.unary()
            return Not(node) if node is not None else None
        return self.primary()

    def group(self) -> Node:
        opening = self.i
        self.i += 1  # "("
        if self.peek() == ")":
            raise QueryError("Empty parentheses.", opening + 1, self.i + 1 - opening)
        inner = self.expr()
        if self.peek() != ")":
            raise QueryError("Missing ')'.", opening + 1)
        self.i += 1
        return inner  # kept as a node, even with one term in it: a group is a constraint, never a ranking hint

    def quoted(self) -> str:
        end = self.s.find('"', self.i + 1)
        if end == -1:
            raise QueryError("Missing closing quote.", self.i + 1, len(self.s) - self.i)
        text = self.s[self.i + 1 : end]
        self.i = end + 1
        return text

    def bare(self) -> str:
        start = self.i
        while self.i < len(self.s) and self.s[self.i] not in _ATOM_END:
            self.i += 1
        return self.s[start : self.i]

    def word(self, raw: str, phrase: bool = False) -> Term | None:
        if self.scope:
            return Term(raw.lower(), phrase) if raw.strip() else None
        return _words(raw, phrase)

    def primary(self) -> Node | None:
        c = self.peek()
        if c == "(":
            return self.group()
        if c == '"':
            return self.word(self.quoted(), phrase=True)
        if c == "[":
            end = self.s.find("]", self.i)
            if end == -1:
                raise QueryError("Missing ']'.", self.i + 1, len(self.s) - self.i)
            start = self.i
            prop, _, value = self.s[self.i + 1 : end].partition(":")
            self.i = end + 1
            return self.note_filter(Filter("prop", value.strip().strip('"'), prop.strip()), start)
        if c == "/" and (rx := self.regex()) is not None:
            return rx
        m = re.compile(r"([A-Za-z]+):").match(self.s, self.i)
        if m and m.group(1).lower() in NOTE_FILTERS + SCOPES + tuple(FUTURE):
            key = m.group(1).lower()
            start = self.i
            if key in FUTURE:
                raise QueryError(FUTURE[key], start + 1, m.end() - start)
            self.i = m.end()
            nxt = self.s[self.i : self.i + 1]
            if key in SCOPES:
                self.scope += 1
                try:
                    if nxt == "(":
                        inner = self.group()
                    elif nxt == '"':
                        inner = Term(self.quoted().lower(), True)
                    else:
                        value = self.bare()
                        if not value:
                            raise QueryError(
                                f"{key}: needs a value, e.g. {key}:(word other).", start + 1, m.end() - start
                            )
                        inner = Term(value.lower())
                finally:
                    self.scope -= 1
                return Scope(key, inner if isinstance(inner, And) else And([inner]))
            value = self.quoted() if nxt == '"' else self.bare()
            if not value:
                raise QueryError(f"{key}: needs a value.", start + 1, m.end() - start)
            return self.note_filter(Filter(key, value), start)
        return self.word(self.bare())

    def note_filter(self, f: Filter, start: int) -> Filter:
        """`f`, read from `start` up to where the parser is now."""
        if self.scope:
            raise QueryError(
                "Note filters (path:, type:, [prop], …) can't go inside line:, block: or section:.",
                start + 1,
                self.i - start,
            )
        return f

    def regex(self) -> Regex | None:
        """`/pattern/`, when a closing `/` is followed by a space, `)` or the end. Otherwise (`/etc/hosts`) it isn't
        a regex, and None lets the caller read a plain word."""
        j = self.i + 1
        while j < len(self.s):
            if self.s[j] == "\\":
                j += 2
                continue
            if self.s[j] == "/" and (j + 1 == len(self.s) or self.s[j + 1] in _ATOM_END):
                break
            j += 1
        else:
            return None
        source = self.s[self.i + 1 : j].replace("\\/", "/")
        if not source:
            return None
        start, self.i = self.i, j + 1
        try:
            return Regex(re.compile(source, re.MULTILINE))
        except re.error as exc:
            raise QueryError(f"Bad regular expression /{source}/: {exc}", start + 1, j + 1 - start) from None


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


@dataclass
class Plan:
    """How search runs a query: an FTS5 expression that enforces every word-only part of it, and which hard nodes
    that expression already guarantees (so Python doesn't check them again)."""

    expr: str | None
    handled: set[int] = field(default_factory=set)  # id() of hard nodes the expression enforces
    soft_handled: bool = False


def _body(term: Term) -> str:
    """A term that must match the unit's own text. Soft words also match the note's title and aliases (they give a
    bullet its context for ranking), but a word that must or mustn't appear is about the unit itself."""
    return f"body : {term.fts()}"


def _fts(node: Node) -> str | None:
    """Translate a word-only node to FTS5, or None when it holds anything FTS5 can't check."""
    if isinstance(node, Term):
        return _body(node)
    if isinstance(node, Or):
        parts = [_fts(c) for c in node.nodes]
        if any(isinstance(c, Not) for c in node.nodes) or None in parts:
            return None
        return "(" + " OR ".join(p for p in parts if p) + ")"
    if isinstance(node, And):
        pos = [_fts(c) for c in node.nodes if not isinstance(c, Not)]
        neg = [_fts(c.node) for c in node.nodes if isinstance(c, Not)]
        if not pos or None in pos or None in neg:
            return None
        expr = "(" + " AND ".join(p for p in pos if p) + ")"
        for n in neg:
            expr = f"({expr} NOT {n})"
        return expr
    return None


class Query:
    def __init__(self, root: And):
        self.root = root
        # A plain top-level conjunction ranks by its words: a result needs at least one of them, not all.
        # Everything else (groups, OR, NOT, filters, scopes, regexes) is a constraint. A query whose top level is
        # an OR is wrapped as one hard node, so it is evaluated strictly, as in Obsidian.
        self.soft = [n for n in root.nodes if isinstance(n, Term)]
        self.hard = [n for n in root.nodes if not isinstance(n, Term)]

    @property
    def is_empty(self) -> bool:
        return not self.root.nodes

    @property
    def is_note_level(self) -> bool:
        """True when the query has only note filters: it lists notes rather than ranking content."""
        return not any(isinstance(n, (Term, Regex, Scope)) for n in _walk(self.root))

    def filters_status(self) -> bool:
        return any(isinstance(n, Filter) and n.key == "status" for n in _walk(self.root))

    def plan(self) -> Plan:
        """The FTS5 expression for candidates. Soft words are OR-ed (BM25 ranks by how many match); word-only hard
        nodes are AND-ed and NOT-ed in. Without any positive word part there is no expression, and search scans."""
        positive: list[str] = []
        negative: list[str] = []
        handled: set[int] = set()
        if self.soft:
            positive.append("(" + " OR ".join(t.fts() for t in self.soft) + ")")
        for node in self.hard:
            if isinstance(node, Not):
                text = _fts(node.node)
                if text is not None:
                    negative.append(text)
                    handled.add(id(node))
            elif (text := _fts(node)) is not None:
                positive.append(text)
                handled.add(id(node))
        if not positive:
            return Plan(None)
        expr = " AND ".join(positive)
        for n in negative:
            expr = f"({expr}) NOT {n}"
        return Plan(expr, handled, soft_handled=True)

    def prefilter(self) -> Callable[[str], bool] | None:
        """A cheap test on a note's whole text that every result's note passes: the top-level regexes, and the
        words of top-level scopes. Lets a scan skip parsing notes that can't match. None when there is nothing."""
        patterns = [n.pattern for n in self.hard if isinstance(n, Regex)]
        needles: list[str] = []
        for n in self.hard:
            if isinstance(n, Scope):
                needles += [t.text for t in n.node.nodes if isinstance(t, Term)] if isinstance(n.node, And) else []
        if not patterns and not needles:
            return None

        def test(text: str) -> bool:
            low = text.lower()
            return all(p.search(text) for p in patterns) and all(w in low for w in needles)

        return test

    def note_filters(self) -> list[Node]:
        """Top-level hard nodes that look only at the note (filters, and negated filters)."""
        return [n for n in self.hard if _note_only(n)]

    def accepts_note(self, note: Props) -> bool:
        """Note filters only, for queries where `is_note_level` holds."""
        return all(_eval(c, note, None, lambda t: True) for c in self.hard)

    @staticmethod
    def accepts_filters(note: Props, filters: list[Node]) -> bool:
        return all(_eval(f, note, None, lambda t: True) for f in filters)

    def accepts(
        self,
        note: Props,
        unit: Callable[[], Unit] | None,
        has_term: Callable[[Term], bool],
        plan: Plan | None = None,
    ) -> bool:
        """`has_term(term)` says whether the unit's text contains a word or phrase (by the search index's rules).
        Nodes the plan's FTS expression already enforced are skipped."""
        handled = plan.handled if plan else set()
        if self.soft and not (plan and plan.soft_handled) and not any(has_term(t) for t in self.soft):
            return False
        return all(_eval(c, note, unit, has_term) for c in self.hard if id(c) not in handled)


def holds(node: Regex | Scope, note: Props, unit: Callable[[], Unit]) -> bool:
    """Whether one regex or scope of a query holds for a result's own text (what `search.why` names it for)."""
    return _eval(node, note, unit, lambda t: True)


def agent_filters(query: Query) -> list[Filter]:
    return [n for n in _walk(query.root) if isinstance(n, Filter) and n.key == "agent"]


def _walk(node: Node) -> Iterator[Node]:
    yield node
    if isinstance(node, (And, Or)):
        for child in node.nodes:
            yield from _walk(child)
    elif isinstance(node, (Not, Scope)):
        yield from _walk(node.node)


def _note_only(node: Node) -> bool:
    return all(isinstance(n, (Filter, And, Or, Not)) for n in _walk(node))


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
        return node.text in low
    if isinstance(node, Regex):
        return bool(node.pattern.search(text))
    raise QueryError("Note filters can't go inside line:, block: or section:.")  # refused at parse time


def parse_query(text: str) -> Query:
    return Query(_Parser(text).parse())
