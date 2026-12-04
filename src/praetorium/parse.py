"""Parse one markdown note into frontmatter, sections, blocks, links, tags, callouts and code fences, keeping line
and column positions for minimal edits.

The frontmatter parser handles the YAML subset vaults use in practice: `key: scalar`, quoted strings, inline lists
(`[a, "b c"]`) and block lists (`- item`). Anything else is kept as its raw string and never rewritten.

Links follow Obsidian's syntax: `[[target#heading|alias]]`, `[[target#^block]]`, `![[embed]]`, markdown links
`[text](path.md#heading)` to vault files, and wikilinks inside frontmatter values. Links and tags inside code fences
and inline code are ignored, as in Obsidian.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from urllib.parse import unquote

FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
LIST_ITEM = re.compile(r"^([-*+]|\d+[.)])\s+")
FM_KEY = re.compile(r"^([A-Za-z0-9_][\w\-]*):(?:\s+(.*?))?\s*$")
FM_BLOCK_ITEM = re.compile(r"^\s*-\s+(.*?)\s*$")
BLOCK_ID = re.compile(r"\s\^([A-Za-z0-9-]+)\s*$")
OWN_LINE_ID = re.compile(r"^\^([A-Za-z0-9-]+)\s*$")  # an ID on its own line names the block before it
BOM = "﻿"
WIKILINK = re.compile(r"(!?)\[\[([^\[\]\n]*?)\]\]")
MDLINK = re.compile(r"(!?)\[([^\[\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+\"[^\"\n]*\")?\s*\)")
URL_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*:")
INLINE_CODE = re.compile(r"(`+)(?:(?!\1).)+?\1")
TAG = re.compile(r"(?<![\w/#&])#([\w/\-]*[^\W\d][\w/\-]*)")
CALLOUT = re.compile(r"^\s*>\s*\[!([^\]]+)\]([+-]?)")


def estimate_tokens(text: str) -> int:
    """Rough token count (~4 characters per token), good enough for budgets and comparisons."""
    return len(text) // 4 + 1


def content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


@dataclass
class Section:
    heading: str  # "" for the text before the first heading
    level: int  # 0 for that preamble
    start: int  # line index of the heading line
    own_end: int = 0  # exclusive: up to the next heading of any level
    end: int = 0  # exclusive: up to the next heading of the same or a higher level (includes subsections)


@dataclass
class Block:
    kind: str  # "bullet" or "para"
    start: int
    end: int  # exclusive
    section: str
    text: str = ""
    block_id: str | None = None
    id_line: int = -1  # the line its block ID goes on: a list item's own last line, before any child items


@dataclass
class Link:
    target: str  # the path part as written; "" links to the same note
    heading: str | None
    block: str | None
    alias: str | None
    embed: bool
    kind: str  # "wiki", "md" or "fm" (a wikilink inside a frontmatter value)
    line: int  # 0-based line of the link
    start: int  # column of its first character ("!" or "[")
    end: int  # exclusive column


@dataclass
class Callout:
    line: int
    type: str  # lower-case, e.g. "note", "warning"
    fold: str  # "", "+" or "-"


@dataclass
class Fence:
    start: int  # line of the opening fence
    end: int  # exclusive: the line after the closing fence
    lang: str


class Props:
    """Frontmatter accessors shared by parsed notes and the index's lightweight note records."""

    path: str
    fm: dict

    def prop(self, key: str) -> str | None:
        value = self.fm.get(key)
        return value if isinstance(value, str) else None

    def prop_list(self, key: str) -> list[str]:
        value = self.fm.get(key)
        if isinstance(value, list):
            return [str(v) for v in value]
        return [value] if isinstance(value, str) and value else []


@dataclass
class Note(Props):
    path: str  # vault-relative, forward slashes
    text: str
    lines: list[str]  # with their line endings
    fm: dict = field(default_factory=dict)
    fm_keys: dict[str, int] = field(default_factory=dict)  # key -> line index
    fm_close: int = -1  # line index of the closing ---, or -1 without frontmatter
    sections: list[Section] = field(default_factory=list)
    blocks: list[Block] = field(default_factory=list)
    link_refs: list[Link] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)  # without "#": frontmatter tags first, then inline, unique
    callouts: list[Callout] = field(default_factory=list)
    fences: list[Fence] = field(default_factory=list)

    @property
    def links(self) -> list[str]:
        """Unique link targets in order of appearance, without headings, blocks or aliases."""
        return list(dict.fromkeys(link.target for link in self.link_refs if link.target))

    @property
    def id(self) -> str | None:
        return self.prop("id")

    @property
    def title(self) -> str:
        return self.path.rsplit("/", 1)[-1].removesuffix(".md")

    @property
    def hash(self) -> str:
        return content_hash(self.text)

    @property
    def tokens(self) -> int:
        return estimate_tokens(self.text)

    @property
    def body_start(self) -> int:
        return self.fm_close + 1

    @property
    def newline(self) -> str:
        return "\r\n" if self.lines and self.lines[0].endswith("\r\n") else "\n"

    def section(self, heading: str) -> Section | None:
        """The first section with this heading. A heading path, `Parent#Child` as Obsidian writes it, picks the
        first `Child` whose outer sections include `Parent` (each named heading an ancestor, in that order), so the
        second of two same-named sections can be named too."""
        wanted = heading.strip().lower()
        found = next((s for s in self.sections if s.level and s.heading.lower() == wanted), None)
        if found is not None or "#" not in wanted:
            return found
        *outer, last = [p.strip() for p in wanted.split("#") if p.strip()] or [""]
        for s in self.sections:
            if s.level and s.heading.lower() == last and _in_order(outer, [p.heading.lower() for p in self.parents(s)]):
                return s
        return None

    def parents(self, sec: Section) -> list[Section]:
        """The sections around `sec`, outermost first."""
        if not sec.level:
            return []
        return [s for s in self.sections if s.level and s.level < sec.level and s.start < sec.start < s.end]

    def heading_ref(self, sec: Section) -> str:
        """The shortest heading reference that finds `sec`: its heading, or its heading path when an earlier
        section has the same name."""
        if self.section(sec.heading) is sec:
            return sec.heading
        return "#".join(s.heading for s in [*self.parents(sec), sec])

    def section_hash(self, sec: Section) -> str:
        """The hash of one section's text (heading line and subsections included), for a leased `write`."""
        return content_hash(self.slice(sec.start, sec.end))

    def section_at(self, line: int) -> Section:
        """The innermost section containing a line."""
        return next(s for s in reversed(self.sections) if s.start <= line)

    def block(self, block_id: str) -> Block | None:
        wanted = block_id.strip().lstrip("^").lower()
        return next((b for b in self.blocks if b.block_id and b.block_id.lower() == wanted), None)

    def block_at(self, line: int) -> Block | None:
        return next((b for b in self.blocks if b.start <= line < b.end), None)

    def slice(self, start: int, end: int) -> str:
        return "".join(self.lines[start:end])


def _in_order(wanted: list[str], have: list[str]) -> bool:
    """Whether every item of `wanted` appears in `have`, in the same order."""
    rest = iter(have)
    return all(any(w == h for h in rest) for w in wanted)


def _unquote(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        inner = value[1:-1]
        return inner.replace('\\"', '"').replace("\\\\", "\\") if value[0] == '"' else inner.replace("''", "'")
    return value


def _split_inline_list(inner: str) -> list[str]:
    items, current, quote, depth = [], [], "", 0
    for ch in inner:
        if quote:
            current.append(ch)
            if ch == quote:
                quote = ""
        elif ch in "\"'":
            quote = ch
            current.append(ch)
        elif ch == "[":
            depth += 1
            current.append(ch)
        elif ch == "]":
            depth -= 1
            current.append(ch)
        elif ch == "," and depth == 0:
            items.append("".join(current))
            current = []
        else:
            current.append(ch)
    items.append("".join(current))
    return [_unquote(i.strip()) for i in items if i.strip()]


def parse_value(raw: str) -> str | list[str]:
    raw = raw.strip()
    if raw.startswith("[") and raw.endswith("]") and not raw.startswith("[["):
        return _split_inline_list(raw[1:-1])
    return _unquote(raw)


def _parse_frontmatter(note: Note) -> None:
    lines = note.lines
    if not lines or lines[0].rstrip("\r\n").lstrip(BOM) != "---":
        return
    close = next((i for i in range(1, len(lines)) if lines[i].rstrip("\r\n") in ("---", "...")), -1)
    if close == -1:
        return
    note.fm_close = close
    i = 1
    while i < close:
        m = FM_KEY.match(lines[i].rstrip("\r\n"))
        if not m:
            i += 1
            continue
        key, raw = m.group(1), m.group(2)
        note.fm_keys[key] = i
        if raw:
            note.fm[key] = parse_value(raw)
            i += 1
            continue
        items, j = [], i + 1
        while j < close and (item := FM_BLOCK_ITEM.match(lines[j].rstrip("\r\n"))):
            items.append(_unquote(item.group(1)))
            j += 1
        note.fm[key] = items if items else ""
        i = j


def _blank(m: re.Match) -> str:
    return " " * len(m.group(0))


def mask_code(line: str) -> str:
    """Blank out inline code spans, keeping columns, so links and tags inside them are ignored."""
    return INLINE_CODE.sub(_blank, line)


def mask_links(line: str) -> str:
    """Blank out wikilinks and markdown links, keeping columns (for tags and unlinked mentions)."""
    return MDLINK.sub(_blank, WIKILINK.sub(_blank, line))


def split_subpath(target: str) -> tuple[str, str | None, str | None]:
    """'Note#Heading' -> ('Note', 'Heading', None); 'Note#^id' -> ('Note', None, 'id')."""
    path, sep, sub = target.partition("#")
    if not sep:
        return path.strip(), None, None
    sub = sub.strip()
    if sub.startswith("^"):
        return path.strip(), None, sub[1:] or None
    return path.strip(), sub or None, None


def find_links(line: str, line_no: int, kind: str = "wiki") -> list[Link]:
    """Wikilinks, and outside frontmatter also markdown links to vault files, on one line, with their columns."""
    found: list[Link] = []
    for m in WIKILINK.finditer(line):
        inner = m.group(2).replace("\\|", "|")  # an escaped pipe, as written inside tables
        target, _, alias = inner.partition("|")
        path, heading, block = split_subpath(target)
        found.append(
            Link(path, heading, block, alias.strip() or None, bool(m.group(1)), kind, line_no, m.start(), m.end())
        )
    if kind == "fm":
        return found
    for m in MDLINK.finditer(WIKILINK.sub(_blank, line)):
        raw = m.group(3)
        raw = raw[1:-1] if raw.startswith("<") else raw
        if URL_SCHEME.match(raw):
            continue
        path, heading, block = split_subpath(unquote(raw))
        found.append(
            Link(path, heading, block, m.group(2).strip() or None, bool(m.group(1)), "md", line_no, m.start(), m.end())
        )
    found.sort(key=lambda link: link.start)
    return found


def parse_note(path: str, text: str) -> Note:
    note = Note(path=path, text=text, lines=text.splitlines(keepends=True))
    _parse_frontmatter(note)
    lines, n = note.lines, len(note.lines)
    sections = [Section("", 0, note.body_start)]
    blocks: list[Block] = []
    current: Block | None = None
    fence, fence_start, fence_lang = "", 0, ""
    links: list[Link] = []
    tags: list[str] = list(note.prop_list("tags"))
    for i in range(1, max(note.fm_close, 1)):
        links += find_links(lines[i].rstrip("\r\n"), i, "fm")

    def close() -> None:
        nonlocal current
        if current is not None:
            rows = current.text.split("\n")
            current.end = current.start + len(rows)
            own = len(rows)
            if current.kind == "bullet":  # a child item's block ID is the child's own, as in Obsidian
                own = next((k for k in range(1, len(rows)) if LIST_ITEM.match(rows[k].lstrip())), own)
            current.id_line = current.start + own - 1
            if m := BLOCK_ID.search(rows[own - 1]):
                current.block_id = m.group(1)
            blocks.append(current)
            current = None

    for i in range(note.body_start, n):
        raw = lines[i].rstrip("\r\n")
        line = raw.lstrip(BOM) if i == 0 else raw  # a byte-order mark stays in `lines`, so writes keep it
        if fence:
            stripped = line.strip()
            if stripped.startswith(fence) and not stripped.strip(fence[0]):
                note.fences.append(Fence(fence_start, i + 1, fence_lang))
                fence = ""
            continue
        if m := FENCE.match(line):
            close()
            fence, fence_start = m.group(1), i
            fence_lang = (line.strip()[len(fence) :].strip().split() or [""])[0]
            continue
        visible = mask_code(raw)  # link columns count from the line as stored
        links += find_links(visible, i)
        tags += TAG.findall(mask_links(visible))
        if m := CALLOUT.match(line):
            note.callouts.append(Callout(i, m.group(1).strip().lower(), m.group(2)))
        if m := HEADING.match(line):
            close()
            sections.append(Section(m.group(2), len(m.group(1)), i))
            continue
        if not line.strip():
            close()
            continue
        if m := OWN_LINE_ID.match(line):
            close()
            if blocks and blocks[-1].block_id is None and blocks[-1].start >= sections[-1].start:
                blocks[-1].block_id = m.group(1)
            continue
        heading = sections[-1].heading
        if LIST_ITEM.match(line):
            close()
            current = Block("bullet", i, i + 1, heading, line)
        elif current is not None and (line[0] in " \t" or current.kind == "para"):
            current.text += "\n" + line
        else:
            close()
            current = Block("para", i, i + 1, heading, line)
    close()
    if fence:  # an unclosed fence runs to the end of the file, as in Obsidian
        note.fences.append(Fence(fence_start, n, fence_lang))

    for k, sec in enumerate(sections):
        nxt = sections[k + 1 :]
        sec.own_end = nxt[0].start if nxt else n
        sec.end = next((s.start for s in nxt if sec.level and s.level <= sec.level), n) if sec.level else sec.own_end
    note.sections = sections
    note.blocks = blocks
    note.link_refs = links
    note.tags = list(dict.fromkeys(t.lstrip("#") for t in tags if t.lstrip("#")))
    return note
