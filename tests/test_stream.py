"""The engine's event stream and abandoned waits (server.py, stream.py), Task 2d increment 3."""

import http.client
import json
import socket
import time

import pytest

from conftest import Client, events
from praetorium import events as event_log
from praetorium.errors import WaitCancelled
from praetorium.history import History
from praetorium.identity import acting_as
from praetorium.index import open_index
from praetorium.leases import Leases, cancellable, scope_for
from praetorium.schema import load_schema
from praetorium.server import Daemon
from praetorium.stream import Broadcaster


class Stream:
    """A server-sent events client: just enough of EventSource to test with."""

    def __init__(self, url: str, token: str, query: str = "", headers: dict | None = None):
        host, port = url.removeprefix("http://").rsplit(":", 1)
        self.conn = http.client.HTTPConnection(host, int(port), timeout=10)
        h = {"Authorization": f"Bearer {token}", "Accept": "text/event-stream", **(headers or {})}
        self.conn.request("GET", "/events" + query, headers=h)
        self.resp = self.conn.getresponse()
        self.status = self.resp.status

    def next(self) -> dict | None:
        """The next event, or None when the stream ends. Skips `retry:` and comment lines."""
        event: dict = {}
        while True:
            line = self.resp.fp.readline()
            if not line:
                return None
            line = line.decode().rstrip("\n")
            if not line:
                if "data" in event:
                    return event
                continue
            name, _, value = line.partition(": ")
            if name == "id":
                event["id"] = int(value)
            elif name == "data":
                event["data"] = json.loads(value)

    def next_kind(self, kind: str) -> dict:
        while (event := self.next()) is not None:
            if event["data"]["kind"] == kind:
                return event
        raise AssertionError(f"the stream ended before a {kind} event")

    def close(self) -> None:
        self.conn.close()


def append(client: Client, text: str, **extra) -> tuple[int, dict]:
    return client.post("/ops/append", {"note": "SQLite", "section": "Gotchas", "text": text, **extra})


def wait_for(condition, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.05)


# --- streaming ---------------------------------------------------------------------------------------------------
def test_l2_a_quiet_stream_sends_keep_alive_comments(daemon, token, monkeypatch):
    """Audit L2: nothing covered the heartbeat, which keeps proxies and clients from dropping an idle stream."""
    from praetorium import server

    monkeypatch.setattr(server, "HEARTBEAT_S", 0.2)
    stream = Stream(daemon.urls[0], token)
    try:
        deadline = time.monotonic() + 5
        while (line := stream.resp.fp.readline()) != b": keep-alive\n":
            assert line and time.monotonic() < deadline, "no keep-alive arrived"
    finally:
        stream.close()


def test_stream_delivers_live_events(daemon, token, client):
    stream = Stream(daemon.urls[0], token)
    try:
        assert stream.status == 200 and "text/event-stream" in stream.resp.getheader("Content-Type")
        assert append(client, "2026-11-25: streamed.")[0] == 200
        event = stream.next_kind("append")
        assert event["data"]["agent"] == "Finch" and event["data"]["detail"]["text"].endswith("streamed.")
        assert event["id"] == event["data"]["seq"] > 0
    finally:
        stream.close()


def test_a_fresh_stream_starts_at_connect_even_if_the_broadcaster_lags(vault, daemon, token, client):
    """Events written just before a client connects, which the broadcaster may not have read yet, aren't sent."""
    daemon.engine.events.poll = 2.0  # make the broadcaster lag
    time.sleep(0.3)
    append(client, "2026-11-25: before.")
    stream = Stream(daemon.urls[0], token)
    try:
        daemon.engine.events.poll = 0.05
        append(client, "2026-11-25: after.")
        assert stream.next_kind("append")["data"]["detail"]["text"] == "2026-11-25: after."
    finally:
        stream.close()


def test_stream_carries_other_processes_events(vault, daemon, token):
    """The broadcaster tails the event table, so direct-mode writers show up too."""
    stream = Stream(daemon.urls[0], token)
    try:
        with acting_as({"agent": "Outside"}):
            event_log.record(vault, "read", "Home.md", None, tier="summary")
        assert stream.next_kind("read")["data"]["agent"] == "Outside"
    finally:
        stream.close()


def test_stream_filters(daemon, token):
    url = daemon.urls[0]
    finch, wren = Client(url, token, agent="Finch", session="s1"), Client(url, token, agent="Wren", session="s2")
    by_agent = Stream(url, token, "?agent=wren")
    by_note = Stream(url, token, "?note=demo-app")
    try:
        append(finch, "2026-11-25: from Finch.")
        append(wren, "2026-11-25: from Wren.")
        finch.get("/notes/demo-app")
        assert by_agent.next()["data"]["agent"] == "Wren"
        event = by_note.next()["data"]
        assert (event["kind"], event["note"]) == ("read", "Projects/demo-app.md")
    finally:
        by_agent.close()
        by_note.close()


def test_stream_resumes_without_gaps_or_repeats(daemon, token, client):
    for n in range(3):
        append(client, f"2026-11-25: bullet {n}.")
    _, listing = client.get("/events?kind=append&limit=3")
    first = listing["events"][-1]["seq"]  # the listing is newest first
    stream = Stream(daemon.urls[0], token, headers={"Last-Event-ID": str(first)})
    try:
        append(client, "2026-11-25: bullet live.")
        texts = [stream.next_kind("append")["data"]["detail"]["text"] for _ in range(3)]
        assert texts == ["2026-11-25: bullet 1.", "2026-11-25: bullet 2.", "2026-11-25: bullet live."]
    finally:
        stream.close()
    since = Stream(daemon.urls[0], token, "?since=2000-01-01&agent=Finch")
    try:
        assert since.next_kind("append")["data"]["detail"]["text"] == "2026-11-25: bullet 0."
    finally:
        since.close()
    bad = Stream(daemon.urls[0], token, headers={"Last-Event-ID": "yesterday"})
    assert bad.status == 400
    bad.close()


def test_stream_cap_and_shutdown(vault, tokens):
    tokens.new("t")
    token, _ = tokens.new("c")
    d = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, max_streams=1)
    d.start()
    first = Stream(d.urls[0], token)
    try:
        assert first.status == 200
        second = Stream(d.urls[0], token)
        assert second.status == 503 and json.loads(second.resp.read())["error"] == "busy"
        second.close()
        assert Client(d.urls[0], token).get("/search?q=wal")[0] == 200  # plain requests are unaffected
        # the search records a `search` event (Task 3g): take it first, or a slow runner can deliver it after the stop
        # and before the stream ends, where the end is checked (CI, 2026-12-16)
        assert first.next_kind("search")["data"]["agent"] == "guest"
        started = time.monotonic()
        d.stop()  # ends the open stream rather than waiting for its client
        assert time.monotonic() - started < 5
        assert first.next() is None
    finally:
        first.close()


def test_broadcaster_cuts_off_a_subscriber_that_falls_behind(vault, monkeypatch):
    from praetorium import stream

    monkeypatch.setattr(stream, "QUEUE_SIZE", 2)
    b = Broadcaster(vault, max_streams=2)
    slow, picky = b.subscribe(), b.subscribe(agent="Nobody")
    batch = [{"seq": n, "agent": "Finch", "note": None} for n in (1, 2, 3)]
    b._deliver(batch)
    assert slow.overflowed and slow.events.qsize() == 2
    assert not picky.overflowed and picky.events.empty()
    assert b.last == 3
    b.stop()
    assert slow.closed


# --- abandoned waits ---------------------------------------------------------------------------------------------
def _raw_request(url: str, token: str, method: str, path: str, body: dict | None, *, agent: str) -> socket.socket:
    host, port = url.removeprefix("http://").rsplit(":", 1)
    sock = socket.create_connection((host, int(port)))
    data = json.dumps(body).encode() if body is not None else b""
    head = (
        f"{method} {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\n"
        f"X-Praetorium-Agent: {agent}\r\nX-Praetorium-Session: {agent}-1\r\n"
        f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n"
    )
    sock.sendall(head.encode() + data)
    return sock


@pytest.mark.parametrize("kind", ["write", "read"])
def test_a_waiter_whose_client_leaves_gives_up_its_place(vault, daemon, token, client, kind):
    assert client.post("/leases", {"note": "SQLite", "section": "Gotchas"})[0] == 201
    if kind == "write":
        body = {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: queued.", "wait": 60}
        sock = _raw_request(daemon.urls[0], token, "POST", "/ops/append", body, agent="Wren")
        wait_for(lambda: client.get("/leases")[1]["waiting"])  # queued behind Finch
    else:
        sock = _raw_request(daemon.urls[0], token, "GET", "/notes/SQLite?section=Gotchas&wait=60", None, agent="Wren")
        wait_for(lambda: any(e["kind"] == "wait" and e["agent"] == "Wren" for e in events(vault)))
    started = time.monotonic()
    sock.close()

    def left() -> bool:
        return any(e["kind"] == "wait" and e["detail"].get("outcome") == "left" for e in events(vault))

    wait_for(left)
    assert time.monotonic() - started < 3
    assert client.get("/leases")[1]["waiting"] == []
    gone = [e for e in events(vault) if e["detail"].get("outcome") == "left"][-1]
    assert gone["agent"] == "Wren" and gone["detail"].get("read", False) == (kind == "read")


def test_a_cancelled_reservation_leaves_no_ticket(vault):
    """A short write's --wait reserves a ticket; if the wait is abandoned, the ticket must go with it."""
    with open_index(vault, load_schema(vault)) as index:
        scope = scope_for(index.note("Knowledge/SQLite.md"), "Gotchas")
    leases = Leases(vault)
    with acting_as({"agent": "Finch", "session": "s1"}):
        leases.acquire(scope)
    with acting_as({"agent": "Wren", "session": "s2"}), cancellable(lambda: True), pytest.raises(WaitCancelled):
        leases.reserve([scope], wait=30)
    _, waiting = leases.current()
    assert waiting == []
    with History(vault) as history:
        assert history.events(kinds=["wait"], limit=1)[0]["detail"]["outcome"] == "left"
