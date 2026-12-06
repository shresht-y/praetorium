"""Plan a rename: move a note and rewrite every link that would otherwise point somewhere else afterwards.

Obsidian's algorithm, made stricter:
1. Snapshot where every link in the vault resolves before the move (the index already holds this).
2. Resolve every link again against the file list *after* the move.
3. Any link whose destination would change gets its target rewritten to the shortest form that still reaches its
   old destination (or the moved note's new path). Only the target part of the link changes; its heading, block
   reference, alias, embed mark and even an escaped `\\|` stay byte-for-byte.

Step 3 covers more than links *to* the moved note: links inside it that were relative to its old folder, and
links elsewhere that the new name would now capture, are fixed too. Unresolved links are left alone (a link to a
note that didn't exist may start resolving to the new name, which is what its author meant).

A new name that other notes already have is refused unless asked for (`names.py`). When asked, every link to a
note with that name that would name more than one note gets the note's full path, as Obsidian writes it. Creating
a note with such a name (`plan_new_note`) rewrites links the same way.
"""

from __future__ import annotations

import posixpath
import re
from dataclasses import dataclass, field

from praetorium import names
from praetorium.errors import WriteRefused
from praetorium.index import LinkRow, VaultIndex
from praetorium.links import Resolver
from praetorium.parse import Link, parse_note

FORBIDDEN = set('\\:*?"<>|#^[]')
WIKI_TARGET = re.compile(r"(!?\[\[)((?:[^#|\]\\]|\\(?!\|))*)")
MD_TARGET_ANGLE = re.compile(r"(!?\[[^\]]*\]\(\s*<)([^#>]*)")
MD_TARGET = re.compile(r"(!?\[[^\]]*\]\(\s*)([^#)\s]*)")


class RenameRefused(WriteRefused):
    pass


@dataclass
class RenamePlan:
    old: str
    new: str
    moved_text: str
    rewrites: dict[str, str] = field(default_factory=dict)  # other notes: path -> new text
    originals: dict[str, str] = field(default_factory=dict)  # other notes: path -> text before
    link_count: int = 0
    shared_with: list[str] = field(default_factory=list)  # other notes with the new name (`--shared-name`)
    moved_from: str = ""  # the moved note's text the plan was built from (gate audit M2)


@dataclass
class LinkPlan:
    """The links a new note makes other notes rewrite (`create --shared-name`)."""

    rewrites: dict[str, str] = field(default_factory=dict)  # path -> new text
    originals: dict[str, str] = field(default_factory=dict)  # path -> text before
    link_count: int = 0
    shared_with: list[str] = field(default_factory=list)


@dataclass
class RenameResult:
    old: str
    new: str
    hash: str
    rewritten: list[str]
    links: int
    shared_with: list[str] = field(default_factory=list)  # other notes with the new name (`--shared-name`)


def normalize_path(raw: str, skip_dirs: set[str]) -> str:
    path = raw.strip().replace("\\", "/").strip("/")
    if not path.lower().endswith(".md"):
        path += ".md"
    parts = path.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise RenameRefused(f"'{raw}' isn't a plain vault path (no empty parts, '.' or '..').")
    if any(p.startswith(".") or p in skip_dirs for p in parts[:-1]) or parts[-1].startswith("."):
        raise RenameRefused(f"'{raw}' is inside a folder the vault doesn't index.")
    bad = sorted({c for p in parts for c in p} & FORBIDDEN)
    if bad:
        raise RenameRefused(f"A path can't contain {' '.join(bad)}.")
    return path


def _wiki_candidates(dest: str, written: str) -> list[str]:
    keep_ext = written.lower().endswith(".md") or not dest.lower().endswith(".md")
    full = dest if keep_ext else dest[:-3]
    name = full.rsplit("/", 1)[-1]
    return list(dict.fromkeys([name, full]))


def _md_candidates(dest: str, written: str, src: str) -> list[str]:
    folder = src.rsplit("/", 1)[0] if "/" in src else ""
    relative = posixpath.relpath(dest, folder or ".")
    root = dest
    return [relative, root] if written.startswith(".") else [root, relative]


def best_target(after: Resolver, link: LinkRow | Link, src: str, dest: str, *, unambiguous: bool = False) -> str:
    """The shortest target that reaches `dest` from `src`; with `unambiguous`, also one that names only `dest`
    (a note whose name is shared gets its full path, as Obsidian's "shortest path when possible" writes it)."""
    written = link.target
    options = _md_candidates(dest, written, src) if link.kind == "md" else _wiki_candidates(dest, written)
    for option in options:
        if after.resolve(option, src) == dest and not (unambiguous and after.ambiguous(option)):
            return option
    return options[-1]


def rewrite_target(raw: str, kind: str, target: str) -> str:
    """Replace only the target part of one link's source text."""
    if kind == "md":
        angle = MD_TARGET_ANGLE.match(raw)
        m = angle or MD_TARGET.match(raw)
        if m is None:
            return raw
        value = target if angle else target.replace(" ", "%20")
    else:
        m = WIKI_TARGET.match(raw)
        if m is None:
            return raw
        value = target
    return raw[: m.start(2)] + value + raw[m.end(2) :]


def plan_rename(index: VaultIndex, old: str, raw_new: str, *, shared_name: bool = False) -> RenamePlan:
    """Refuses a new name that another note already has (`names.SharedName`) unless `shared_name` is set."""
    new = normalize_path(raw_new, index.schema.skip_dirs)
    if new == old:
        raise RenameRefused(f"{old} is already at that path.")
    files = index.file_paths()
    clash = next((p for p in files if p.lower() == new.lower() and p != old), None)
    if clash:
        raise RenameRefused(f"{clash} already exists.")
    if not shared_name:
        names.check(index, new, moving=old)
    edits, shared = _plan_links(index, old, new, qualify=shared_name)
    plan = RenamePlan(old, new, _apply(index, edits, old), link_count=_count(edits), shared_with=shared)
    plan.moved_from = index.note(old).text
    for src in edits:
        if src != old:
            plan.originals[src] = index.note(src).text
            plan.rewrites[src] = _apply(index, edits, src)
    return plan


def plan_new_note(index: VaultIndex, new: str) -> LinkPlan:
    """The links to rewrite before a note is created at `new` with a name other notes have (`--shared-name`): the
    ones the new note would capture, and the ones that would reach their note only through the tie-break."""
    edits, shared = _plan_links(index, None, new, qualify=True)
    plan = LinkPlan(link_count=_count(edits), shared_with=shared)
    for src in edits:
        plan.originals[src] = index.note(src).text
        plan.rewrites[src] = _apply(index, edits, src)
    return plan


def qualify_own_links(index: VaultIndex, new: str, text: str) -> tuple[str, int]:
    """The text of a note about to be created at `new`, with a name other notes have (`--shared-name`), and how many
    of its own links it rewrote: a link that reached one of those notes before the write gets that note's full path
    if it would otherwise reach the new note itself, or reach its note only through the tie-break (audit 2g, L3)."""
    files = index.file_paths()
    shared = set(names.same_name(files, new))
    if not shared:
        return text, 0
    before, after = Resolver(files), Resolver([*files, new])
    note = parse_note(new, text)
    lines = list(note.lines)
    count = 0
    for link in sorted(note.link_refs, key=lambda ln: (ln.line, ln.start), reverse=True):
        dest = before.resolve(link.target, new) if link.target else None
        if dest is None or dest not in shared:
            continue
        if after.resolve(link.target, new) == dest and not after.ambiguous(link.target):
            continue
        target = best_target(after, link, new, dest, unambiguous=True)
        line, raw = lines[link.line], lines[link.line][link.start : link.end]
        lines[link.line] = line[: link.start] + rewrite_target(raw, link.kind, target) + line[link.end :]
        count += 1
    return "".join(lines), count


Edits = dict[str, list[tuple[int, int, int, str, str]]]  # source note -> (line, start, end, kind, new target)


def _plan_links(index: VaultIndex, old: str | None, new: str, *, qualify: bool) -> tuple[Edits, list[str]]:
    """The link rewrites for a note moving from `old` to `new`, or created at `new` (`old` None): every resolved
    link whose destination would otherwise change, and, with `qualify` (`--shared-name`) when other notes have the
    new name, every link to a note with that name that would name more than one note. Also returns those other notes.
    Without `qualify`, a rename the shared-name check let through (a case-only rename of a note whose name was
    already shared, audit 2g L2) leaves links that already depended on the tie-break as they are."""
    files = index.file_paths()
    paths_after = [new if p == old else p for p in files] + ([] if old else [new])
    after = Resolver(paths_after)
    shared = names.same_name(paths_after, new, moving=new) if qualify else []
    named = {new, *shared} if shared else set()
    edits: Edits = {}
    for link in index.all_links():
        if link.dest is None or not link.target:
            continue  # unresolved links stay as written; [[#Heading]] always means the note itself
        src_after = new if link.src == old else link.src
        dest_after = new if link.dest == old else link.dest
        qualify = dest_after in named
        if after.resolve(link.target, src_after) == dest_after and not (qualify and after.ambiguous(link.target)):
            continue
        target = best_target(after, link, src_after, dest_after, unambiguous=qualify)
        edits.setdefault(link.src, []).append((link.line - 1, link.start, link.end, link.kind, target))
    return edits, shared


def _count(edits: Edits) -> int:
    return sum(len(v) for v in edits.values())


def _apply(index: VaultIndex, edits: Edits, path: str) -> str:
    lines = list(index.note(path).lines)
    for line_no, start, end, kind, target in sorted(edits.get(path, []), key=lambda e: (e[0], e[1]), reverse=True):
        line = lines[line_no]
        lines[line_no] = line[:start] + rewrite_target(line[start:end], kind, target) + line[end:]
    return "".join(lines)
