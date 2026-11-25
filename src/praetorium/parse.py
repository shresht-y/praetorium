"""Parse one markdown note into frontmatter, sections, blocks and links, keeping line positions for minimal edits.

The frontmatter parser handles the YAML subset vaults use in practice: `key: scalar`, quoted strings, inline lists
(`[a, "b c"]`) and block lists (`- item`). Anything else is kept as its raw string and never rewritten.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
LIST_ITEM = re.compile(r"^([-*+]|\d+[.)])\s+")
FM_KEY = re.compile(r"^([A-Za-z0-9_][\w\-]*):(?:\s+(.*?))?\s*$")
FM_BLOCK_ITEM = re.compile(r"^\s*-\s+(.*?)\s*$")
BLOCK_ID = re.compile(r"\s\^([A-Za-z0-9-]+)\s*$")
WIKILINK = re.compile(r"!?\[\[([^\]|#^]+)")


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


@dataclass
class Note:
    path: str  # vault-relative, forward slashes
    text: str
    lines: list[str]  # with their line endings
    fm: dict = field(default_factory=dict)
    fm_keys: dict[str, int] = field(default_factory=dict)  # key -> line index
    fm_close: int = -1  # line index of the closing ---, or -1 without frontmatter
    sections: list[Section] = field(default_factory=list)
    blocks: list[Block] = field(default_factory=list)
    links: list[str] = field(default_factory=list)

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

    def prop(self, key: str) -> str | None:
        value = self.fm.get(key)
        return value if isinstance(value, str) else None

    def prop_list(self, key: str) -> list[str]:
        value = self.fm.get(key)
        if isinstance(value, list):
            return [str(v) for v in value]
        return [value] if isinstance(value, str) and value else []

    def section(self, heading: str) -> Section | None:
        wanted = heading.strip().lower()
        return next((s for s in self.sections if s.level and s.heading.lower() == wanted), None)

    def slice(self, start: int, end: int) -> str:
        return "".join(self.lines[start:end])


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
    if not lines or lines[0].rstrip("\r\n") != "---":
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


def parse_note(path: str, text: str) -> Note:
    note = Note(path=path, text=text, lines=text.splitlines(keepends=True))
    _parse_frontmatter(note)
    lines, n = note.lines, len(note.lines)
    sections = [Section("", 0, note.body_start)]
    blocks: list[Block] = []
    current: Block | None = None
    fence = ""

    def close() -> None:
        nonlocal current
        if current is not None:
            current.end = current.start + len(current.text.split("\n"))
            if m := BLOCK_ID.search(current.text.split("\n")[-1]):
                current.block_id = m.group(1)
            blocks.append(current)
            current = None

    for i in range(note.body_start, n):
        line = lines[i].rstrip("\r\n")
        if fence:
            if line.strip().startswith(fence):
                fence = ""
            continue
        if m := FENCE.match(line):
            close()
            fence = m.group(1)[0] * 3
            continue
        if m := HEADING.match(line):
            close()
            sections.append(Section(m.group(2), len(m.group(1)), i))
            continue
        if not line.strip():
            close()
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

    for k, sec in enumerate(sections):
        nxt = sections[k + 1:]
        sec.own_end = nxt[0].start if nxt else n
        sec.end = next((s.start for s in nxt if sec.level and s.level <= sec.level), n) if sec.level else sec.own_end
    note.sections = sections
    note.blocks = blocks
    note.links = list(dict.fromkeys(t.strip() for t in WIKILINK.findall(text)))
    return note
