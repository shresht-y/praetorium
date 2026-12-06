"""Resolve link targets to vault files the way Obsidian does.

For a link written in `source`, `target` resolves to the first of:
1. a path from the vault root, as written or with `.md` added;
2. a path relative to the source note's folder (`./x`, `../x`, or a bare name next to the source);
3. a file whose path ends with the target (so `[[SQLite]]` and `[[Knowledge/SQLite]]` both find
   `Knowledge/SQLite.md`). When several match, the one in the source's folder wins, then the shortest path,
   then alphabetical order.

Matching ignores case. A target with no match is unresolved and stays its own graph node. An empty target
(`[[#Heading]]`) points at the source note itself.
"""

from __future__ import annotations

import posixpath
from collections import defaultdict
from collections.abc import Iterable


def _folder(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


class Resolver:
    def __init__(self, paths: Iterable[str]):
        """`paths`: every vault file (notes and attachments), vault-relative with forward slashes."""
        self.exact: dict[str, str] = {}
        self.by_name: dict[str, list[str]] = defaultdict(list)
        for p in sorted(paths):
            low = p.lower()
            self.exact.setdefault(low, p)
            self.by_name[low.rsplit("/", 1)[-1]].append(p)

    def _keys(self, target: str) -> list[str]:
        low = target.lower()
        return [low] if low.endswith(".md") else [low + ".md", low]

    def resolve(self, target: str, source: str) -> str | None:
        target = target.strip().replace("\\", "/")
        if not target:
            return source
        if target.startswith("/"):
            target = target.lstrip("/")
        keys = self._keys(target)
        for key in keys:
            if key in self.exact:
                return self.exact[key]
        folder = _folder(source)
        for key in keys:
            rel = posixpath.normpath(posixpath.join(folder.lower(), key)) if folder else posixpath.normpath(key)
            if rel != ".." and not rel.startswith("../") and rel in self.exact:  # "..notes.md" is a name
                return self.exact[rel]
        if target.startswith(("./", "../")):
            return None
        for key in keys:
            name = key.rsplit("/", 1)[-1]
            suffix = "/" + key
            candidates = [p for p in self.by_name.get(name, []) if ("/" + p.lower()).endswith(suffix)]
            if candidates:
                return min(candidates, key=lambda p: (_folder(p) != folder, len(p), p.count("/"), p))
        return None

    def ambiguous(self, target: str) -> bool:
        """Whether `target` names more than one file: no file has that path from the vault root, and several
        files' paths end with it (two notes called Notes). Such a link reaches its note only through the
        tie-break above, wherever it is written from. A path relative to the source (`./x`, `../x`) is never
        ambiguous."""
        target = target.strip().replace("\\", "/").lstrip("/")
        if not target or target.startswith(("./", "../")):
            return False
        keys = self._keys(target)
        if any(key in self.exact for key in keys):
            return False
        for key in keys:
            suffix = "/" + key
            found = [p for p in self.by_name.get(key.rsplit("/", 1)[-1], []) if ("/" + p.lower()).endswith(suffix)]
            if found:
                return len(found) > 1
        return False
