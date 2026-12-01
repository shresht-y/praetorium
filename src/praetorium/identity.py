"""Who is acting: the agent, role and session that every event, version, lease and lock is recorded under.

In direct mode the identity comes from the process's environment (`PRAETORIUM_AGENT`, `PRAETORIUM_ROLE`,
`PRAETORIUM_SESSION`; docs/cli.md). The engine serves many agents from one process, so each request runs inside
`acting_as(...)`, which sets the identity for that request's thread (a context variable) and overrides the
environment there only.

**Trust.** An identity is what the caller says it is: the environment in direct mode, headers over HTTP. The bearer
token is the engine's trust boundary; leases and attribution guard against mistakes, not against a token holder who
lies (docs/http-api.md, "Conventions"). The one name refused is `external`, under which Praetorium records changes
made outside it, so that no client can pass its writes off as those (`checked`).
"""

from __future__ import annotations

import os
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar

from praetorium.errors import UsageError

GUEST = "guest"
RESERVED = "external"  # the agent outside changes are recorded under (history.OUTSIDE); no client may use it

_current: ContextVar[dict[str, str] | None] = ContextVar("praetorium_identity", default=None)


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
    """`who`, unless it names the reserved agent (any letter case)."""
    if who["agent"].casefold() == RESERVED:
        raise UsageError(
            f"The agent name '{who['agent']}' is reserved for changes made outside Praetorium. Use another name."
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
