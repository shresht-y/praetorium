"""Errors every write path raises; the CLI maps them to exit codes (docs/cli.md)."""

from __future__ import annotations

from typing import Any


class WriteRefused(Exception):
    """The write would break the schema, the note changed since the caller read it, or the request is invalid."""


class LockTimeout(Exception):
    """A lock stayed held past the caller's timeout."""


class LeaseRefused(WriteRefused):
    """A lease request is invalid: a bad TTL, over the per-session cap, or a token that is unknown or expired."""


class LeaseHeld(LockTimeout):
    """Someone else holds a lease on the target, or is queued for it ahead of the caller.

    `holders` are the conflicting leases as anyone may see them (no tokens); `queued` is how many writers are
    ahead; `waited` is how long the caller waited first (0 without `--wait`).
    """

    def __init__(self, message: str, holders: list[dict[str, Any]], queued: int, waited: float):
        super().__init__(message)
        self.holders = holders
        self.queued = queued
        self.waited = waited


class UsageError(Exception):
    """The request itself is wrong: a missing argument, a bad option, a section or block that doesn't exist."""


class WaitCancelled(Exception):
    """A wait was abandoned before it ended: the engine's client went away, or the engine is stopping."""
