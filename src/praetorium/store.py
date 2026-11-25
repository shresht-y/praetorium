"""Writes in direct mode: a vault-wide lock, schema checks, minimal line edits and atomic replacement.

Every operation re-reads the note under the lock, so concurrent writers never lose each other's changes.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from praetorium import events
from praetorium.parse import Note, parse_note
from praetorium.schema import Schema
from praetorium.vault import read_text

LOCK_TIMEOUT_S = 10.0
LOCK_STALE_S = 60.0  # a lock older than this belongs to a crashed writer and is broken


class WriteRefused(Exception):
    """The write would break the schema, or the note changed since the caller read it."""


class LockTimeout(Exception):
    pass


@dataclass
class WriteResult:
    path: str
    section: str
    line: int  # 1-based line that was added or changed
    hash: str


@contextmanager
def vault_lock(vault: Path, timeout: float = LOCK_TIMEOUT_S, stale: float = LOCK_STALE_S):
    state = vault / ".praetorium"
    state.mkdir(exist_ok=True)
    lock = state / "write.lock"
    deadline = time.monotonic() + timeout
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                age = time.time() - lock.stat().st_mtime
            except FileNotFoundError:
                continue
            if age > stale:
                # rename first, so two writers can't both break the same stale lock and delete a fresh one
                with suppress(FileNotFoundError):
                    os.replace(lock, state / f"write.lock.stale-{uuid.uuid4().hex}")
                continue
            if time.monotonic() > deadline:
                raise LockTimeout(f"The vault write lock is held ({_holder(lock)}). Try again shortly.") from None
            time.sleep(0.02)
            continue
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({**events.identity(), "pid": os.getpid(), "since": time.time()}, f)
        break
    try:
        yield
    finally:
        with suppress(FileNotFoundError):
            lock.unlink()
        for old in state.glob("write.lock.stale-*"):
            with suppress(OSError):
                old.unlink()


def _holder(lock: Path) -> str:
    try:
        info = json.loads(lock.read_text(encoding="utf-8"))
        return f"by {info.get('agent', '?')}, pid {info.get('pid', '?')}"
    except (OSError, ValueError):
        return "holder unknown"


def atomic_write(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    with open(tmp, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    for attempt in range(25):  # Windows refuses os.replace while another program has the file open
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.02 * (attempt + 1))
    tmp.unlink(missing_ok=True)
    raise WriteRefused(f"{path.name} stayed locked by another program; nothing was written.")


def check_bullet(text: str, schema: Schema) -> str:
    """Return the bullet's text without a leading list marker, or refuse it with a fix-it message."""
    text = text.strip()
    if text.startswith(("- ", "* ")):
        text = text[2:].lstrip()
    if not text:
        raise WriteRefused("The bullet is empty.")
    if "\n" in text or "\r" in text:
        raise WriteRefused("A bullet must be one line. Split it into separate bullets.")
    if not schema.bullet_pattern.match(text):
        raise WriteRefused(
            "A bullet must start with a date or task ID, e.g. '2026-11-24: ...' or 'Task 033: ...' "
            f"(pattern {schema.bullet_pattern.pattern})."
        )
    words = len(text.split())
    if words > schema.max_words:
        raise WriteRefused(
            f"The bullet has {words} words; the limit is {schema.max_words}. "
            "Say less, or link to a note with the detail."
        )
    return text


def _set_updated(note: Note, lines: list[str], today: str) -> None:
    if note.fm_close < 0:
        return
    nl = note.newline
    if "updated" in note.fm_keys:
        lines[note.fm_keys["updated"]] = f"updated: {today}{nl}"
    else:
        lines.insert(note.fm_close, f"updated: {today}{nl}")


class Store:
    def __init__(self, vault: Path, schema: Schema, index=None):
        self.vault = vault
        self.schema = schema
        self._index = index

    @property
    def index(self):
        if self._index is None:
            from praetorium.index import open_index

            self._index = open_index(self.vault, self.schema)
        return self._index

    def _locked_note(self, ref: str, if_match: str | None) -> Note:
        self.index.refresh()
        path = self.index.resolve(ref)
        fresh = parse_note(path, read_text(self.vault / path))
        if if_match and fresh.hash != if_match:
            raise WriteRefused(
                f"{path} changed since you read it (hash {fresh.hash}, you had {if_match}). Read it again, then retry."
            )
        return fresh

    def _commit(self, note: Note, lines: list[str], kind: str, section: str, line: int, **detail) -> WriteResult:
        text = "".join(lines)
        atomic_write(self.vault / note.path, text)
        result = WriteResult(note.path, section, line, parse_note(note.path, text).hash)
        # the file is written; the index is only a cache, and the next refresh catches up if this one fails
        with suppress(OSError, sqlite3.Error):
            self.index.refresh(force=[note.path])
        events.record(self.vault, kind, note.path, section, hash=result.hash, line=line, **detail)
        return result

    def _refuse(self, op: str, ref: str, exc: Exception) -> None:
        events.record(self.vault, "refused", ref, None, op=op, reason=str(exc))

    def append(
        self, ref: str, section: str, bullet: str, if_match: str | None = None, today: str | None = None
    ) -> WriteResult:
        today = today or date.today().isoformat()
        try:
            text = check_bullet(bullet, self.schema)
            with vault_lock(self.vault):
                note = self._locked_note(ref, if_match)
                nl, lines = note.newline, list(note.lines)
                if lines and not lines[-1].endswith(("\n", "\r")):
                    lines[-1] += nl
                sec = note.section(section)
                if sec is not None:
                    last = max((i for i in range(sec.start + 1, sec.own_end) if lines[i].strip()), default=sec.start)
                    at = last + 1
                    lines.insert(at, f"- {text}{nl}")
                    name = sec.heading
                else:
                    at, name = self._new_section(note, lines, section, text)
                _set_updated(note, lines, today)
                shift = 1 if note.fm_close >= 0 and "updated" not in note.fm_keys else 0
                return self._commit(note, lines, "append", name, at + 1 + shift, text=text)
        except (WriteRefused, LookupError) as exc:
            self._refuse("append", ref, exc)
            raise

    def _new_section(self, note: Note, lines: list[str], section: str, text: str) -> tuple[int, str]:
        fixed = self.schema.headings_for(note.prop("type"))
        canonical = next((h for h in fixed if h.lower() == section.strip().lower()), None)
        if canonical is None:
            have = ", ".join(s.heading for s in note.sections if s.level) or "none"
            allowed = ", ".join(fixed) or "none"
            raise WriteRefused(
                f"{note.path} has no section '{section}'. Its sections: {have}. "
                f"Fixed sections for type '{note.prop('type')}': {allowed}."
            )
        nl = note.newline
        later = [h.lower() for h in fixed[fixed.index(canonical) + 1 :]]
        before = next((s for s in note.sections if s.level == 2 and s.heading.lower() in later), None)
        block = [f"## {canonical}{nl}", f"- {text}{nl}", nl]
        if before is not None:
            at = before.start
        else:
            at = len(lines)
            while at > note.body_start and not lines[at - 1].strip():
                at -= 1
            del lines[at:]
            block = [nl, *block[:-1]]
        lines[at:at] = block
        return at + block.index(f"- {text}{nl}"), canonical

    def supersede(
        self, ref: str, match: str, now_true: str, if_match: str | None = None, today: str | None = None
    ) -> WriteResult:
        today = today or date.today().isoformat()
        marker = self.schema.superseded_marker
        try:
            now_true = now_true.strip()
            if not now_true or "\n" in now_true:
                raise WriteRefused("Say in one line what is true now.")
            if not match.strip():
                raise WriteRefused("--match needs some text from the bullet to supersede.")
            with vault_lock(self.vault):
                note = self._locked_note(ref, if_match)
                hits = [b for b in note.blocks if b.kind == "bullet" and match.lower() in b.text.lower()]
                if not hits:
                    raise WriteRefused(f"No bullet in {note.path} contains '{match}'.")
                if len(hits) > 1:
                    lines_at = ", ".join(str(b.start + 1) for b in hits)
                    raise WriteRefused(
                        f"{len(hits)} bullets in {note.path} contain '{match}' (lines {lines_at}). "
                        "Use a longer --match."
                    )
                block = hits[0]
                if marker in block.text.split("\n")[0]:
                    raise WriteRefused(f"That bullet (line {block.start + 1}) is already superseded.")
                lines = list(note.lines)
                head = lines[block.start]
                body = head.rstrip("\r\n")
                lines[block.start] = f"{body} {marker} {today}:** {now_true}{head[len(body) :] or note.newline}"
                _set_updated(note, lines, today)
                shift = 1 if note.fm_close >= 0 and "updated" not in note.fm_keys else 0
                return self._commit(
                    note, lines, "supersede", block.section, block.start + 1 + shift, match=match, text=now_true
                )
        except (WriteRefused, LookupError) as exc:
            self._refuse("supersede", ref, exc)
            raise
