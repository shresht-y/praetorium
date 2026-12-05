"""Write leases and their wait queues (PLAN.md, "Leases").

A lease says "I am editing this; wait for me". Only writers take them; reads never wait unless asked.

- **Scope:** a whole note, a section (its subsections included) or one block. Two scopes conflict when one
  contains the other: a note lease conflicts with everything in the note, a section lease with its subsections
  and the blocks inside it. The frontmatter is a scope of its own, inside the note but outside every section.
- **Expiry:** `DEFAULT_TTL_S`, at most `MAX_TTL_S`, renewable up to `MAX_HOLD_S` in all; a crashed holder frees
  its notes when it lapses.
- **Queue:** writers that pass a wait queue first-in, first-out. Each gets a ticket covering every scope its
  operation needs (a rename: every note it rewrites); tickets are served in order. A writer is let in only when
  nothing conflicting is leased *and* no conflicting ticket is older than its own. A short write keeps its ticket
  until its write lands, so nobody behind it slips in while it waits for the vault write lock. A ticket whose
  process has died is dropped (`_gone`); a live but slow waiter keeps its place.
- **Caps:** at most `MAX_LEASES` live leases per agent and session, and every wait gives up at its timeout (at
  most `MAX_WAIT_S`, overshooting by at most `MIN_WAIT_S`). A holder waiting for another holder's lease therefore
  can't deadlock: one of them times out.
- **Grants take the vault write lock**, briefly, so a lease never appears between a write's checks and its file
  change, nor between a rename's move and its leases following the note.

**Ownership.** A lease belongs to the agent and session that took it (`PRAETORIUM_AGENT` and
`PRAETORIUM_SESSION`): the same agent in the same session is its holder, in any process, and its own leases never
block it. Legion gives every loop working on one issue the same session, so the agent must match too. A process
without both (a "guest") can't take a lease; its short writes still respect everyone else's. The token names a
lease for `write`, `renew` and `release`, which also check the caller is its holder. Tokens are shown only to their
holder; events and errors carry a short digest instead (`lease_ref`).

Leases and tickets live in `history.db` (the `leases`, `waits` and `wait_scopes` tables), so every process on the
vault sees the same ones. Each change runs in one `BEGIN IMMEDIATE` transaction, together with its event. Time
comes from a `Clock`, so tests can move it.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import socket
import sqlite3
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, nullcontext, suppress
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

from praetorium.errors import LeaseHeld, LeaseRefused, WaitCancelled
from praetorium.history import History, identity
from praetorium.locks import pid_alive, vault_lock
from praetorium.parse import Note, Section

DEFAULT_TTL_S = 120.0
MAX_TTL_S = 600.0
MAX_WAIT_S = 600.0
MAX_HOLD_S = 1800.0  # the longest one lease can be held, renewals included
MAX_LEASES = 3  # per agent and session
MIN_WAIT_S = 2.0  # the least a poll waits for the database or the vault lock, even at the end of a wait
POLL_S = 0.1
WAIT_BEAT_S = 10.0  # a waiter logs a `wait` event this often, so presence (latest event within ~20 s) keeps it
WAITER_STALE_S = 60.0  # a waiter on another machine that hasn't polled for this long has gone (> busy_timeout)
LOCK_GRACE_S = 60.0  # how long past MAX_WAIT_S a ticket may live: the vault-lock wait and the write itself
HOST = socket.gethostname()
# The end of a "being edited" refusal. Operations without `--wait` (`create`, `draft`) give NO_WAIT_HINT instead.
WAIT_HINT = "Retry with --wait SECONDS, or re-read the note and try again later."
NO_WAIT_HINT = "Try again once it is free."
FRONTMATTER = "\x00properties"  # the frontmatter's pseudo-section: no heading can produce it

Who = Mapping[str, str]

# Set by the engine around each request: says whether the caller has gone (or the engine is stopping), so a wait
# stops polling, leaves the queue and logs `outcome: left` rather than holding a place nobody will use.
_cancelled: ContextVar[Callable[[], bool] | None] = ContextVar("praetorium_cancelled", default=None)


@contextmanager
def cancellable(check: Callable[[], bool]) -> Iterator[None]:
    """Waits inside this block end with `WaitCancelled` as soon as `check()` returns True (checked every poll)."""
    token = _cancelled.set(check)
    try:
        yield
    finally:
        _cancelled.reset(token)


def _check_cancelled() -> None:
    check = _cancelled.get()
    if check is not None and check():
        raise WaitCancelled("The wait was abandoned: the caller went away or the engine is stopping.")


class Clock(Protocol):
    def now(self) -> float: ...

    def sleep(self, seconds: float) -> None: ...


class SystemClock:
    def now(self) -> float:
        return time.time()

    def sleep(self, seconds: float) -> None:
        time.sleep(seconds)


def iso(t: float) -> str:
    return datetime.fromtimestamp(t, UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


@dataclass(frozen=True)
class Scope:
    note: str  # the note's `id`, or its path when it has none, so a lease survives a rename
    path: str  # vault path, for messages
    section: tuple[str, ...] = ()  # lower-cased headings, outermost first; () with no block is the whole note
    heading: str | None = None  # the heading as written, for messages and events
    block: str | None = None

    @property
    def label(self) -> str:
        if self.block:
            return f"{self.path}#^{self.block}"
        if self.section == (FRONTMATTER,):
            return f"{self.path} (properties)"
        return f"{self.path}#{self.heading}" if self.heading else self.path

    def covers(self, other: Scope) -> bool:
        """Whether `other` lies inside this scope."""
        if self.note != other.note:
            return False
        if self.block:
            return other.block == self.block
        return other.section[: len(self.section)] == self.section

    def conflicts(self, other: Scope) -> bool:
        return self.covers(other) or other.covers(self)


def section_path(note: Note, sec: Section) -> tuple[str, ...]:
    return tuple(s.heading.lower() for s in [*note.parents(sec), sec]) if sec.level else ()


def scope_of(note: Note, sec: Section) -> Scope:
    """The scope of one section, built from the section itself: never look a heading up again by name, since two
    sections can share one (M3). The text before the first heading belongs to no section: its scope is the note."""
    if not sec.level:
        return Scope(note.id or note.path, note.path)
    return Scope(note.id or note.path, note.path, section_path(note, sec), note.heading_ref(sec))


def scope_for(note: Note, heading: str | None = None, block: str | None = None) -> Scope:
    """The scope of a whole note, one of its sections (a heading or a `Parent#Child` heading path), or one block
    (by its `^id`)."""
    if block:
        found = note.block(block)
        if found is None:
            raise LeaseRefused(f"{note.path} has no block ^{block.lstrip('^')}.")
        around = scope_of(note, note.section_at(found.start))
        return Scope(around.note, around.path, around.section, around.heading, found.block_id)
    if heading:
        sec = note.section(heading)
        if sec is None:
            have = ", ".join(s.heading for s in note.sections if s.level) or "none"
            raise LeaseRefused(f"{note.path} has no section '{heading}'. Its sections: {have}.")
        return scope_of(note, sec)
    return Scope(note.id or note.path, note.path)


def frontmatter_scope(note: Note) -> Scope:
    return Scope(note.id or note.path, note.path, (FRONTMATTER,))


@dataclass(frozen=True)
class Lease:
    token: str
    scope: Scope
    agent: str
    role: str
    session: str
    since: float
    expires: float

    def describe(self) -> str:
        who = self.agent + (f" ({self.session})" if self.session else "")
        return f"{who} since {iso(self.since)}, until {iso(self.expires)}"

    def to_json(self, *, token: bool = False) -> dict:
        """The lease as others may see it; `token=True` only for its holder."""
        return {
            **({"token": self.token} if token else {}),
            "lease": lease_ref(self.token),
            "note": self.scope.path,
            "scope": self.scope.label,
            "section": self.scope.heading,
            "block": self.scope.block,
            "agent": self.agent,
            "role": self.role,
            "session": self.session,
            "since": iso(self.since),
            "expires": iso(self.expires),
        }


@dataclass(frozen=True)
class Waiter:
    """One scope of a queued writer's ticket. A ticket covers every scope its operation needs (a rename: every note
    it rewrites), and tickets are served in the order they were issued."""

    ticket: int
    scope: Scope
    agent: str
    session: str
    since: float

    def to_json(self) -> dict:
        return {
            "ticket": self.ticket,
            "note": self.scope.path,
            "scope": self.scope.label,
            "agent": self.agent,
            "session": self.session,
            "since": iso(self.since),
        }


_LEASE_COLUMNS = "token, note, path, section, heading, block, agent, role, session, since, expires"
_WAITER_SELECT = (
    "SELECT w.ticket, s.note, s.path, s.section, s.heading, s.block, w.agent, w.session, w.since "
    "FROM wait_scopes s JOIN waits w ON w.ticket = s.ticket"
)


def _scope(note: str, path: str, section: str, heading: str | None, block: str | None) -> Scope:
    return Scope(note, path, tuple(json.loads(section)), heading, block)


def _lease(row: Sequence) -> Lease:
    token, note, path, section, heading, block, agent, role, session, since, expires = row
    return Lease(token, _scope(note, path, section, heading, block), agent, role, session, since, expires)


def _waiter(row: Sequence) -> Waiter:
    ticket, note, path, section, heading, block, agent, session, since = row
    return Waiter(ticket, _scope(note, path, section, heading, block), agent, session, since)


def lease_ref(token: str) -> str:
    """A short, one-way name for a lease that can be shown to anyone: in events, errors and listings."""
    return hashlib.sha256(token.encode()).hexdigest()[:12]


def _holder(who: Who) -> str:
    return f"{who.get('agent', '')}@{who.get('session', '')}"


def is_holder(lease: Lease, who: Who) -> bool:
    """Whether `who` is the agent and session that took the lease."""
    return bool(lease.session) and lease.agent == who.get("agent") and lease.session == who.get("session")


def _detail(lease: Lease) -> dict:
    return {"lease": lease_ref(lease.token), "scope": lease.scope.label}


def _gone(pid: int | None, host: str | None, since: float, seen: float, now: float) -> bool:
    """Whether a queued writer has gone away without leaving the queue (its process died or was killed).

    On this machine its process is checked directly, so a live waiter keeps its place however long it stalls (a
    GC pause, a busy database, a suspended laptop), up to the longest a wait can legitimately last. A waiter on
    another machine (through the 2d server) is judged by when it last polled.
    """
    if host == HOST and pid:
        return not pid_alive(pid) or since < now - MAX_WAIT_S - LOCK_GRACE_S
    return seen < now - WAITER_STALE_S


class Leases:
    """Leases on one vault. Cheap to create; every call opens and closes its own database connection."""

    def __init__(self, vault: Path, clock: Clock | None = None, poll: float = POLL_S):
        self.vault = vault
        self.clock = clock or SystemClock()
        self.poll = poll

    # --- taking, reserving and admitting -----------------------------------------------------------------------
    def acquire(
        self,
        scope: Scope,
        *,
        ttl: float = DEFAULT_TTL_S,
        wait: float = 0.0,
        who: Who | None = None,
    ) -> Lease:
        """Take a lease, queueing up to `wait` seconds behind conflicting leases and earlier waiters."""
        if not 1 <= ttl <= MAX_TTL_S:
            raise LeaseRefused(f"A lease lasts 1 to {MAX_TTL_S:g} seconds (asked for {ttl:g}).")
        who = who or identity()
        if not who.get("session") or who.get("agent", "guest") == "guest":
            raise LeaseRefused(
                "Only an agent with an identity can take a lease: set PRAETORIUM_AGENT and PRAETORIUM_SESSION. "
                "Short writes (append, supersede, set-props) don't need one."
            )
        with History(self.vault) as h:
            # checked before queueing too, so a holder at the cap doesn't wait for nothing
            self._check_cap(h, who, self.clock.now())
        lease, _ = self._turn([scope], who, wait, ttl=ttl)
        assert lease is not None
        return lease

    def reserve(self, scopes: Sequence[Scope], *, wait: float, who: Who | None = None) -> int:
        """Queue for `scopes` and return a ticket once it is this writer's turn. The ticket keeps its place, so nobody
        queued later gets in, until `leave(ticket)`.

        This is how a short write (`append`, `supersede`, `set-props`, `rename`) waits with `--wait`: it reserves
        before taking the vault write lock, writes inside it (checking again with `admit(..., ticket=)`), and
        leaves afterwards.
        """
        _, ticket = self._turn(scopes, who or identity(), wait, keep=True)
        assert ticket is not None
        return ticket

    def leave(self, ticket: int) -> None:
        with suppress(sqlite3.Error), History(self.vault) as h:
            self._drop(h, ticket)

    def admit(
        self,
        scopes: Sequence[Scope],
        *,
        who: Who | None = None,
        ticket: int | None = None,
    ) -> None:
        """Let a short write through when nobody else holds its scopes or queued for them before it, else raise.

        Called inside the vault write lock, so it never waits; a writer that wants to wait `reserve`s first and
        passes its `ticket`. Holds nothing afterwards: the write finishes inside the lock.
        """
        who = who or identity()
        if self._clear(scopes, who, ticket):
            return  # the common case: one read, no write transaction
        self._turn(scopes, who, 0.0, ticket=ticket)

    def _clear(self, scopes: Sequence[Scope], who: Who, ticket: int | None) -> bool:
        now = self.clock.now()
        with History(self.vault) as h:
            leases, waiters = self._rows(h, scopes)
        if any(x.expires <= now for x in leases):
            return False  # lapsed leases to clear out: the slow path records their `expire` events
        pending = self._pending(leases, scopes, who)
        return not self._blockers(leases, pending, who) and not self._ahead(waiters, pending, ticket)

    def _turn(
        self,
        scopes: Sequence[Scope],
        who: Who,
        wait: float,
        *,
        ttl: float | None = None,
        keep: bool = False,
        ticket: int | None = None,
    ) -> tuple[Lease | None, int | None]:
        """Queue for `scopes` until nothing conflicting is leased or queued ahead, polling every `poll` seconds.

        Then take a lease on the first scope (`ttl` given), or keep the ticket as a reservation (`keep`), or just
        return. Each poll is one `BEGIN IMMEDIATE` transaction, which waits for the database only as long as the
        caller still may (L2). A lease is granted only in a poll that holds the vault write lock: a poll that finds
        the scopes free without it checks again at once, holding it. `ticket` is a reservation the caller already
        holds.

        A waiter logs `wait` when it queues and every `WAIT_BEAT_S` after, and once more with its `outcome` (`in`,
        `timeout` or `left`) when the wait ends (L3).
        """
        wait = max(0.0, min(wait, MAX_WAIT_S))
        start = self.clock.now()
        deadline = start + wait
        mine = ticket
        ours = ticket is None  # a ticket this call issued, and so must withdraw on failure
        beat: float | None = None  # when this waiter last logged a `wait` event; None until it queues
        locked = False
        returned = False
        with History(self.vault) as h:
            try:
                while True:
                    now = self.clock.now()
                    patience = max(deadline - now, MIN_WAIT_S)
                    h.db.execute(f"PRAGMA busy_timeout = {int(patience * 1000)}").fetchall()
                    drop = False
                    with vault_lock(self.vault, patience) if locked else nullcontext():
                        h.db.execute("BEGIN IMMEDIATE")
                        try:
                            self._purge(h, now)
                            if mine is not None and ours and not self._touch(h, mine, now):
                                # purged while this waiter stalled: back under its old ticket, so in its old place
                                self._enqueue(h, scopes, who, start, now, ticket=mine)
                            if keep and mine is None:
                                mine = self._enqueue(h, scopes, who, start, now)  # hold a place from the first poll
                            leases, waiters = self._rows(h, scopes)
                            pending = self._pending(leases, scopes, who)
                            blockers = self._blockers(leases, pending, who)
                            ahead = self._ahead(waiters, pending, mine)
                            queued = len({w.ticket for w in ahead})
                            free = not blockers and not ahead
                            ready = free and (ttl is None or locked)
                            granted: Lease | None = None
                            if ready:
                                if ttl is not None:
                                    granted = self._grant(h, scopes[0], who, ttl, now)
                                drop = ours and not keep and mine is not None
                                if beat is not None:
                                    self._waited(h, scopes[0], who, now - start, outcome="in")
                            elif free:
                                pass  # looks free: check again at once, holding the vault lock, before granting
                            elif now >= deadline:
                                drop = ours and mine is not None
                                if beat is not None:
                                    self._waited(h, scopes[0], who, now - start, outcome="timeout")
                            else:
                                if mine is None:
                                    mine = self._enqueue(h, scopes, who, start, now)
                                if beat is None or now - beat >= WAIT_BEAT_S:
                                    self._waited(h, scopes[0], who, now - start, queue_position=queued + 1)
                                    beat = now
                            if drop and mine is not None:
                                self._drop(h, mine)
                            h.db.execute("COMMIT")
                        except BaseException:
                            h.db.execute("ROLLBACK")
                            raise
                    if drop:
                        mine = None  # only once the commit has made it so
                    if ready:
                        returned = True
                        return granted, mine
                    locked = free
                    if free:
                        continue
                    if now >= deadline:
                        raise self._held(scopes[0], blockers, queued, (now - start) if wait else 0.0)
                    _check_cancelled()
                    self.clock.sleep(max(0.0, min(self.poll, deadline - now)))
            finally:
                # interrupted or cancelled while queued: leave the queue. A reservation (`keep`) is the caller's
                # to drop only once it has been handed over.
                if mine is not None and ours and not (keep and returned):
                    with suppress(sqlite3.Error):
                        self._drop(h, mine)
                        if beat is not None:
                            self._waited(h, scopes[0], who, self.clock.now() - start, outcome="left")

    @staticmethod
    def _waited(h: History, scope: Scope, who: Who, waited: float, **detail: object) -> None:
        """Log a `wait` event: a waiter queueing, still waiting (a heartbeat) or done waiting (with `outcome`)."""
        detail = {"scope": scope.label, **detail, **({"waited": round(waited, 1)} if waited else {})}
        h.record_event("wait", scope.path, scope.heading, detail, who)

    def _check_cap(self, h: History, who: Who, now: float) -> None:
        holder = _holder(who)
        rows = h.db.execute("SELECT count(*) FROM leases WHERE holder = ? AND expires > ?", (holder, now)).fetchall()
        if rows[0][0] >= MAX_LEASES:
            raise LeaseRefused(
                f"{holder} already holds {rows[0][0]} leases; the limit is {MAX_LEASES} per session. "
                "Release one (prae release TOKEN) before taking another."
            )

    def _grant(self, h: History, scope: Scope, who: Who, ttl: float, now: float) -> Lease:
        """Runs under the vault lock, so no rename or deletion is half done: the note is where the scope says."""
        if not (self.vault / scope.path).is_file():
            raise LeaseRefused(f"{scope.path} was moved or deleted since you looked it up. Look it up again.")
        self._check_cap(h, who, now)
        lease = Lease(
            secrets.token_hex(8),
            scope,
            who.get("agent", "guest"),
            who.get("role", ""),
            who.get("session", ""),
            now,
            now + ttl,
        )
        h.db.execute(
            f"INSERT INTO leases({_LEASE_COLUMNS}, holder) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                lease.token,
                scope.note,
                scope.path,
                json.dumps(list(scope.section)),
                scope.heading,
                scope.block,
                lease.agent,
                lease.role,
                lease.session,
                lease.since,
                lease.expires,
                _holder(who),
            ),
        )
        h.record_event("lease", scope.path, scope.heading, {**_detail(lease), "expires": iso(lease.expires)}, who)
        return lease

    def _enqueue(
        self, h: History, scopes: Sequence[Scope], who: Who, since: float, now: float, *, ticket: int | None = None
    ) -> int:
        """Issue a ticket for `scopes` (or put back a purged one under its old number, keeping its place)."""
        cur = h.db.execute(
            "INSERT INTO waits(ticket, agent, session, pid, host, since, seen) VALUES (?,?,?,?,?,?,?)",
            (ticket, who.get("agent", "guest"), who.get("session", ""), os.getpid(), HOST, since, now),
        )
        number = ticket if ticket is not None else int(cur.lastrowid or 0)
        h.db.executemany(
            "INSERT INTO wait_scopes(ticket, note, path, section, heading, block) VALUES (?,?,?,?,?,?)",
            [(number, s.note, s.path, json.dumps(list(s.section)), s.heading, s.block) for s in scopes],
        )
        return number

    @staticmethod
    def _touch(h: History, ticket: int, now: float) -> bool:
        """Refresh a waiter's last poll; False if its ticket was purged meanwhile."""
        return h.db.execute("UPDATE waits SET seen = ? WHERE ticket = ?", (now, ticket)).rowcount > 0

    @staticmethod
    def _drop(h: History, ticket: int) -> None:
        h.db.execute("DELETE FROM wait_scopes WHERE ticket = ?", (ticket,))
        h.db.execute("DELETE FROM waits WHERE ticket = ?", (ticket,))

    def _held(self, scope: Scope, blockers: list[Lease], queued: int, waited: float) -> LeaseHeld:
        parts = []
        if waited > 0:
            parts.append(f"Waited {round(waited, 1):g} s for {scope.label}, and it is still busy:")
        if blockers:
            parts.append(f"{blockers[0].scope.label} is being edited by {blockers[0].describe()}.")
        if queued:
            parts.append(f"{queued} {'writer is' if queued == 1 else 'writers are'} queued ahead of you.")
        parts.append(WAIT_HINT)
        return LeaseHeld(" ".join(parts), [x.to_json() for x in blockers], queued, waited)

    # --- queries -----------------------------------------------------------------------------------------------
    def _rows(self, h: History, scopes: Sequence[Scope]) -> tuple[list[Lease], list[Waiter]]:
        keys = sorted({s.note for s in scopes})
        marks = ",".join("?" * len(keys))
        leases = h.db.execute(f"SELECT {_LEASE_COLUMNS} FROM leases WHERE note IN ({marks})", keys).fetchall()
        waits = h.db.execute(f"{_WAITER_SELECT} WHERE s.note IN ({marks}) ORDER BY w.ticket", keys).fetchall()
        return [_lease(r) for r in leases], [_waiter(r) for r in waits]

    @staticmethod
    def _pending(leases: list[Lease], scopes: Sequence[Scope], who: Who) -> list[Scope]:
        """The scopes the caller doesn't already hold. A scope inside one of your own leases is yours: nobody else
        can hold it, and writers queued for it are waiting for *you*, so they don't block you."""
        own = [x for x in leases if is_holder(x, who)]
        return [s for s in scopes if not any(x.scope.covers(s) for x in own)]

    @staticmethod
    def _blockers(leases: list[Lease], scopes: Sequence[Scope], who: Who) -> list[Lease]:
        return [x for x in leases if not is_holder(x, who) and any(x.scope.conflicts(s) for s in scopes)]

    @staticmethod
    def _ahead(waiters: list[Waiter], scopes: Sequence[Scope], mine: int | None) -> list[Waiter]:
        """Queued writers that conflict with `scopes` and hold an earlier ticket than `mine` (any ticket, without
        one of your own)."""
        return [w for w in waiters if (mine is None or w.ticket < mine) and any(w.scope.conflicts(s) for s in scopes)]

    def _purge(self, h: History, now: float) -> None:
        """Drop lapsed leases (recording `expire` under each holder's name) and the tickets of writers that left
        without withdrawing them."""
        expired = h.db.execute(f"SELECT {_LEASE_COLUMNS} FROM leases WHERE expires <= ?", (now,)).fetchall()
        for row in expired:
            lease = _lease(row)
            h.db.execute("DELETE FROM leases WHERE token = ?", (lease.token,))
            who = {"agent": lease.agent, "role": lease.role, "session": lease.session}
            limit = {"limit": True} if lease.expires >= lease.since + MAX_HOLD_S else {}
            h.record_event("expire", lease.scope.path, lease.scope.heading, {**_detail(lease), **limit}, who)
        tickets = h.db.execute("SELECT ticket, pid, host, since, seen FROM waits").fetchall()
        for ticket, pid, host, since, seen in tickets:
            if _gone(pid, host, since, seen, now):
                self._drop(h, ticket)

    def held(self, scope: Scope, *, who: Who | None = None) -> list[Lease]:
        """Other holders' live leases that conflict with `scope`. Read-only: what a reader is told about."""
        now = self.clock.now()
        with History(self.vault) as h:
            leases, _ = self._rows(h, [scope])
        live = [x for x in leases if x.expires > now]
        return self._blockers(live, [scope], who or identity())

    def wait_clear(self, scope: Scope, wait: float, *, who: Who | None = None) -> None:
        """For `read --wait`: block until nobody else holds a conflicting lease. Readers don't join the queue."""
        who = who or identity()
        wait = max(0.0, min(wait, MAX_WAIT_S))
        start = self.clock.now()
        beat: float | None = None
        while blockers := self.held(scope, who=who):
            now = self.clock.now()
            waited = now - start
            if waited >= wait:
                if beat is not None:
                    with History(self.vault) as h:
                        self._waited(h, scope, who, waited, read=True, outcome="timeout")
                raise self._held(scope, blockers, 0, waited)
            if beat is None or now - beat >= WAIT_BEAT_S:
                with History(self.vault) as h:
                    self._waited(h, scope, who, waited, read=True)
                beat = now
            try:
                _check_cancelled()
            except WaitCancelled:
                if beat is not None:
                    with History(self.vault) as h:
                        self._waited(h, scope, who, waited, read=True, outcome="left")
                raise
            self.clock.sleep(max(0.0, min(self.poll, wait - waited)))
        if beat is not None:
            with History(self.vault) as h:
                self._waited(h, scope, who, self.clock.now() - start, read=True, outcome="in")

    def current(self, note: str | None = None) -> tuple[list[Lease], list[Waiter]]:
        """Live leases and queued writers (one row per scope of each ticket), oldest first; `note` is a vault path."""
        now = self.clock.now()
        with History(self.vault) as h:
            where, args = ("WHERE path = ?", (note,)) if note else ("", ())
            leases = h.db.execute(f"SELECT {_LEASE_COLUMNS} FROM leases {where} ORDER BY since", args).fetchall()
            where = "WHERE s.path = ?" if note else ""
            waits = h.db.execute(
                f"{_WAITER_SELECT.replace(' FROM', ', w.pid, w.host, w.seen FROM')} {where} ORDER BY w.ticket", args
            ).fetchall()
        return (
            [x for x in map(_lease, leases) if x.expires > now],
            [_waiter(r[:9]) for r in waits if not _gone(r[9], r[10], r[8], r[11], now)],
        )

    # --- holding -----------------------------------------------------------------------------------------------
    def _live(self, h: History, token: str, now: float, who: Who) -> Lease:
        """The live lease `token` names, if `who` is its holder."""
        rows = h.db.execute(f"SELECT {_LEASE_COLUMNS} FROM leases WHERE token = ?", (token,)).fetchall()
        if not rows or rows[0][-1] <= now:
            raise LeaseRefused(
                f"No live lease {lease_ref(token)}: it expired or was released. Take a new one, then re-read the note."
            )
        lease = _lease(rows[0])
        if not is_holder(lease, who):
            raise LeaseRefused(
                f"Lease {lease_ref(token)} on {lease.scope.label} belongs to {lease.agent} ({lease.session}); "
                "only its holder can use, renew or release it."
            )
        return lease

    def get(self, token: str, who: Who | None = None) -> Lease:
        now = self.clock.now()
        with History(self.vault) as h:
            return self._live(h, token, now, who or identity())

    def check(self, token: str | None, scope: Scope, who: Who | None = None) -> Lease:
        """The caller's live lease `token`, if it covers `scope`: what `write` requires."""
        if not token:
            raise LeaseRefused(f"This write needs a lease on {scope.label}: prae lease '{scope.label}', then --lease.")
        lease = self.get(token, who)
        if not lease.scope.covers(scope):
            raise LeaseRefused(f"Lease {lease_ref(token)} covers {lease.scope.label}, not {scope.label}.")
        return lease

    def renew(self, token: str, ttl: float = DEFAULT_TTL_S, who: Who | None = None) -> Lease:
        """Extend a lease to `ttl` seconds from now, but never past `MAX_HOLD_S` after it was taken (L4): a holder
        that renews in a loop can't starve the writers queued behind it."""
        if not 1 <= ttl <= MAX_TTL_S:
            raise LeaseRefused(f"A lease lasts 1 to {MAX_TTL_S:g} seconds (asked for {ttl:g}).")
        now = self.clock.now()
        who = who or identity()
        with History(self.vault) as h:
            h.db.execute("BEGIN IMMEDIATE")
            try:
                lease = self._live(h, token, now, who)
                limit = lease.since + MAX_HOLD_S
                expires = min(now + ttl, limit)
                lease = Lease(lease.token, lease.scope, lease.agent, lease.role, lease.session, lease.since, expires)
                h.db.execute("UPDATE leases SET expires = ? WHERE token = ?", (lease.expires, token))
                detail = {**_detail(lease), "expires": iso(lease.expires), "renewed": True}
                if expires >= limit:
                    detail["limit"] = True
                h.record_event("lease", lease.scope.path, lease.scope.heading, detail, who)
                h.db.execute("COMMIT")
            except BaseException:
                h.db.execute("ROLLBACK")
                raise
        return lease

    def release(self, token: str, who: Who | None = None) -> Lease:
        now = self.clock.now()
        who = who or identity()
        with History(self.vault) as h:
            h.db.execute("BEGIN IMMEDIATE")
            try:
                lease = self._live(h, token, now, who)
                h.db.execute("DELETE FROM leases WHERE token = ?", (token,))
                h.record_event("release", lease.scope.path, lease.scope.heading, _detail(lease), who)
                h.db.execute("COMMIT")
            except BaseException:
                h.db.execute("ROLLBACK")
                raise
        return lease

    def moved(self, old: str, new: str) -> None:
        """For a rename, just before the file moves: leases and waiters follow the note (they are keyed by its path
        when it has no `id`). The rename holds the vault lock, so no lease can be granted on either path meanwhile.
        """
        with History(self.vault) as h:
            h.db.execute("BEGIN IMMEDIATE")
            try:
                for table in ("leases", "wait_scopes"):
                    h.db.execute(
                        f"UPDATE {table} SET note = CASE WHEN note = ? THEN ? ELSE note END, path = ? WHERE path = ?",
                        (old, new, new, old),
                    )
                h.db.execute("COMMIT")
            except BaseException:
                h.db.execute("ROLLBACK")
                raise
