"""Browser sign-in sessions (Task 3a; docs/http-api.md, "Signing in from a browser"). Standard library only.

A browser gives the token once (`POST /session`) and gets a cookie holding a random session secret. The engine keeps
a small file next to the token file, named after it (`<token file>.sessions`, see `sessions_path`), one line per
session: `<sha256 of the secret> <digest of the token it was
signed in with> <created> <expires>` (Unix seconds). The secret itself is never stored, so the file, like the token
file, doesn't hand anyone access.

- **Lifetime:** `SESSION_S` (30 days) from sign-in, persisted, so an engine restart keeps browsers signed in.
- **Revoking the token ends its sessions at once:** every check also asks the token file whether the token a session
  came from is still there.
- **Sign-out** removes the session's line.
- **At most `MAX_SESSIONS`:** a new sign-in drops expired and revoked sessions first, then the oldest.

The file is shared by every engine that uses the same token file (as the token file is), and re-read when it
changes. Two engines signing browsers in at the same instant may lose one of the two lines: that browser signs in
again.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from praetorium.tokens import Entry, TokenStore

COOKIE_PREFIX = "praetorium_session"


def cookie_name(port: int) -> str:
    """The sign-in cookie's name for the engine on `port`. Browsers scope a cookie by host, not port, so one name
    shared by every engine on a host would let a sign-in to one replace the other's (audit M1)."""
    return f"{COOKIE_PREFIX}_{port}"


SESSION_S = 30 * 86400  # how long a sign-in lasts (owner decision 2026-12-06)
MAX_SESSIONS = 64  # sessions kept at once; a new sign-in beyond it drops the oldest


HEADER = "# praetoriumd browser sessions: sha256 of the secret, token digest, created, expires."


class ForeignSessionsFile(Exception):
    """The sessions file's path holds a file that isn't a sessions file: the engine won't replace it (audit L2)."""


def sessions_path(token_file: Path) -> Path:
    """Where the sessions for `token_file` are kept: beside it, named after it, so a token file in a shared folder
    doesn't claim a generic name there (audit L2)."""
    return token_file.with_name(token_file.name + ".sessions")


def _digest(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Session:
    digest: str  # sha256 of the session secret
    token: str  # digest of the token it was signed in with
    created: int
    expires: int


def _parse(text: str) -> list[Session]:
    sessions = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 4 and len(parts[0]) == 64 and len(parts[1]) == 64 and not parts[0].startswith("#"):
            try:
                sessions.append(Session(parts[0].lower(), parts[1].lower(), int(parts[2]), int(parts[3])))
            except ValueError:
                continue  # a damaged line is dropped, as the token file's are
    return sessions


class SessionStore:
    """The sessions file, re-read when it changes. Thread-safe. `clock` is injectable for tests."""

    def __init__(self, path: Path, tokens: TokenStore, clock: Callable[[], float] = time.time):
        self.path = path
        self.tokens = tokens
        self.clock = clock
        self._lock = threading.Lock()
        self._stamp: tuple[int, int] | None = None
        self._sessions: list[Session] = []

    def _load(self) -> list[Session]:
        try:
            st = self.path.stat()
        except FileNotFoundError:
            self._stamp, self._sessions = None, []
            return []
        stamp = (st.st_mtime_ns, st.st_size)
        if stamp != self._stamp:
            self._sessions = _parse(self.path.read_text(encoding="utf-8"))
            self._stamp = stamp
        return list(self._sessions)

    def _write(self, sessions: list[Session]) -> None:
        try:
            with self.path.open(encoding="utf-8", errors="replace") as f:
                first = f.readline().rstrip("\r\n")
        except FileNotFoundError:
            first = HEADER
        if first not in (HEADER, ""):
            raise ForeignSessionsFile(
                f"{self.path.name}, beside the token file, isn't a praetoriumd sessions file, and the engine won't "
                "replace it. Move it away, or use another token file."
            )
        # a name of its own: another engine sharing the token folder may be writing at the same moment
        tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(HEADER + "\n")
            f.writelines(f"{s.digest} {s.token} {s.created} {s.expires}\n" for s in sessions)
        os.replace(tmp, self.path)
        self._stamp = None  # read it back next time, whatever its stamp

    def _valid(self, sessions: list[Session], now: float) -> list[Session]:
        """The sessions that haven't expired and whose token hasn't been revoked."""
        valid = {e.digest for e in self.tokens.entries()}
        return [s for s in sessions if s.expires > now and s.token in valid]

    def start(self, entry: Entry) -> tuple[str, Session]:
        """Sign a browser in with the token `entry` names. Returns the secret for its cookie (the only time it
        exists outside the browser) and the session."""
        secret = secrets.token_urlsafe(32)
        now = int(self.clock())
        session = Session(_digest(secret), entry.digest, now, now + SESSION_S)
        with self._lock:
            kept = sorted(self._valid(self._load(), now), key=lambda s: s.created)[-(MAX_SESSIONS - 1) :]
            self._write([*kept, session])
        return secret, session

    def check(self, secret: str) -> Session | None:
        """The session this secret opens, compared in constant time; None if it has none, has expired, or its token
        has been revoked."""
        if not secret:
            return None
        presented = _digest(secret)
        with self._lock:
            sessions = self._load()
        found = None
        for session in sessions:
            if hmac.compare_digest(presented, session.digest):
                found = session  # no early return: every entry is compared
        if found is None or not self._valid([found], self.clock()):
            return None
        return found

    def end(self, secret: str) -> bool:
        """Sign out: remove the session this secret opens. Returns whether there was one."""
        presented = _digest(secret)
        with self._lock:
            sessions = self._load()
            kept = [s for s in sessions if not hmac.compare_digest(presented, s.digest)]
            if len(kept) == len(sessions):
                return False
            self._write(kept)
        return True
