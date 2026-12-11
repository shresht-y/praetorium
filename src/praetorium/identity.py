"""Who is acting: the agent, role and session that every event, version, lease and lock is recorded under.

In direct mode the identity comes from the process's environment (`PRAETORIUM_AGENT`, `PRAETORIUM_ROLE`,
`PRAETORIUM_SESSION`; docs/cli.md). The engine serves many agents from one process, so each request runs inside
`acting_as(...)`, which sets the identity for that request's thread (a context variable) and overrides the
environment there only.

**Trust.** An identity is what the caller says it is: the environment in direct mode, headers over HTTP. The bearer
token is the engine's trust boundary; leases and attribution guard against mistakes, not against a token holder who
lies (docs/http-api.md, "Conventions"). Three names are refused: `external`, under which Praetorium records changes
made outside it, `praetorium`, under which the engine records its own git sync, and `hub`, which every request the
hub's browser sign-in opens runs as, so that no client can pass its actions off as those (`checked`). So is any
value that isn't printable or is longer than `MAX_ID_LEN`, from every transport: a name holding a line break would
otherwise add lines of its own to a commit message (audit 2e L4).
"""

from __future__ import annotations

import os
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar

from praetorium.errors import UsageError

GUEST = "guest"
RESERVED = "external"  # the agent outside changes are recorded under (history.OUTSIDE); no client may use it
ENGINE = "praetorium"  # the agent the engine's git sync is recorded under (sync.py); no client may use it either
HUB = "hub"  # what the browser sign-in's requests run as, whatever headers they carry (audit 3c L1)
RESERVED_AGENTS = (RESERVED, ENGINE, HUB)
MAX_ID_LEN = 128  # characters in an agent, role or session

_current: ContextVar[dict[str, str] | None] = ContextVar("praetorium_identity", default=None)

# What someone watching from the hub does (its browser sign-in can only read): not logged, so they don't show up as an
# agent reading, on the live graph or anywhere else (docs/http-api.md, "Signing in from a browser"). Changes are
# always logged; that sign-in can't make any.
OBSERVER_KINDS = frozenset({"read", "search", "neighbors", "backlinks", "wait"})
_observing: ContextVar[bool] = ContextVar("praetorium_observing", default=False)


def observing() -> bool:
    """Whether this thread's request is someone watching from the hub (`observed`)."""
    return _observing.get()


@contextmanager
def observed(on: bool = True) -> Iterator[None]:
    """Run the block as someone watching, in this thread only: its `OBSERVER_KINDS` events aren't recorded."""
    token = _observing.set(on)
    try:
        yield
    finally:
        _observing.reset(token)


def identity() -> dict[str, str]:
    """The acting identity: the request's, inside `acting_as`, else this process's environment."""
    who = _current.get()
    if who is not None:
        return dict(who)
    return {
        "agent": os.environ.get("PRAETORIUM_AGENT") or GUEST,
        "role": os.environ.get("PRAETORIUM_ROLE", ""),
        "session": os.environ.get("PRAETORIUM_SESSION", ""),
    }


def make(agent: str | None, role: str | None = None, session: str | None = None) -> dict[str, str]:
    """An identity from possibly-missing values: no agent means `guest`."""
    return {"agent": (agent or "").strip() or GUEST, "role": (role or "").strip(), "session": (session or "").strip()}


def checked(who: dict[str, str]) -> dict[str, str]:
    """`who`, unless it names a reserved agent (any letter case), or a value isn't printable or is too long."""
    for key in ("agent", "role", "session"):
        value = who.get(key, "")
        if len(value) > MAX_ID_LEN or not value.isprintable():
            raise UsageError(
                f"The {key} name must be printable (no line breaks or control characters), at most {MAX_ID_LEN} "
                "characters."
            )
    if who["agent"].casefold() in RESERVED_AGENTS:
        raise UsageError(
            f"The agent name '{who['agent']}' is reserved for Praetorium's own records (changes made outside it, its "
            "git sync, and the hub's browser sign-in). Use another name."
        )
    return who


@contextmanager
def acting_as(who: Mapping[str, str]) -> Iterator[None]:
    """Run the block as `who` (keys `agent`, `role`, `session`), in this thread only."""
    token = _current.set(make(who.get("agent"), who.get("role"), who.get("session")))
    try:
        yield
    finally:
        _current.reset(token)
