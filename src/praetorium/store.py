"""Every write operation (PLAN.md, "Writes"): a vault-wide lock, schema checks, minimal line edits, atomic
replacement, a version in the history, a fresh index and an event.

Every operation re-reads the note under the lock, so concurrent writers never lose each other's changes. Leases
(`leases.py`) say who may write where: `append`, `supersede`, `set-props` and `rename` are let through only when
nobody else holds or awaits their scope (queueing up to `wait` seconds first), and `write` needs a lease of its own.
"""

from __future__ import annotations

import os
import re
import sqlite3
import time
import uuid
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import TypeVar

from praetorium import events, frontmatter, migrate, names
from praetorium.checks import check_note, new_violations
from praetorium.errors import LeaseHeld, LeaseRefused, LockTimeout, StoppedPartway, WriteRefused
from praetorium.frontmatter import Value
from praetorium.history import History
from praetorium.index import VaultIndex, open_index
from praetorium.leases import (
    MIN_WAIT_S,
    NO_WAIT_HINT,
    WAIT_HINT,
    Leases,
    Scope,
    frontmatter_scope,
    scope_for,
    scope_of,
)
from praetorium.locks import LOCK_TIMEOUT_S, vault_lock
from praetorium.parse import BLOCK_ID, Block, Note, parse_note
from praetorium.rename import LinkPlan, RenameResult, plan_new_note, plan_rename, qualify_own_links
from praetorium.schema import Schema
from praetorium.vault import read_text

__all__ = [
    "REVIEW_POLICY",
    "LeaseHeld",
    "LeaseRefused",
    "LockTimeout",
    "RenameResult",
    "Store",
    "WriteRefused",
    "WriteResult",
    "vault_lock",
]


@dataclass
class WriteResult:
    path: str
    section: str
    line: int  # 1-based line that was added or changed
    hash: str
    block: str | None = None  # append: the new bullet's block ID
    # create --shared-name, when other notes have the name: those notes, the notes whose links were qualified, how many
    shared_with: list[str] | None = None
    rewritten: list[str] | None = None
    links: int = 0
    own_links: int = 0  # links in the new note's own text given their note's full path (audit 2g, L3)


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
    raise WriteRefused(f"{path.name} stayed locked by another program, so it wasn't written.")


def check_bullet(text: str, schema: Schema, *, dated: bool = True) -> str:
    """Return the bullet's text without a leading list marker, or refuse it with a fix-it message. `dated`: it must
    also start with a date or task ID (the note's type sets `dated_bullets`)."""
    text = text.strip()
    if text.startswith(("- ", "* ")):
        text = text[2:].lstrip()
    if not text:
        raise WriteRefused("The bullet is empty.")
    if "\n" in text or "\r" in text:
        raise WriteRefused("A bullet must be one line. Split it into separate bullets.")
    if dated and not schema.bullet_pattern.match(text):
        raise WriteRefused(
            "A bullet must start with a date or task ID, e.g. '2026-11-24: ...' or 'Task 033: ...' "
            f"(pattern {schema.bullet_pattern.pattern})."
        )
    words = len(BLOCK_ID.sub("", text).split())  # a block ID isn't a word (audit 2f L3)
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


# Which operations a person should look at before they count (PLAN.md, "Writes"). Phase 4's review queue reads
# this flag from the version history; until then it is recorded on every version and event.
REVIEW_POLICY: dict[str, bool] = {
    "append": False,
    "supersede": False,
    "set-props": False,
    "write": True,
    "create": True,
    "draft": False,  # promotion out of the drafts folder is the review
    "rename": True,
    "migration": False,  # the owner approved its dry run, line by line, before it could run
}
PROTECTED_PROPS = ("id", "updated")  # the engine owns these
TITLE_FORBIDDEN = set('\\/:*?"<>|#^[]')  # unsafe in file names, or meaningful inside Obsidian links
PLAN_TRIES = 3  # plans a multi-note rewrite may make before a note that keeps changing on disk is refused
PlanT = TypeVar("PlanT")


def new_note_id() -> str:
    return "n-" + uuid.uuid4().hex[:8]


Scopes = Callable[[Note], list[Scope]]
Guard = Callable[[Note], None]  # a type's own rule for one write: raises WriteRefused, or returns


class Store:
    def __init__(self, vault: Path, schema: Schema, index: VaultIndex | None = None, leases: Leases | None = None):
        self.vault = vault
        self.schema = schema
        self._index = index
        self.leases = leases or Leases(vault)

    @property
    def index(self) -> VaultIndex:
        if self._index is None:
            self._index = open_index(self.vault, self.schema)
        return self._index

    # --- shared write path -------------------------------------------------------------------------------------
    def _locked_note(
        self,
        ref: str,
        if_match: str | None,
        scopes: Scopes | None = None,
        ticket: int | None = None,
        *,
        guard: Guard | None = None,
    ) -> Note:
        """Re-read the note under the vault lock; refuse it if it changed since the caller's read, or if someone
        else holds a lease on `scopes(note)` or queued for one before the caller's `ticket`. `guard` holds the
        note's type's own rules for this write (a fixed body, `editable_props`): checked first, since no new read and
        no wait for a lease can make the write allowed (audit 3i M2)."""
        self.index.sync()  # cheap: _op refreshed before taking the lock; this picks up commits since then
        path = self.index.resolve(ref)
        fresh = parse_note(path, read_text(self.vault / path))
        self._report_outside(path, fresh.hash)
        if guard is not None:
            guard(fresh)
        if if_match and fresh.hash != if_match:
            raise WriteRefused(
                f"{path} changed since you read it (hash {fresh.hash}, you had {if_match}). Read it again, then retry."
            )
        if scopes is not None:
            self.leases.admit(scopes(fresh), ticket=ticket)
        return fresh

    def _plan_on_disk(self, op: str, make: Callable[[], PlanT], planned: Callable[[PlanT], dict[str, str]]) -> PlanT:
        """Under the vault lock: a plan for a write that rewrites several notes, made on their text as it is on
        disk, not as the index last saw it (issue #14). `planned` gives the text the plan was built from for each
        note it rewrites. A note an outside editor changed since the index's refresh is re-read and the plan made
        again, so the write keeps the edit, and `_report_outside` then records it. A note that keeps changing, or
        can't be read, is refused.

        Each plan is made in one index snapshot (gate audit M3): another connection's refresh (the engine's watcher,
        another worker) could otherwise pair link positions from one version of a note with the text of another.
        The writes then check each note again just before writing it (`_unchanged`, gate audit M1)."""
        stale: list[str] = []
        for _ in range(PLAN_TRIES):
            with self.index.snapshot():
                plan = make()
                base = planned(plan)
            stale = sorted(path for path, text in base.items() if _on_disk(self.vault / path) != text)
            if not stale:
                return plan
            self.index.refresh(force=stale)
        raise WriteRefused(
            f"{', '.join(stale)} kept changing on disk while the {op} was planned. Nothing was written; try again."
        )

    def _unchanged(self, op: str, planned: dict[str, str]) -> None:
        """Just before a multi-note write's first change: refuse it, with nothing written, if an outside editor
        changed one of its notes since the plan was checked (gate audit M1)."""
        changed = sorted(path for path, text in planned.items() if _on_disk(self.vault / path) != text)
        if changed:
            raise WriteRefused(
                f"{', '.join(changed)} changed on disk while the {op} was being written. Nothing was written; "
                "try again."
            )

    def _still_as_planned(self, path: str, text: str) -> None:
        """Just before one note of a multi-note write is rewritten, after others were: if an outside editor changed
        it meanwhile, record the edit and refuse, so the caller stops partway instead of writing over it (gate audit
        M1). What's left is the instant between this read and the write, which no lock shared with outside editors
        can close."""
        now = _on_disk(self.vault / path)
        if now == text:
            return
        if now is not None:
            self._report_outside(path, parse_note(path, now).hash)
        raise WriteRefused(f"{path} changed on disk just before it was rewritten, so it was left as it is.")

    def _report_outside(self, path: str, digest: str) -> None:
        """Under the vault lock, before a write changes `path`: if the file holds text Praetorium doesn't know (an
        outside edit the watcher hasn't recorded yet), record that edit now, before the write's own version, or the
        write would absorb it without a trace (audit 2d M1). A note with no record at all can't be judged."""
        with suppress(OSError, sqlite3.Error), History(self.vault) as history:
            known = history.known_contents([path]).get(path)
            if known is not None and digest not in known:
                history.record_outside_change(path, digest, "write")

    def _check(self, before: Note | None, after: Note, drafts_ok: bool = False) -> None:
        old = check_note(before, self.schema, drafts_ok=drafts_ok) if before is not None else []
        added = new_violations(old, check_note(after, self.schema, drafts_ok=drafts_ok))
        if added:
            raise WriteRefused(" ".join(v.message for v in added))

    def _finish(
        self,
        before: Note | None,
        new_text: str,
        op: str,
        section: str,
        line: int,
        *,
        path: str | None = None,
        drafts_ok: bool = False,
        **detail: object,
    ) -> WriteResult:
        """Check, write, version, reindex and log one note. Runs under the vault lock."""
        path = path or (before.path if before else "")
        after = parse_note(path, new_text)
        if before is not None and self.schema.fixed_body(before.prop("type")) and _body(before) != _body(after):
            raise WriteRefused(self._fixed_body_message(before, op))  # whatever the operation (Task 3i)
        self._check(before, after, drafts_ok)
        target = self.vault / path
        target.parent.mkdir(parents=True, exist_ok=True)
        atomic_write(target, new_text)
        review = REVIEW_POLICY[op]
        self._version(path, after, before, op, review, section=section, line=line)
        with suppress(OSError, sqlite3.Error):  # the index is a cache: the next refresh catches up
            self.index.refresh(force=[path])
        events.record(self.vault, op, path, section or None, hash=after.hash, line=line, review=review, **detail)
        return WriteResult(path, section, line, after.hash)

    def _version(self, path: str, after: Note, before: Note | None, op: str, review: bool, **detail: object) -> None:
        # the file is already written and is the source of truth; losing a history row loses attribution only
        with suppress(OSError, sqlite3.Error), History(self.vault) as history:
            history.record_version(
                path,
                note_id=after.id,
                before=(before.text, before.hash) if before else None,
                after=(after.text, after.hash),
                op=op,
                review=review,
                **detail,
            )

    def _body_guard(self, op: str) -> Guard:
        """Refuses `op`, a write that changes the body, on a note whose type fixes it."""

        def guard(note: Note) -> None:
            if self.schema.fixed_body(note.prop("type")):
                raise WriteRefused(self._fixed_body_message(note, op))

        return guard

    def _props_guard(self, changes: dict[str, Value | None]) -> Guard:
        """Refuses a set-props that changes a property its note's type doesn't let it change (`editable_props`)."""

        def guard(note: Note) -> None:
            note_type = note.prop("type")
            editable = self.schema.editable_props(note_type)
            fixed = sorted(k for k in changes if editable is not None and k not in editable)
            if not fixed:
                return
            may = f"may change only its {', '.join(editable)}" if editable else "can't change any of its properties"
            raise WriteRefused(
                f"{note.path} is a '{note_type}' note: set-props {may}, not {', '.join(fixed)}. "
                f"Create a new {note_type} if this one is wrong."
            )

        return guard

    def _guard_now(self, ref: str, guard: Guard) -> None:
        """At the start of an operation, under the lock: the type's rules on the note as indexed, so they answer
        before the operation's other checks. `_locked_note` checks again on the note as it is on disk."""
        with suppress(LookupError):  # the operation reports a note it can't find itself
            guard(self.index.note(self.index.resolve(ref)))

    def _fixed_body_message(self, note: Note, op: str) -> str:
        note_type = note.prop("type")
        editable = self.schema.editable_props(note_type)
        props = f" Only its properties change, with set-props: {', '.join(editable)}." if editable else ""
        return (
            f"{note.path} is a '{note_type}' note, and its body is fixed once created, so {op} can't change it. "
            f"Cite it from another note's bullet instead (Source: [[{note.title}]]), or create a new {note_type}."
            f"{props}"
        )

    def _refuse(self, op: str, ref: str, exc: Exception, cause: str = "check") -> None:
        extra = {"rewritten": exc.rewritten} if isinstance(exc, StoppedPartway) else {}
        events.record(self.vault, "refused", ref, None, op=op, reason=str(exc), cause=cause, **extra)

    @contextmanager
    def _op(self, op: str, ref: str, scopes: Scopes | None = None, wait: float = 0.0) -> Iterator[int | None]:
        """Run one operation under the vault lock, logging a refusal before re-raising it. Yields the operation's
        queue ticket, if it waited for one.

        The index is refreshed *before* the lock is taken: a refresh after a large change (a git pull, a first
        build) can take long, and writers shouldn't queue behind it. For the same reason a writer that may `wait`
        for a lease queues before taking the lock, and keeps its ticket until the write has landed: inside the lock
        the operation checks again with that ticket (`_locked_note`), so nobody who queued after it can have
        slipped in while it waited for the lock. Inside the lock, operations re-read the files they change, so they
        never act on a stale index row.

        `wait` bounds the whole wait, the queue and the write lock together (to within `MIN_WAIT_S`): the lock gets
        whatever the queue left.
        """
        with suppress(OSError, sqlite3.Error):
            self.index.refresh()
        ticket = None
        deadline = self.leases.clock.now() + wait
        try:
            if wait > 0 and scopes is not None:
                ticket = self._queue(ref, scopes, wait)
            timeout = max(deadline - self.leases.clock.now(), MIN_WAIT_S) if wait > 0 else LOCK_TIMEOUT_S
            with vault_lock(self.vault, timeout):
                yield ticket
        except (WriteRefused, LookupError) as exc:
            self._refuse(op, ref, exc)
            raise
        except LeaseHeld as exc:  # someone else's lease: logged too, or the refusal leaves a gap in the log (L3)
            self._refuse(op, ref, exc, "lease")
            raise
        finally:
            if ticket is not None:
                self.leases.leave(ticket)

    def _queue(self, ref: str, scopes: Scopes, wait: float) -> int | None:
        try:
            wanted = scopes(self.index.note(self.index.resolve(ref)))
        except (WriteRefused, LookupError):
            return None  # the operation itself reports this, under the lock
        return self.leases.reserve(wanted, wait=wait)

    # --- append and supersede ----------------------------------------------------------------------------------
    def append(
        self,
        ref: str,
        section: str,
        bullet: str,
        if_match: str | None = None,
        today: str | None = None,
        *,
        wait: float = 0.0,
    ) -> WriteResult:
        """Add a bullet at the end of a section. Its lease scope is the section (the whole note when the section
        has to be created)."""
        today = today or date.today().isoformat()

        guard = self._body_guard("append")

        def scopes(note: Note) -> list[Scope]:
            guard(note)  # refused before any wait in the queue (audit 3i M2)
            sec = note.section(section)
            return [scope_of(note, sec) if sec else scope_for(note)]

        with self._op("append", ref, scopes, wait) as ticket:
            self._guard_now(ref, guard)
            text = check_bullet(bullet, self.schema, dated=False)
            note = self._locked_note(ref, if_match, scopes, ticket, guard=guard)
            if self.schema.dated_bullets(note.prop("type")):  # not a profile's duties, or a catalog's links
                check_bullet(text, self.schema)
            taken = {b.block_id.lower() for b in note.blocks if b.block_id}
            if m := BLOCK_ID.search(text):
                block = m.group(1)
                if block.lower() in taken:
                    raise WriteRefused(f"{note.path} already has a block ^{block}. Leave the ID off: append adds one.")
                line_text, text = text, text[: m.start()].rstrip()
            else:
                block = migrate.new_block_id(taken)
                line_text = f"{text} ^{block}"
            nl, lines = note.newline, list(note.lines)
            if lines and not lines[-1].endswith(("\n", "\r")):
                lines[-1] += nl
            sec = note.section(section)
            if sec is not None:
                last = max((i for i in range(sec.start + 1, sec.own_end) if lines[i].strip()), default=sec.start)
                at = last + 1
                lines.insert(at, f"- {line_text}{nl}")
                name = sec.heading
            else:
                at, name = self._new_section(note, lines, section, line_text)
            _set_updated(note, lines, today)
            shift = 1 if note.fm_close >= 0 and "updated" not in note.fm_keys else 0
            result = self._finish(note, "".join(lines), "append", name, at + 1 + shift, text=text, block=block)
            result.block = block
            return result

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
        self,
        ref: str,
        match: str,
        now_true: str,
        if_match: str | None = None,
        today: str | None = None,
        *,
        wait: float = 0.0,
    ) -> WriteResult:
        """Mark the one bullet containing `match` superseded. Its lease scope is the bullet's section."""
        today = today or date.today().isoformat()
        marker = self.schema.superseded_marker

        guard = self._body_guard("supersede")

        def scopes(note: Note) -> list[Scope]:
            guard(note)  # refused before any wait in the queue (audit 3i M2)
            return [scope_of(note, note.section_at(_one_bullet(note, match).start))]

        with self._op("supersede", ref, scopes, wait) as ticket:
            self._guard_now(ref, guard)
            now_true = now_true.strip()
            if not now_true or "\n" in now_true:
                raise WriteRefused("Say in one line what is true now.")
            if not match.strip():
                raise WriteRefused("--match needs some text from the bullet to supersede.")
            note = self._locked_note(ref, if_match, scopes, ticket, guard=guard)
            block = _one_bullet(note, match)
            if marker in block.text.split("\n")[0]:
                raise WriteRefused(f"That bullet (line {block.start + 1}) is already superseded.")
            lines = list(note.lines)
            head = lines[block.start]
            body = head.rstrip("\r\n")
            ending = head[len(body) :] or note.newline
            added = f" {marker} {today}:** {now_true}"
            if m := BLOCK_ID.search(body):  # the block ID must stay last on the line, or links to it break
                lines[block.start] = f"{body[: m.start()]}{added}{body[m.start() :]}{ending}"
            else:
                lines[block.start] = f"{body}{added}{ending}"
            _set_updated(note, lines, today)
            shift = 1 if note.fm_close >= 0 and "updated" not in note.fm_keys else 0
            return self._finish(
                note, "".join(lines), "supersede", block.section, block.start + 1 + shift, match=match, text=now_true
            )

    # --- properties --------------------------------------------------------------------------------------------
    def set_props(
        self,
        ref: str,
        changes: dict[str, Value | None],
        if_match: str | None = None,
        today: str | None = None,
        *,
        wait: float = 0.0,
    ) -> WriteResult:
        """Change frontmatter keys (None removes one), editing only their lines, and bump `updated`.

        Its lease scope is the frontmatter, which only a lease on the whole note contains."""
        today = today or date.today().isoformat()

        guard = self._props_guard(changes)

        def scopes(note: Note) -> list[Scope]:
            guard(note)  # refused before any wait in the queue (audit 3i M2)
            return [frontmatter_scope(note)]

        with self._op("set-props", ref, scopes, wait) as ticket:
            self._guard_now(ref, guard)
            if not changes:
                raise WriteRefused("Give at least one key=value to set.")
            protected = [k for k in changes if k in PROTECTED_PROPS]
            if protected:
                raise WriteRefused(f"{', '.join(protected)} can't be set by hand; the engine manages them.")
            note = self._locked_note(ref, if_match, scopes, ticket, guard=guard)
            lines, first = frontmatter.edit(note, {**changes, "updated": today})
            return self._finish(note, "".join(lines), "set-props", "", first + 1, props=dict(changes))

    # --- new notes ---------------------------------------------------------------------------------------------
    def _folder_for(self, note_type: str, folder: str | None) -> str:
        if folder is not None:
            return folder.strip().replace("\\", "/").strip("/")
        concrete = [f for f in self.schema.folders_for(note_type) if not f.endswith("/*")]
        if len(concrete) == 1:
            return concrete[0]
        options = ", ".join(self.schema.folders_for(note_type)) or "any"
        raise WriteRefused(f"Pass --folder for a '{note_type}' note (allowed: {options}).")

    def _template(self, note_type: str) -> Note | None:
        named = self.schema.template_for(note_type)
        candidates = [named] if named else [f"Templates/{note_type}.md", f"Templates/{note_type.capitalize()}.md"]
        for rel in candidates:
            if rel and (self.vault / rel).is_file():
                return parse_note(rel, read_text(self.vault / rel))
        return None

    def _render_new(self, note_type: str, title: str, props: dict[str, Value], body: str | None, today: str) -> str:
        template = self._template(note_type)
        fill = {"title": title, "date": today}
        if template is not None:
            head = parse_note("new.md", _fill(template.slice(0, template.body_start), fill))
            # Only the template's headings: its body text (placeholders, example bullets, comments) is guidance for
            # people, and an example bullet would break the schema or pass for knowledge (Task 2f gate, G7).
            kept = [template.lines[s.start].rstrip("\r\n") for s in template.sections if s.level]
            nl = template.newline
            template_body = _fill((nl * 2).join(kept) + nl, fill) if kept else ""
        else:
            head, template_body = parse_note("new.md", ""), ""
        if body is None:
            if template_body.strip():
                body = template_body
            else:
                headings = "".join(f"\n## {h}\n" for h in self.schema.headings_for(note_type))
                body = f"# {title}\n{headings}"
        lines, _ = frontmatter.edit(head, props)
        text = "".join(lines)
        text = text if text.endswith("\n") else text + "\n"
        return text + body.lstrip("\n") if body.strip() else text

    def create(
        self,
        note_type: str,
        title: str,
        *,
        props: dict[str, Value] | None = None,
        body: str | None = None,
        folder: str | None = None,
        draft: bool = False,
        today: str | None = None,
        shared_name: bool = False,
    ) -> WriteResult:
        """A new note from the type's template (`Templates/<Type>.md`) or its fixed headings, with a fresh `id`.

        Drafts go to the schema's drafts folder with `status: draft`; everything else needs a summary. A title
        another note already has is refused (`names.py`) unless `shared_name` is set.
        """
        today = today or date.today().isoformat()
        op = "draft" if draft else "create"
        props = dict(props or {})
        with self._op(op, title):
            if note_type not in self.schema.types:
                raise WriteRefused(f"Unknown type '{note_type}'. Known types: {', '.join(sorted(self.schema.types))}.")
            clean = title.strip()
            bad = sorted(set(clean) & TITLE_FORBIDDEN)
            if not clean or bad or clean.startswith("."):
                shown = " ".join(bad or sorted(TITLE_FORBIDDEN))
                raise WriteRefused(f"A title can't be empty, start with '.', or contain any of: {shown}.")
            protected = [k for k in props if k in PROTECTED_PROPS]
            if protected:
                raise WriteRefused(f"{', '.join(protected)} can't be set by hand; the engine manages them.")
            if "type" in props:  # it would override --type, and the checks made for it (audit 3i L1)
                raise WriteRefused("Give the note's type with --type, not as a property.")
            if not draft and not str(props.get("summary", "")).strip():
                raise WriteRefused("A new note needs a summary (--prop summary=...); drafts may leave it out.")
            if self.schema.fixed_body(note_type) and not (body or "").strip():
                raise WriteRefused(
                    f"A '{note_type}' note's body is fixed once created, so give it now: --body TEXT or --stdin "
                    "(`body` over HTTP and MCP)."
                )
            where = self.schema.drafts_folder if draft else self._folder_for(note_type, folder)
            path = f"{where}/{clean}.md" if where else f"{clean}.md"
            self.index.refresh()
            taken = {p.lower() for p in self.index.file_paths()}
            if path.lower() in taken or (self.vault / path).exists():
                raise WriteRefused(f"{path} already exists. Pick another title, or append to that note.")
            if not shared_name:
                names.check(self.index, path)
            ids = {m.id for m in self.index.meta.values() if m.id}
            note_id = new_note_id()
            while note_id in ids:
                note_id = new_note_id()
            fm: dict[str, Value] = {
                "id": note_id,
                "type": note_type,
                "status": "draft" if draft else str(props.pop("status", "active")),
                **props,
                "created": today,
                "updated": today,
            }
            text = migrate.with_block_ids(path, self._render_new(note_type, clean, fm, body, today))
            links = (
                self._plan_on_disk(op, lambda: plan_new_note(self.index, path), lambda plan: plan.originals)
                if shared_name
                else LinkPlan()
            )
            own = 0
            if links.shared_with:  # its own links to the notes with the name, too (audit 2g, L3)
                text, own = qualify_own_links(self.index, path, text)
            detail: dict[str, object] = {}
            if links.shared_with:
                detail = {"shared_name": True, "rewritten": sorted(links.rewrites), "links": links.link_count}
                if own:
                    detail["own_links"] = own
            if links.rewrites:
                self._qualify_links(path, links, op, drafts_ok=draft, new_text=text)
            result = self._finish(
                None, text, op, "", 1, path=path, drafts_ok=draft, id=note_id, type=note_type, **detail
            )
            if links.rewrites:
                with suppress(OSError, sqlite3.Error):
                    self.index.refresh(force=sorted(links.rewrites))
            if links.shared_with:
                result.shared_with, result.rewritten = links.shared_with, sorted(links.rewrites)
                result.links, result.own_links = links.link_count, own
            return result

    def _qualify_links(self, path: str, links: LinkPlan, op: str, *, drafts_ok: bool, new_text: str) -> None:
        """Before a note with a shared name is created at `path`: rewrite the other notes' links to the notes with
        that name to their full paths (`create --shared-name`), so that none of them moves to the new note. The new
        note is checked first, so a create the schema refuses rewrites nothing; every rewritten note must be free
        of other agents' leases. The links are rewritten before the note exists, and reach the same notes either
        way.

        Every rewritten note is checked before anything is written (audit 2g, L1), then written and versioned one
        after the other. If a write fails partway, the error names the notes already rewritten, and so does the
        `refused` event (audit 2g, M2)."""
        self._check(None, parse_note(path, new_text), drafts_ok)
        befores = [parse_note(p, t) for p, t in sorted(links.originals.items())]
        afters = [parse_note(note.path, links.rewrites[note.path]) for note in befores]
        for before, after in zip(befores, afters, strict=True):
            self._check_rewrite(before, after)
        try:
            self.leases.admit([scope_for(note) for note in befores])
        except LeaseHeld as exc:  # create and draft take no --wait (audit of the 2g live check, G2)
            message = str(exc).replace(WAIT_HINT, NO_WAIT_HINT)
            raise LeaseHeld(message, exc.holders, exc.queued, exc.waited) from None
        review = REVIEW_POLICY[op]
        self._unchanged(op, links.originals)
        written: list[str] = []
        try:
            for before, after in zip(befores, afters, strict=True):
                self._report_outside(before.path, before.hash)
                self._still_as_planned(before.path, before.text)
                atomic_write(self.vault / after.path, after.text)
                written.append(after.path)
                self._version(after.path, after, before, op, review, links_to=path)
        except (WriteRefused, OSError, sqlite3.Error) as exc:
            if not written:
                raise
            with suppress(OSError, sqlite3.Error):  # on success, create refreshes them once the new note exists
                self.index.refresh(force=written)
            raise StoppedPartway(
                f"The {op} stopped partway: {exc} It had already qualified the links in {len(written)} of "
                f"{len(befores)} notes: {', '.join(written)}. Those links still reach the same notes, and {path} "
                "wasn't written, so running it again is safe: it qualifies only the links still to do.",
                written,
            ) from None

    def _check_rewrite(self, before: Note, after: Note, shown: str | None = None) -> None:
        """A note whose links a write rewrites must not break a schema rule it keeps now (audit 2g, L1): a qualified
        link is longer, and may push a summary past its limit. `shown` names the note in the refusal (default: its
        path).

        A link rewrite adds or moves no bullet, heading or property, so a rule is broken anew only if the note breaks
        it more often than before. Comparing the violations themselves, as `_check` does, would count a bullet that
        already broke a rule as new, since its text (the violation's key) changes with the link."""
        old = check_note(before, self.schema)
        new = check_note(after, self.schema)
        grew = Counter(v.code for v in new) - Counter(v.code for v in old)
        if grew:
            broken = " ".join(v.message for v in new_violations(old, new) if v.code in grew)
            raise WriteRefused(
                f"Rewriting the links in {shown or before.path} would break a schema rule there: {broken} Nothing "
                "was written. Make room in that note, or give the link its full path yourself, then try again."
            )

    # --- whole-section writes ----------------------------------------------------------------------------------
    def write_section(
        self,
        ref: str,
        heading: str,
        body: str,
        if_match: str | None,
        today: str | None = None,
        *,
        lease: str | None = None,
    ) -> WriteResult:
        """Replace everything under one heading (its subsections included); the heading line stays.

        Needs a live lease (`lease`, its token) on the section, a section around it, or the whole note, and the
        hash from the caller's last read, so it never overwrites a change the caller hasn't seen. That hash may be
        the section's (`section_hash` from `read 'Note#Heading' --json`), which other writers' changes elsewhere in
        the note leave alone (H2), or the whole note's. `heading` may be a heading path, `Parent#Child`.
        """
        today = today or date.today().isoformat()
        guard = self._body_guard("write")
        with self._op("write", ref):
            self._guard_now(ref, guard)
            if not if_match:
                raise WriteRefused("write needs --if-match HASH from your last read of the section.")
            note = self._locked_note(ref, None, guard=guard)
            sec = note.section(heading)
            if sec is None:
                have = ", ".join(s.heading for s in note.sections if s.level) or "none"
                raise WriteRefused(f"{note.path} has no section '{heading}'. Its sections: {have}.")
            scope = scope_of(note, sec)
            if if_match not in {note.section_hash(sec), note.hash}:
                raise WriteRefused(
                    f"{scope.label} changed since you read it (section hash {note.section_hash(sec)}, you had "
                    f"{if_match}). Read it again, then retry."
                )
            self.leases.check(lease, scope)
            nl = note.newline
            new_lines = (
                [line + nl for line in body.replace("\r\n", "\n").rstrip("\n").split("\n")] if body.strip() else []
            )
            inner = parse_note("body.md", "".join(new_lines))
            too_high = [s.heading for s in inner.sections if s.level and s.level <= sec.level]
            if too_high:
                raise WriteRefused(
                    f"The new text has headings at level {sec.level} or above ({', '.join(too_high)}); "
                    f"it may only hold subsections of '{sec.heading}'."
                )
            lines = list(note.lines)
            if sec.end < len(lines) and (not new_lines or new_lines[-1].strip()):
                new_lines.append(nl)  # keep a blank line before the next heading
            lines[sec.start + 1 : sec.end] = new_lines
            _set_updated(note, lines, today)
            shift = 1 if note.fm_close >= 0 and "updated" not in note.fm_keys else 0
            first = sec.start + 1 + shift
            text = migrate.with_block_ids(note.path, "".join(lines), within=(first, first + len(new_lines)))
            return self._finish(note, text, "write", sec.heading, sec.start + 2 + shift)

    # --- migrations --------------------------------------------------------------------------------------------
    def migrate(self, kind: str, plan_hash: str) -> migrate.Plan:
        """Apply a migration whose dry run gave `plan_hash` (migrate.py). It plans again under the vault lock and
        refuses unless the plan is the same; refuses while anyone holds or awaits a lease on a note it changes;
        and refuses before writing anything if any note would break a schema rule it doesn't break now. Each note
        is then written, versioned and logged as a `migration`, one after the other. If a write fails partway (a
        file another program holds open), the error names the notes already written (audit 2f M1)."""
        with self._op("migration", kind):
            self.index.refresh()
            fresh = migrate.plan(kind, self.vault, self.index.meta)
            if fresh.hash != plan_hash:
                raise WriteRefused(
                    f"The vault changed since that dry run: its plan was {plan_hash}, now it is {fresh.hash}. "
                    f"Run `prae migrate {kind}` again and check the new plan."
                )
            befores = [parse_note(n.path, n.old) for n in fresh.notes]
            afters = [parse_note(n.path, n.new) for n in fresh.notes]
            self.leases.admit([scope_for(note) for note in befores])
            for before, after in zip(befores, afters, strict=True):
                self._check(before, after)
            review = REVIEW_POLICY["migration"]
            written: list[str] = []
            try:
                for n, before, after in zip(fresh.notes, befores, afters, strict=True):
                    self._report_outside(before.path, before.hash)
                    atomic_write(self.vault / after.path, after.text)
                    written.append(after.path)
                    self._version(after.path, after, before, "migration", review, migration=kind, plan=plan_hash)
                    events.record(
                        self.vault,
                        "migration",
                        n.path,
                        None,
                        hash=after.hash,
                        review=review,
                        migration=kind,
                        plan=plan_hash,
                        changes=len(n.changes),
                    )
            except (WriteRefused, OSError, sqlite3.Error) as exc:
                if not written:
                    raise
                raise WriteRefused(
                    f"The migration stopped partway: {exc} It had already written {len(written)} of "
                    f"{len(fresh.notes)} notes: {', '.join(written)}. Run `prae migrate {kind}` again: its new "
                    "plan covers only the notes still to do."
                ) from None
            finally:
                if written:
                    with suppress(OSError, sqlite3.Error):
                        self.index.refresh(force=written)
            return fresh

    # --- rename ------------------------------------------------------------------------------------------------
    def rename(self, ref: str, new_path: str, *, wait: float = 0.0, shared_name: bool = False) -> RenameResult:
        """Move a note and rewrite every link to it, as Obsidian does (see rename.py). A name another note already
        has is refused (`names.py`) unless `shared_name` is set.

        Its lease scopes are the whole of the note and of every note whose links it rewrites."""

        def scopes(note: Note) -> list[Scope]:
            plan = plan_rename(self.index, note.path, new_path, shared_name=shared_name)
            return [scope_for(self.index.note(p)) for p in [note.path, *sorted(plan.rewrites)]]

        with self._op("rename", ref, scopes, wait) as ticket:
            self.index.refresh()
            old = self.index.resolve(ref)
            plan = self._plan_on_disk(
                "rename",
                lambda: plan_rename(self.index, old, new_path, shared_name=shared_name),
                lambda plan: {old: plan.moved_from, **plan.originals},
            )
            # the text the plan was built from, which matched the disk (gate audit M2): not the index's text now,
            # which another connection may have refreshed since, nor a second read of the disk
            before = parse_note(old, plan.moved_from)
            originals = [parse_note(p, t) for p, t in sorted(plan.originals.items())]
            for seen in [before, *originals]:
                self._report_outside(seen.path, seen.hash)
            others = [scope_for(note) for note in originals]
            self.leases.admit([scope_for(before), *others], ticket=ticket)
            moved = parse_note(plan.new, plan.moved_text)
            # the move, then the moved note's own links (adjusted to its new place, or qualified): every note is
            # checked before anything moves (audit 2g, L1)
            unchanged = parse_note(plan.new, before.text)
            # drafts are let off only in the drafts folder: a note leaving it must now keep every rule, such as its
            # required properties, while a move within it stays a draft's (audit 3i M3)
            self._check(before, unchanged, drafts_ok=True)
            self._check_rewrite(unchanged, moved, shown=old)
            afters = [parse_note(note.path, plan.rewrites[note.path]) for note in originals]
            for prior, after in zip(originals, afters, strict=True):
                self._check_rewrite(prior, after)
            self._unchanged("rename", {old: before.text, **plan.originals})
            target = self.vault / plan.new
            target.parent.mkdir(parents=True, exist_ok=True)
            # leases follow the note *before* it moves (M6). Nobody can be granted one meanwhile: grants take the
            # vault lock, which this rename holds.
            self.leases.moved(old, plan.new)
            try:
                os.replace(self.vault / old, target)  # atomic, and changes letter case on case-insensitive disks too
                if plan.moved_text != before.text:
                    try:
                        if _on_disk(target) != before.text:  # edited since the check: move it back unchanged (M1)
                            raise WriteRefused(
                                f"{old} changed on disk while the rename was being written. Nothing was written; "
                                "try again."
                            )
                        atomic_write(target, plan.moved_text)
                    except (WriteRefused, OSError):
                        os.replace(target, self.vault / old)  # nothing else is written yet: undo the move
                        raise
            except (WriteRefused, OSError):
                self.leases.moved(plan.new, old)
                raise
            with suppress(OSError, sqlite3.Error), History(self.vault) as history:
                history.record_move(old, plan.new)
            review = REVIEW_POLICY["rename"]
            self._version(plan.new, moved, before, "rename", review, renamed_from=old)
            # each note is versioned as soon as it is written: a failure partway leaves no note without its version
            written: list[str] = []
            stopped: Exception | None = None
            try:
                for prior, after in zip(originals, afters, strict=True):
                    self._still_as_planned(prior.path, prior.text)
                    atomic_write(self.vault / after.path, after.text)
                    written.append(after.path)
                    self._version(after.path, after, prior, "rename", review, links_to=plan.new)
            except (WriteRefused, OSError, sqlite3.Error) as exc:
                stopped = exc
            with suppress(OSError, sqlite3.Error):
                self.index.refresh()
            events.record(
                self.vault,
                "rename",
                plan.new,
                None,
                hash=moved.hash,
                review=review,
                renamed_from=old,
                rewritten=written,
                links=plan.link_count,
                **({"shared_name": True} if plan.shared_with else {}),
                **({"stopped_partway": True} if stopped else {}),
            )
            if stopped is not None:
                left = [note.path for note in originals[len(written) :]]
                raise WriteRefused(
                    f"The rename stopped partway: {stopped} {old} is now {plan.new}, and the links in "
                    f"{len(written)} of {len(originals)} notes were rewritten"
                    f"{': ' + ', '.join(written) if written else ''}. The links in {', '.join(left)} weren't: "
                    f'rename it back with `prae rename "{plan.new}" "{old}"` (the links already rewritten follow it '
                    "back), then try again."
                )
            return RenameResult(old, plan.new, moved.hash, written, plan.link_count, plan.shared_with)


def _body(note: Note) -> str:
    """A note's text after its frontmatter."""
    return "".join(note.lines[note.body_start :])


def _on_disk(path: Path) -> str | None:
    """A note's text as it is on disk, or None if it is gone or can't be read right now (on Windows, a file another
    program is replacing can refuse to be read: gate audit L1). None never equals a text, so either counts as a
    change."""
    try:
        return read_text(path)
    except OSError:
        return None


def _one_bullet(note: Note, match: str) -> Block:
    hits = [b for b in note.blocks if b.kind == "bullet" and match.lower() in b.text.lower()]
    if not hits:
        raise WriteRefused(f"No bullet in {note.path} contains '{match}'.")
    if len(hits) > 1:
        lines_at = ", ".join(str(b.start + 1) for b in hits)
        raise WriteRefused(
            f"{len(hits)} bullets in {note.path} contain '{match}' (lines {lines_at}). Use a longer --match."
        )
    return hits[0]


TEMPLATE_DATE = re.compile(r"\{\{date:([^{}]*)\}\}")
DATE_RUNS = re.compile(r"Y+|M+|D+|[-/._ ]+|.")  # a format's tokens, as moment.js reads them: runs of one letter
DATE_SEPARATORS = frozenset("-/._ ")


def _date_format(fmt: str, day: str) -> str:
    """`day` (YYYY-MM-DD) in a `{{date:FORMAT}}` format made of `YYYY`, `YY`, `MM`, `M`, `DD`, `D` and the
    separators `- / . _` and space. Anything else is refused: Obsidian's moment.js formats (`MMMM`, `Do`, `[text]`,
    `HH:mm`, ...) would otherwise come out wrong without a word (audit 2f L2)."""
    year, month, date_ = day.split("-")
    parts = {"YYYY": year, "YY": year[-2:], "MM": month, "M": str(int(month)), "DD": date_, "D": str(int(date_))}
    out = []
    for run in DATE_RUNS.findall(fmt):
        if run in parts:
            out.append(parts[run])
        elif set(run) <= DATE_SEPARATORS:
            out.append(run)
        else:
            raise WriteRefused(
                f"The template's {{{{date:{fmt}}}}} has '{run}', which Praetorium can't fill: a date format may hold "
                "YYYY, YY, MM, M, DD and D, separated by - / . _ or spaces. Change the template, or pass --body."
            )
    return "".join(out)


def _fill(text: str, values: dict[str, str]) -> str:
    """Obsidian's core template variables: `{{date:FORMAT}}` (see `_date_format`; the vault's templates use
    `{{date:YYYY-MM-DD}}`, Task 2f gate G7), `{{date}}`, then `{{title}}` last, so a title is never read as a
    template."""
    if "date" in values:
        text = TEMPLATE_DATE.sub(lambda m: _date_format(m.group(1), values["date"]), text)
    for key in sorted(values, key=lambda k: k == "title"):
        text = text.replace("{{" + key + "}}", values[key])
    return text
