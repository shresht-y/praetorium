"""Record events (docs/events.md) in the vault's history database (`history.py`)."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from praetorium.history import History, identity

__all__ = ["identity", "record"]
PRUNE_EVERY = 500  # events; pruning on a count keeps it cheap and needs no timer


def record(vault: Path, kind: str, note: str | None = None, section: str | None = None, **detail: object) -> None:
    """Best-effort: logging must never fail the command that triggered it."""
    try:
        with History(vault) as history:
            history.record_event(kind, note, section, detail)
            seq = history.db.execute("SELECT max(seq) FROM events").fetchall()[0][0] or 0
            if seq % PRUNE_EVERY == 0:
                history.prune()
    except (OSError, sqlite3.Error):
        pass
