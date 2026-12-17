"""Edit frontmatter line by line: only the keys being changed are rewritten; every other byte stays as it was.

Values are strings or lists of strings, written in the restricted YAML subset the parser reads (`parse.py`).
`format_value` quotes only when the parser would otherwise read the value differently, so dates stay unquoted
and Obsidian keeps seeing them as dates.
"""

from __future__ import annotations

import re
from collections.abc import Mapping

from praetorium.errors import WriteRefused
from praetorium.parse import BOM, FM_BLOCK_ITEM, FM_KEY, Note, parse_value

Value = str | list[str]
KEY = re.compile(r"^[A-Za-z0-9_][\w\-]*$")
_SPECIAL_START = tuple("[]{}&*!|>'\"%@`#,?:-")


class FrontmatterError(WriteRefused):
    pass


def _needs_quotes(text: str, in_list: bool) -> bool:
    if not text or text != text.strip() or text.startswith(_SPECIAL_START):
        return True
    if ": " in text or " #" in text or text.endswith(":"):
        return True
    return in_list and any(c in text for c in ",[]\"'")


def _quote(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def format_value(value: Value) -> str:
    if isinstance(value, list):
        return "[" + ", ".join(_quote(v) if _needs_quotes(v, True) else v for v in value) + "]"
    return _quote(value) if _needs_quotes(value, False) else value


def check_value(key: str, value: Value | None) -> None:
    if not KEY.match(key):
        raise FrontmatterError(f"'{key}' isn't a valid property name (letters, digits, _ and -).")
    if value is None:
        return
    items = value if isinstance(value, list) else [value]
    for item in items:
        if not isinstance(item, str):
            raise FrontmatterError(f"Property '{key}' must be text or a list of text.")
        if "\n" in item or "\r" in item:
            raise FrontmatterError(f"Property '{key}' must be one line.")
    if parse_value(format_value(value)) != value:  # a value the parser can't read back would corrupt the note
        raise FrontmatterError(f"Property '{key}' can't be stored as written: {value!r}.")


def _key_span(note: Note, key: str) -> tuple[int, int, str | None]:
    """(first line, end line exclusive, block-list item indent or None) of a key and its block-list items."""
    start = note.fm_keys[key]
    end, indent = start + 1, None
    raw = FM_KEY.match(note.lines[start].rstrip("\r\n"))
    if raw and not raw.group(2):
        while end < note.fm_close and FM_BLOCK_ITEM.match(note.lines[end].rstrip("\r\n")):
            if indent is None:
                line = note.lines[end]
                indent = line[: len(line) - len(line.lstrip())]
            end += 1
    return start, end, indent


def _goes_on(note: Note, end: int) -> bool:
    """Whether a value goes on past `end`, the lines the parser reads: the next line that is neither blank nor a
    comment isn't a key, so it continues the value (a string or flow list written over lines, a block scalar, a
    nested mapping). The parser reads only the first line of these, so editing one would leave the rest behind."""
    for line in note.lines[end : note.fm_close]:
        text = line.rstrip("\r\n")
        if text.strip() and not text.lstrip().startswith("#"):
            return not FM_KEY.match(text)
    return False


def _render(key: str, value: Value, nl: str, block_indent: str | None) -> list[str]:
    if isinstance(value, list) and block_indent is not None and value:
        items = [f"{block_indent}- {_quote(v) if _needs_quotes(v, False) else v}{nl}" for v in value]
        return [f"{key}:{nl}", *items]
    return [f"{key}: {format_value(value)}{nl}"]


def edit(note: Note, changes: Mapping[str, Value | None]) -> tuple[list[str], int]:
    """New lines for the note with `changes` applied (None removes a key), and the first line that changed.

    Existing keys are rewritten where they stand, keeping a block list a block list. New keys go at the end of the
    frontmatter, in the order given. A note without frontmatter gets one.
    """
    for key, value in changes.items():
        check_value(key, value)
    nl = note.newline
    lines = list(note.lines)
    if note.fm_close < 0:
        added = [line for k, v in changes.items() if v is not None for line in _render(k, v, nl, None)]
        if not added:
            return lines, 0
        bom = BOM if lines and lines[0].startswith(BOM) else ""  # the byte-order mark must stay first in the file
        if bom:
            lines[0] = lines[0][len(BOM) :]
        return [bom + "---" + nl, *added, "---" + nl, *lines], 1
    edits: list[tuple[int, int, list[str]]] = []
    appended: list[str] = []
    for key, value in changes.items():
        if key in note.fm_keys:
            start, end, indent = _key_span(note, key)
            if _goes_on(note, end):  # until the parser reads these (live check, Task 3e): refused, never corrupted
                raise FrontmatterError(
                    f"Property '{key}' is written over several lines, which the engine can't edit yet without breaking "
                    "the note: change it in an editor."
                )
            edits.append((start, end, [] if value is None else _render(key, value, nl, indent)))
        elif value is not None:
            appended += _render(key, value, nl, None)
    if appended:
        edits.append((note.fm_close, note.fm_close, appended))
    for start, end, new in sorted(edits, key=lambda e: e[0], reverse=True):
        lines[start:end] = new
    first = min((e[0] for e in edits), default=0)
    return lines, first
