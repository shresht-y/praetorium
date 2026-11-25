"""Find, load and resolve the notes of a vault."""

from __future__ import annotations

import os
import re
from pathlib import Path

from praetorium.parse import Note, parse_note
from praetorium.schema import Schema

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


def note_paths(vault: Path, schema: Schema) -> list[str]:
    skip = schema.skip_dirs
    found = []
    for root, dirs, files in os.walk(vault):
        dirs[:] = sorted(d for d in dirs if d not in skip and not d.startswith("."))
        found += [(Path(root) / n).relative_to(vault).as_posix() for n in sorted(files) if n.endswith(".md")]
    return found


def load_note(vault: Path, rel: str) -> Note:
    return parse_note(rel, read_text(vault / rel))


def load_all(vault: Path, schema: Schema) -> list[Note]:
    return [load_note(vault, rel) for rel in note_paths(vault, schema)]


def split_ref(ref: str) -> tuple[str, str | None, str | None]:
    """'Note#Heading' -> ('Note', 'Heading', None); 'Note#^id' or 'Note^id' -> ('Note', None, 'id')."""
    name, _, sub = ref.partition("#")
    sub = sub.strip()
    if sub.startswith("^"):
        return name.strip(), None, sub[1:].strip() or None
    if not sub and (m := BLOCK_REF.search(name)):
        return name[: m.start()].strip(), None, m.group(1)
    return name.strip(), (sub or None), None


def resolve(notes: list[Note], ref: str) -> Note:
    """Resolve a vault path (with or without .md), a note title, or an alias. Paths win over titles over aliases."""
    key = ref.strip().replace("\\", "/").removesuffix(".md").lower()
    tiers = [
        [n for n in notes if n.path.removesuffix(".md").lower() == key],
        [n for n in notes if n.title.lower() == key],
        [n for n in notes if key in (a.lower() for a in n.prop_list("aliases"))],
    ]
    for matches in tiers:
        if len(matches) == 1:
            return matches[0]
        if matches:
            raise AmbiguousNote(ref, [m.path for m in matches])
    raise NoteNotFound(f"No note matches '{ref}'. Try `prae search` to find it.")
