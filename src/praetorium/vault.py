"""Reading note files, addressing errors, and splitting `Note#Heading` / `Note#^block` references."""

from __future__ import annotations

import re
from pathlib import Path

BLOCK_REF = re.compile(r"\^([A-Za-z0-9-]+)$")


class NoteNotFound(LookupError):
    pass


class AmbiguousNote(LookupError):
    def __init__(self, ref: str, candidates: list[str]):
        super().__init__(
            f"'{ref}' matches {len(candidates)} notes: " + ", ".join(candidates) + ". Use the vault path to pick one."
        )
        self.candidates = candidates


def read_text(path: Path) -> str:
    with open(path, encoding="utf-8", errors="replace", newline="") as f:
        return f.read()


def split_ref(ref: str) -> tuple[str, str | None, str | None]:
    """'Note#Heading' -> ('Note', 'Heading', None); 'Note#^id' or 'Note^id' -> ('Note', None, 'id').

    A heading path stays whole: 'Note#Parent#Child' -> ('Note', 'Parent#Child', None), which `Note.section` finds."""
    name, _, sub = ref.partition("#")
    sub = sub.strip()
    if sub.startswith("^"):
        return name.strip(), None, sub[1:].strip() or None
    if not sub and (m := BLOCK_REF.search(name)):
        return name[: m.start()].strip(), None, m.group(1)
    return name.strip(), (sub or None), None
