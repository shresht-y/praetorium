"""The engine's access tokens: a small file outside the vault, holding one line per token.

Each line is `<sha256 of the token> <created> <label>`. The token itself is shown once, by `praetoriumd token new`,
and never stored, so the file doesn't hand anyone access. The file may hold several tokens at once, which is how
a token is rotated without a restart: add a new one, move the clients to it, then revoke the old one. The engine
re-reads the file whenever it changes.

Default location: `$PRAETORIUM_TOKEN_FILE`, else `%APPDATA%\\praetorium\\tokens` on Windows, else
`$XDG_CONFIG_HOME/praetorium/tokens` (`~/.config/praetorium/tokens`). The file is created owner-only on POSIX, and
so is its folder if `praetoriumd` creates it, on Windows too (an ACL: see private.py). A folder that already exists,
such as a home folder, is left alone.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import sys
import threading
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from praetorium.errors import UsageError
from praetorium.private import private_dir

PREFIX = "prae_"
ID_LEN = 8  # how much of the digest names a token in listings and `revoke`


def default_path() -> Path:
    if env := os.environ.get("PRAETORIUM_TOKEN_FILE"):
        return Path(env).expanduser()
    if sys.platform == "win32" and (appdata := os.environ.get("APPDATA")):
        return Path(appdata) / "praetorium" / "tokens"
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "praetorium" / "tokens"


def digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Entry:
    digest: str
    created: str
    label: str

    @property
    def id(self) -> str:
        return self.digest[:ID_LEN]


def _parse(text: str) -> list[Entry]:
    entries = []
    for line in text.splitlines():
        parts = line.strip().split(maxsplit=2)
        if len(parts) >= 2 and not parts[0].startswith("#") and len(parts[0]) == 64:
            entries.append(Entry(parts[0].lower(), parts[1], parts[2] if len(parts) > 2 else ""))
    return entries


class TokenStore:
    """The token file, re-read when its modification time or size changes. Thread-safe."""

    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self._stamp: tuple[int, int] | None = None
        self._entries: list[Entry] = []

    def entries(self) -> list[Entry]:
        with self._lock:
            try:
                st = self.path.stat()
            except FileNotFoundError:
                self._stamp, self._entries = None, []
                return []
            stamp = (st.st_mtime_ns, st.st_size)
            if stamp != self._stamp:
                self._entries = _parse(self.path.read_text(encoding="utf-8"))
                self._stamp = stamp
            return list(self._entries)

    def check(self, token: str) -> Entry | None:
        """The entry this token matches, compared in constant time; None if it matches none."""
        if not token:
            return None
        presented = digest(token)
        found = None
        for entry in self.entries():
            if hmac.compare_digest(presented, entry.digest):
                found = entry  # no early return: every entry is compared
        return found

    # --- managing the file (praetoriumd token …) ---------------------------------------------------------------
    def _write(self, entries: list[Entry]) -> None:
        if not self.path.parent.exists():
            with suppress(FileExistsError):  # made meanwhile, by another `token new`: checked like any other
                private_dir(self.path.parent)  # owner-only, on Windows too; never someone's existing folder
        tmp = self.path.with_name(self.path.name + ".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write("# praetoriumd access tokens: sha256, created, label. Managed by `praetoriumd token`.\n")
            f.writelines(f"{e.digest} {e.created} {e.label}".rstrip() + "\n" for e in entries)
        os.replace(tmp, self.path)

    def new(self, label: str = "") -> tuple[str, Entry]:
        """Make a token, store its digest, and return the token: the only time it is ever shown."""
        token = PREFIX + secrets.token_urlsafe(32)
        created = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        entry = Entry(digest(token), created, " ".join(label.split()))
        self._write([*self.entries(), entry])
        return token, entry

    def revoke(self, which: str) -> list[Entry]:
        """Remove the token whose id (or a longer prefix of its digest) is `which`, or whose label is `which`.
        Returns what was removed. A name that fits more than one token is refused, so nothing is revoked by
        accident."""
        entries = self.entries()
        by_id = len(which) >= ID_LEN
        gone = [e for e in entries if (by_id and e.digest.startswith(which.lower())) or e.label == which]
        if len(gone) > 1:
            raise UsageError(
                f"'{which}' names {len(gone)} tokens ({', '.join(e.id for e in gone)}). Revoke them one at a time "
                "by id."
            )
        if gone:
            self._write([e for e in entries if e not in gone])
        return gone
