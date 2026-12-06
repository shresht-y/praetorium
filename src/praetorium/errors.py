"""Errors every write path raises; the CLI maps them to exit codes (docs/cli.md)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


class WriteRefused(Exception):
    """The write would break the schema, the note changed since the caller read it, or the request is invalid."""


class StoppedPartway(WriteRefused):
    """A write that had already changed other notes when it failed (`create --shared-name` qualifying links).
    `rewritten` lists them: the refusal logged for it carries the list, so git sync's commit message still names the
    agent on each of those notes (audit 2g, M2)."""

    def __init__(self, message: str, rewritten: list[str]):
        super().__init__(message)
        self.rewritten = rewritten


class LockTimeout(Exception):
    """A lock stayed held past the caller's timeout."""


class LeaseRefused(WriteRefused):
    """A lease request is invalid: a bad TTL, over the per-session cap, or a token that is unknown or expired."""


class LeaseHeld(LockTimeout):
    """Someone else holds a lease on the target, or is queued for it ahead of the caller.

    `holders` are the conflicting leases as anyone may see them (no tokens); `queued` is how many writers are
    ahead; `waited` is how long the caller waited first (0 without `--wait`).
    """

    def __init__(self, message: str, holders: list[dict[str, Any]], queued: int, waited: float):
        super().__init__(message)
        self.holders = holders
        self.queued = queued
        self.waited = waited


class UsageError(Exception):
    """The request itself is wrong: a missing argument, a bad option, a section or block that doesn't exist."""


class WaitCancelled(Exception):
    """A wait was abandoned before it ended: the engine's client went away, or the engine is stopping."""


# --- shared names (Task 2g, names.py) ----------------------------------------------------------------------------
@dataclass(frozen=True)
class AffectedLink:
    """A link to a note with the shared name that the write would retarget (`captured`) or leave reaching its note
    only through Obsidian's tie-break (`ambiguous`)."""

    note: str  # the note the link is written in, as it is now
    line: int  # 1-based
    target: str  # as written
    dest: str  # the note it reaches now
    change: str  # "captured" or "ambiguous"

    def to_json(self) -> dict[str, Any]:
        return {"note": self.note, "line": self.line, "target": self.target, "dest": self.dest, "change": self.change}


class SharedName(WriteRefused):
    """The write would give a note a name other notes already have. `notes` are those notes; `links` are the links
    to them that the write would capture or make ambiguous. `moved_from` is set when the note being moved already
    has the name (audit 2g, L2): the move keeps the name shared, and `links` holds only the captured ones."""

    def __init__(self, path: str, notes: list[str], links: list[AffectedLink], moved_from: str | None = None):
        self.path = path
        self.notes = notes
        self.links = links
        self.moved_from = moved_from
        super().__init__(_message(path, notes, links, moved_from))

    def to_json(self) -> dict[str, Any]:
        out = {"path": self.path, "shared_with": self.notes, "links": [ln.to_json() for ln in self.links]}
        return {**out, "moved_from": self.moved_from} if self.moved_from else out

    @classmethod
    def from_json(cls, payload: dict[str, Any]) -> SharedName:
        """The refusal again, from `to_json()`'s fields (an engine's 409 body, in client mode)."""
        links = [
            AffectedLink(str(ln["note"]), int(ln["line"]), str(ln["target"]), str(ln["dest"]), str(ln["change"]))
            for ln in payload.get("links") or []
        ]
        moved = payload.get("moved_from")
        notes = [str(n) for n in payload["shared_with"]]
        return cls(str(payload["path"]), notes, links, str(moved) if moved else None)


MAX_NAMED = 10  # notes named in a refusal's text; `--json` lists every link (audit 2g, L4)


def _counts(links: list[AffectedLink]) -> str:
    """How many of `links` each note holds: the first `MAX_NAMED` notes, then how many more."""
    per_note: dict[str, int] = {}
    for link in links:
        per_note[link.note] = per_note.get(link.note, 0) + 1
    named = [f"{note} ({n})" for note, n in sorted(per_note.items())]
    if len(named) > MAX_NAMED:
        more = len(named) - MAX_NAMED
        return ", ".join(named[:MAX_NAMED]) + f" and {more} more note{'s' if more != 1 else ''} (--json lists them all)"
    return ", ".join(named)


def _message(path: str, notes: list[str], links: list[AffectedLink], moved_from: str | None = None) -> str:
    name = path.rsplit("/", 1)[-1].removesuffix(".md")
    ending = (
        " Pick another name, or rerun with --shared-name (the tools' `shared_name`) to go ahead and qualify every "
        "ambiguous link with its note's full path, as Obsidian does."
    )
    if moved_from is not None:  # the name is shared already: say what the move changes (audit 2g, L2)
        head = f"{moved_from} already shares its name with {', '.join(notes)}, and {path} keeps it shared."
        if links:
            n = len(links)
            body = f" {n} link{'s' if n != 1 else ''} would reach the moved note instead: {_counts(links)}."
        else:
            body = f" No link would change which note it reaches, but [[{name}]] still depends on Obsidian's tie-break."
        return head + body + ending
    head = f"{path} would share its name with {', '.join(notes)}."
    if links:
        counts = _counts(links)
        captured = sum(1 for link in links if link.change == "captured")
        what = f"{len(links)} link{'s' if len(links) != 1 else ''} to {'them' if len(notes) > 1 else 'it'} would "
        if captured == len(links):
            what += "reach the new note instead"
        elif captured:
            what += f"change which note they reach ({captured}) or depend on Obsidian's tie-break"
        else:
            what += "depend on Obsidian's tie-break"
        body = f" {what}: {counts}."
    else:
        body = f" No link would change today, but any [[{name}]] written later would be ambiguous."
        # A note at the vault root is reached by its path from anywhere, so [[name]] always means it and is never
        # ambiguous; it's the other notes that links must name in full (audit of the 2g live check, G1).
        root = next((n for n in [*notes, path] if "/" not in n), None)
        if root is not None:
            others = ", ".join(n for n in [*notes, path] if n != root)
            body = (
                f" No link would change today: [[{name}]] {'will reach' if root == path else 'keeps reaching'} {root},"
                f" at the vault root, and a link to {others} will need its full path."
            )
    return head + body + ending
