"""Live events for the engine's `GET /events` stream (docs/events.md, "Streaming").

One `Broadcaster` thread tails the `events` table of `history.db` and hands each new event to every subscriber
whose filters it matches. Tailing the table, rather than hooking the engine's own writes, means the stream also
carries what other processes record: direct-mode CLI runs, and a second engine on the same vault.

Each subscriber has a bounded queue. One that falls `QUEUE_SIZE` events behind is cut off (`overflowed`), and its
client reconnects with `Last-Event-ID` to catch up from the database, so a slow reader never holds memory or the
broadcaster back.
"""

from __future__ import annotations

import queue
import sqlite3
import threading
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

from praetorium.history import History

POLL_S = 0.25  # how often the broadcaster looks for new events
PAGE = 500  # events read per query
QUEUE_SIZE = 2000  # events a subscriber may fall behind before it is cut off
MAX_STREAMS = 16


class StreamsFull(Exception):
    pass


@dataclass(eq=False)
class Subscription:
    agent: str | None = None  # lower-cased
    note: str | None = None  # a vault path
    kinds: frozenset[str] = frozenset()  # empty: every kind
    start: int = 0  # the last seq before this subscriber joined: events after it arrive through the queue
    events: queue.Queue = field(default_factory=lambda: queue.Queue(QUEUE_SIZE))
    overflowed: bool = False
    closed: bool = False

    def wants(self, event: dict) -> bool:
        if self.agent and (event["agent"] or "").lower() != self.agent:
            return False
        if self.kinds and event["kind"] not in self.kinds:
            return False
        return not self.note or event["note"] == self.note


class Broadcaster:
    def __init__(self, vault: Path, *, max_streams: int = MAX_STREAMS, poll: float = POLL_S):
        self.vault = vault
        self.max_streams = max_streams
        self.poll = poll
        self._subs: list[Subscription] = []
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        with History(vault) as history:
            self.last = history.last_seq()

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="praetoriumd-events", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join()
        with self._lock:
            for sub in self._subs:
                sub.closed = True
            self._subs.clear()

    @property
    def stopping(self) -> bool:
        return self._stop.is_set()

    def subscribe(self, agent: str | None = None, note: str | None = None, kinds: Iterable[str] = ()) -> Subscription:
        with self._lock:
            if self._stop.is_set() or len(self._subs) >= self.max_streams:
                raise StreamsFull(f"The engine is serving its maximum of {self.max_streams} event streams.")
            sub = Subscription(agent.lower() if agent else None, note, frozenset(kinds), self.last)
            self._subs.append(sub)
            return sub

    def unsubscribe(self, sub: Subscription) -> None:
        with self._lock:
            sub.closed = True
            if sub in self._subs:
                self._subs.remove(sub)

    def _deliver(self, batch: list[dict]) -> None:
        with self._lock:
            for event in batch:
                for sub in self._subs:
                    if sub.overflowed or not sub.wants(event):
                        continue
                    try:
                        sub.events.put_nowait(event)
                    except queue.Full:
                        sub.overflowed = True
            self.last = batch[-1]["seq"]

    def _run(self) -> None:
        history: History | None = None
        try:
            while not self._stop.is_set():
                try:
                    if history is None:
                        history = History(self.vault)
                    batch = history.events(after=self.last, limit=PAGE)
                except sqlite3.Error:
                    batch = []  # busy or briefly unavailable: try again next poll
                if batch:
                    self._deliver(batch)
                if len(batch) < PAGE:
                    self._stop.wait(self.poll)
        finally:
            if history is not None:
                history.close()
