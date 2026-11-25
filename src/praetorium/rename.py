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
"""

from __future__ import annotations

import posixpath
import re
from dataclasses import dataclass, field

from praetorium.errors import WriteRefused
from praetorium.index import LinkRow, VaultIndex
from praetorium.links import Resolver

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


@dataclass
class RenameResult:
    old: str
    new: str
    hash: str
    rewritten: list[str]
    links: int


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


def best_target(after: Resolver, link: LinkRow, src: str, dest: str) -> str:
    written = link.target
    options = _md_candidates(dest, written, src) if link.kind == "md" else _wiki_candidates(dest, written)
    for option in options:
        if after.resolve(option, src) == dest:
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


def plan_rename(index: VaultIndex, old: str, raw_new: str) -> RenamePlan:
    new = normalize_path(raw_new, index.schema.skip_dirs)
    if new == old:
        raise RenameRefused(f"{old} is already at that path.")
    files = index.file_paths()
    clash = next((p for p in files if p.lower() == new.lower() and p != old), None)
    if clash:
        raise RenameRefused(f"{clash} already exists.")
    after = Resolver([new if p == old else p for p in files])

    edits: dict[str, list[tuple[int, int, int, str]]] = {}
    for link in index.all_links():
        if link.dest is None or not link.target:
            continue  # unresolved links stay as written; [[#Heading]] always means the note itself
        src_after = new if link.src == old else link.src
        dest_after = new if link.dest == old else link.dest
        if after.resolve(link.target, src_after) == dest_after:
            continue
        target = best_target(after, link, src_after, dest_after)
        edits.setdefault(link.src, []).append((link.line - 1, link.start, link.end, link.kind + "\0" + target))

    def apply(path: str) -> str:
        lines = list(index.note(path).lines)
        for line_no, start, end, packed in sorted(edits.get(path, []), key=lambda e: (e[0], e[1]), reverse=True):
            kind, target = packed.split("\0", 1)
            line = lines[line_no]
            lines[line_no] = line[:start] + rewrite_target(line[start:end], kind, target) + line[end:]
        return "".join(lines)

    plan = RenamePlan(old, new, apply(old), link_count=sum(len(v) for v in edits.values()))
    for src in edits:
        if src != old:
            plan.originals[src] = index.note(src).text
            plan.rewrites[src] = apply(src)
    return plan
