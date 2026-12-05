"""Shared names (Task 2g): a rename or a new note never takes a name another note already has, unless asked.

Obsidian resolves a short link (`[[Notes]]`) by the note's name. Once two notes share that name, which one the link
reaches depends on a tie-break (same folder first, then the shorter path), so a later deletion or an outside move can
retarget it with no sign. `rename`, `create` and `draft` therefore refuse a name that another indexed note already
has, compared ignoring case as Obsidian does, and say which notes have it and which of their links would change
target or become ambiguous. Notes in folders the index skips (such as `Templates/`) don't count; neither do
aliases, which Obsidian doesn't resolve links through. The caller can go ahead with `--shared-name`.
"""

from __future__ import annotations

from praetorium.errors import AffectedLink, SharedName
from praetorium.index import VaultIndex
from praetorium.links import Resolver

__all__ = ["AffectedLink", "SharedName", "check", "same_name"]


def same_name(paths: list[str], path: str, moving: str | None = None) -> list[str]:
    """The notes among `paths` (other than `moving`) whose name is `path`'s, ignoring case."""
    name = path.rsplit("/", 1)[-1].lower()
    return sorted(
        p for p in paths if p != moving and p.lower().endswith(".md") and p.rsplit("/", 1)[-1].lower() == name
    )


def check(index: VaultIndex, path: str, moving: str | None = None) -> None:
    """Refuse (`SharedName`) to put a note at `path` (moving it from `moving`, or creating it) when another indexed
    note already has that name.

    A note that already has the name (audit 2g, L2) doesn't create the clash by moving: the refusal says it keeps the
    name shared and lists only the links the move would capture. Changing only the letter case of its path captures
    none (the tie-break compares folders and lengths first), so it is allowed unless it would."""
    files = index.file_paths()
    notes = same_name(files, path, moving)
    if not notes:
        return
    already = moving is not None and moving.rsplit("/", 1)[-1].lower() == path.rsplit("/", 1)[-1].lower()
    after = Resolver([path if p == moving else p for p in files] + ([] if moving else [path]))
    clashing = set(notes)
    links: list[AffectedLink] = []
    for link in index.all_links():
        if link.dest not in clashing or not link.target:
            continue
        src_after = path if link.src == moving else link.src
        if after.resolve(link.target, src_after) != link.dest:
            change = "captured"
        elif after.ambiguous(link.target) and not already:
            change = "ambiguous"
        else:
            continue
        links.append(AffectedLink(link.src, link.line, link.target, link.dest, change))
    if already and not links and moving is not None and moving.lower() == path.lower():
        return
    raise SharedName(path, notes, links, moved_from=moving if already else None)
