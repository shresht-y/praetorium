"""One-time migrations (PLAN.md, owner decision 2): a stable `id` on every note, a block ID on every bullet.

A migration is planned before it is applied. The plan lists every line it would change, before and after, and has a
hash: of its kind and, per note, the file's hash and each change. Applying takes that hash and plans again under
the vault lock (`Store.migrate`), so a note changed since the dry run, or a new note that now needs a change, gives
another hash and the migration is refused. IDs come from each note's path and text, never from chance, so the same
files always give the same plan.

A change only inserts: an `id:` line in the frontmatter, or ` ^b-7f3a` at the end of a list item's own last line
(before its child items, which are list items of their own in Obsidian). Every other byte stays as it was. A file
that isn't valid UTF-8 is skipped: decoding it would change bytes nobody meant to change.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

from praetorium.errors import WriteRefused
from praetorium.parse import BOM, LIST_ITEM, Note, content_hash, parse_note

KINDS = ("note-ids", "block-ids")
EMPTY_ITEM = ("", "[ ]", "[x]", "[X]")  # list items with no text get no ID


def new_block_id(taken: set[str], seed: str | None = None) -> str:
    """`b-` and 4 hex digits, not in `taken` (the note's IDs, lower-case). Derived from `seed` when given, so a
    migration plans the same IDs every time; random otherwise."""
    attempt = 0
    while True:
        digest = hashlib.sha256(f"{seed}\0{attempt}".encode()).hexdigest() if seed is not None else uuid.uuid4().hex
        candidate = "b-" + digest[: 4 if attempt < 64 else 8]  # a note with thousands of IDs gets longer ones
        if candidate not in taken:
            return candidate
        attempt += 1


def _note_id(seed: str, taken: set[str]) -> str:
    attempt = 0
    while (candidate := "n-" + hashlib.sha256(f"{seed}\0{attempt}".encode()).hexdigest()[:8]) in taken:
        attempt += 1
    return candidate


@dataclass(frozen=True)
class Change:
    line: int  # 1-based, in the file as it is now
    before: str | None  # the line as it is; None when the change inserts lines before `line`
    after: str  # what takes its place (several lines for a new frontmatter block)


@dataclass
class NotePlan:
    path: str
    old: str
    new: str
    changes: list[Change]

    @property
    def hash(self) -> str:
        return content_hash(self.old)


@dataclass
class Plan:
    kind: str
    notes: list[NotePlan] = field(default_factory=list)
    done: int = 0  # notes that need nothing
    skipped: list[tuple[str, str]] = field(default_factory=list)  # (path, why)
    duplicates: dict[str, list[str]] = field(default_factory=dict)  # note-ids: an id that several notes carry

    @property
    def changes(self) -> int:
        return sum(len(n.changes) for n in self.notes)

    @property
    def hash(self) -> str:
        shape = [self.kind, [[n.path, n.hash, [[c.line, c.before, c.after] for c in n.changes]] for n in self.notes]]
        return content_hash(json.dumps(shape, ensure_ascii=False))


def _read(vault: Path, path: str) -> str:
    """The file's text, exactly: UnicodeDecodeError for a file that isn't UTF-8, rather than replacing bytes."""
    return (vault / path).read_bytes().decode("utf-8")


def plan(kind: str, vault: Path, paths: Iterable[str]) -> Plan:
    """What the migration would change in these notes (vault-relative paths), read from the files as they are."""
    if kind not in KINDS:
        raise ValueError(f"Unknown migration '{kind}'. Known: {', '.join(KINDS)}.")
    result = Plan(kind)
    notes: list[Note] = []
    for path in sorted(paths):
        try:
            notes.append(parse_note(path, _read(vault, path)))
        except UnicodeDecodeError as exc:
            result.skipped.append((path, f"not UTF-8 (byte {exc.start}); left as it is"))
        except OSError as exc:
            result.skipped.append((path, f"can't be read ({exc.strerror or exc}); left as it is"))
    planned = _note_ids(notes, result) if kind == "note-ids" else _block_ids(notes)
    for note, changes in planned:
        if changes:
            result.notes.append(NotePlan(note.path, note.text, _apply(note, changes), changes))
        else:
            result.done += 1
    return result


def _note_ids(notes: list[Note], result: Plan) -> list[tuple[Note, list[Change]]]:
    owners: dict[str, list[str]] = {}
    for note in notes:
        if note.id:
            owners.setdefault(note.id, []).append(note.path)
    result.duplicates = {i: p for i, p in sorted(owners.items()) if len(p) > 1}
    taken = set(owners)
    out: list[tuple[Note, list[Change]]] = []
    for note in notes:
        if note.id:
            out.append((note, []))
            continue
        if "id" in note.fm_keys:  # `id:` empty, or a list: a person's doing, so a person should settle it
            result.skipped.append((note.path, f"its `id` (line {note.fm_keys['id'] + 1}) is empty or a list"))
            continue
        new_id = _note_id(f"{note.path}\0{note.hash}", taken)
        taken.add(new_id)
        if note.fm_close < 0:
            out.append((note, [Change(1, None, f"---\nid: {new_id}\n---")]))
        else:
            out.append((note, [Change(2, None, f"id: {new_id}")]))
    return out


def _block_ids(notes: list[Note]) -> list[tuple[Note, list[Change]]]:
    return [(note, _id_changes(note, seeded=True)) for note in notes]


def _id_changes(note: Note, *, seeded: bool, within: tuple[int, int] | None = None) -> list[Change]:
    """A block ID for each list item without one (those starting in lines [start, end) when `within` is given).
    Seeded IDs come from the note's path and text, so a plan is the same every time; else they are random."""
    taken = {b.block_id.lower() for b in note.blocks if b.block_id}
    changes = []
    for block in note.blocks:
        if block.kind != "bullet" or block.block_id:
            continue
        if within is not None and not within[0] <= block.start < within[1]:
            continue
        own = block.text.split("\n")[: block.id_line - block.start + 1]
        if len(own) == 1 and LIST_ITEM.sub("", own[0], count=1).strip() in EMPTY_ITEM:
            continue
        new_id = new_block_id(taken, f"{note.path}\0{block.start}\0{block.text}" if seeded else None)
        taken.add(new_id)
        line = note.lines[block.id_line].rstrip("\r\n")
        changes.append(Change(block.id_line + 1, line, f"{line} ^{new_id}"))
    return changes


def with_block_ids(path: str, text: str, within: tuple[int, int] | None = None) -> str:
    """`text` with a new block ID on each list item that has none, as `append` gives its bullet: what `create`,
    `draft` and `write` put in a note keeps the migration's rule that every bullet has an ID (Task 2f gate, G8).
    `within` limits it to items starting in lines [start, end) (0-based), such as the section a `write` replaced."""
    note = parse_note(path, text)
    counts: dict[str, int] = {}
    for block in note.blocks:
        if block.block_id:
            counts[block.block_id.lower()] = counts.get(block.block_id.lower(), 0) + 1
    for block in note.blocks:  # an ID the new text brings must stay unique in the note, as `append` keeps it (L3)
        inside = within is None or within[0] <= block.start < within[1]
        if inside and block.block_id and counts[block.block_id.lower()] > 1:
            raise WriteRefused(
                f"{path} would have two blocks ending in ^{block.block_id}. Leave the ID off the new bullet: it "
                "gets one of its own."
            )
    changes = _id_changes(note, seeded=False, within=within)
    return _apply(note, changes) if changes else text


def _apply(note: Note, changes: list[Change]) -> str:
    """The note's text with the changes made; every change only inserts, which this checks."""
    lines = list(note.lines)
    nl = note.newline
    for change in sorted(changes, key=lambda c: c.line, reverse=True):
        at = change.line - 1
        if change.before is None:
            rows = [row + nl for row in change.after.split("\n")]
            if at == 0 and lines and lines[0].startswith(BOM):  # the byte-order mark stays first in the file
                lines[0], rows[0] = lines[0][len(BOM) :], BOM + rows[0]
            lines[at:at] = rows
            continue
        current = lines[at]
        body = current.rstrip("\r\n")
        if body != change.before or not change.after.startswith(body):
            raise AssertionError(f"{note.path} line {change.line} isn't what the plan read")  # a bug, not input
        lines[at] = change.after + current[len(body) :]
    return "".join(lines)
