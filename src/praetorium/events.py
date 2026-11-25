"""Record events (docs/events.md). Direct mode appends JSON lines to <vault>/.praetorium/events.jsonl."""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime
from pathlib import Path


def identity() -> dict[str, str]:
    return {
        "agent": os.environ.get("PRAETORIUM_AGENT") or "guest",
        "role": os.environ.get("PRAETORIUM_ROLE", ""),
        "session": os.environ.get("PRAETORIUM_SESSION", ""),
    }


def record(vault: Path, kind: str, note: str | None = None, section: str | None = None, **detail) -> None:
    """Best-effort: logging must never fail the command that triggered it."""
    event = {
        "v": 1,
        "ts": datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        **identity(),
        "kind": kind,
        "note": note,
        "section": section,
        "detail": detail,
    }
    try:
        state = vault / ".praetorium"
        state.mkdir(exist_ok=True)
        with open(state / "events.jsonl", "a", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(event, ensure_ascii=False) + "\n")
    except OSError:
        pass
