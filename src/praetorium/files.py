"""Vault files the engine may serve: images, for agents' avatars and for images embedded in notes (Task 3b).
Standard library only.

A vault path is servable when each of its segments is a plain name (no `.` or `..`, no hidden name, no separator,
drive, `:` or NUL), no folder in it is one the index skips (the schema's `skip_dirs`, any letter case), and its
extension is one of `IMAGE_TYPES`. These are the files the index lists, less every type but images.
"""

from __future__ import annotations

import os
from collections.abc import Iterable

# File types served, by extension, with fixed content types (`mimetypes` reads the Windows registry). SVG can hold
# scripts: the server sends it with a sandboxing Content-Security-Policy, so they never run in the hub's origin.
IMAGE_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
}
UNSAFE_IN_NAME = frozenset("/\\:\x00")  # in a path segment: separators, a drive or a stream, NUL


def version(st: os.stat_result) -> str:
    """A file's version tag, from its modification time and size: the `/files` ETag (quoted there) and a profile's
    `avatar_version`, so a replaced image gets a new tag."""
    return f"{st.st_mtime_ns:x}-{st.st_size:x}"


def plain_segment(name: str) -> bool:
    """One plain file or folder name: not `.` or `..`, not hidden, and without separators, `:` or NUL."""
    return bool(name) and not name.startswith(".") and not set(name) & UNSAFE_IN_NAME and name.isprintable()


def servable(path: str, skip_dirs: Iterable[str]) -> bool:
    """Whether the vault-relative `path` (forward slashes) names a file the engine may serve. Checks the text
    only: the server also checks the file on disk (that it exists, and resolves inside the vault)."""
    parts = path.split("/")
    skipped = {d.casefold() for d in skip_dirs}
    if not all(plain_segment(p) for p in parts) or any(p.casefold() in skipped for p in parts[:-1]):
        return False
    name = parts[-1]
    dot = name.rfind(".")
    return dot > 0 and name[dot:].lower() in IMAGE_TYPES


def content_type(path: str) -> str:
    """The content type a servable path is sent with."""
    return IMAGE_TYPES[path[path.rfind(".") :].lower()]
