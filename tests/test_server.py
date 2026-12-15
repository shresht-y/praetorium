"""The engine's HTTP API (server.py, docs/http-api.md), Task 2d increment 2: tested against a running daemon."""

import json
import os
import socket
import stat
import sys
import time
from pathlib import Path
from urllib.parse import quote

import pytest

from conftest import Client, events
from praetorium.errors import UsageError
from praetorium.server import Daemon, Refuser, check_listen, parse_listen
from praetorium.server import main as daemon_main
from praetorium.tokens import TokenStore


# --- access ------------------------------------------------------------------------------------------------------
def test_listen_addresses_are_loopback_or_tailnet_only():
    for ok in ("127.0.0.1", "::1", "[::1]", "100.101.102.103", "fd7a:115c:a1e0::5"):
        check_listen(ok)
    assert check_listen("localhost") == "127.0.0.1"
    for bad in ("0.0.0.0", "::", "192.168.1.5", "10.0.0.2", "8.8.8.8", "100.128.0.1"):
        with pytest.raises(UsageError, match="Refusing to listen"):
            check_listen(bad)
    with pytest.raises(UsageError, match="IP address or localhost"):
        check_listen("example.com")
    assert parse_listen("127.0.0.1", 7341) == ("127.0.0.1", 7341)
    assert parse_listen("127.0.0.1:9000", 7341) == ("127.0.0.1", 9000)
    assert parse_listen("[::1]:9000", 7341) == ("::1", 9000)
    assert parse_listen("::1", 7341) == ("::1", 7341)
    with pytest.raises(UsageError, match="Bad port"):
        parse_listen("127.0.0.1:http", 7341)


def test_bearer_token_required_and_rotation_without_restart(daemon, tokens, token):
    url = daemon.urls[0]
    assert Client(url, None).get("/search?q=sqlite")[0] == 401
    status, body = Client(url, "prae_wrong").get("/search?q=sqlite")
    assert status == 401 and body["error"] == "unauthorized"
    assert Client(url, token).get("/search?q=sqlite")[0] == 200
    second, entry = tokens.new("rotated")  # rotation: both work at once
    assert Client(url, second).get("/search?q=sqlite")[0] == 200
    assert Client(url, token).get("/search?q=sqlite")[0] == 200
    time.sleep(0.01)  # a new modification time, even on coarse clocks
    assert [e.label for e in tokens.revoke("client")] == ["client"]
    assert Client(url, token).get("/search?q=sqlite")[0] == 401  # revoked: refused at once
    assert Client(url, second).get("/search?q=sqlite")[0] == 200
    assert entry.id in (tokens.path.read_text(encoding="utf-8")) and second not in tokens.path.read_text(
        encoding="utf-8"
    )  # the file stores digests, never tokens


def test_token_command(tmp_path, capsys):
    path = str(tmp_path / "t" / "tokens")
    assert daemon_main(["--token-file", path, "token", "new", "--label", "legion hub"]) == 0
    token = capsys.readouterr().out.strip()
    assert token.startswith("prae_") and TokenStore(Path(path)).check(token) is not None
    assert daemon_main(["--token-file", path, "token", "list"]) == 0
    listed = capsys.readouterr().out
    assert "legion hub" in listed and token not in listed
    assert daemon_main(["--token-file", path, "token", "revoke", "nope"]) == 1
    assert daemon_main(["--token-file", path, "token", "revoke", listed.split()[0]]) == 0
    assert TokenStore(Path(path)).check(token) is None
    assert daemon_main(["--token-file", path, "serve", "--vault", str(tmp_path)]) == 1  # no tokens left
    assert "No tokens" in capsys.readouterr().err


def test_l9_revoke_names_one_token_and_existing_folders_keep_their_mode(tmp_path):
    folder = tmp_path / "shared"
    folder.mkdir()
    if sys.platform != "win32":
        os.chmod(folder, 0o755)
    store = TokenStore(folder / "tokens")
    _, first = store.new("hub")
    _, second = store.new("hub")
    if sys.platform != "win32":
        assert stat.S_IMODE(folder.stat().st_mode) == 0o755  # someone's folder: left as it was
        fresh = TokenStore(tmp_path / "made" / "here" / "tokens")
        fresh.new("x")
        assert stat.S_IMODE((tmp_path / "made" / "here").stat().st_mode) == 0o700  # made here: owner-only
    with pytest.raises(UsageError, match="names 2 tokens"):
        store.revoke("hub")  # a label two tokens share
    assert store.revoke(first.id[:4]) == []  # shorter than an id: no prefix match
    assert store.revoke(first.id) == [first]
    assert store.revoke("hub") == [second]  # now it names one
    assert store.entries() == []


def test_identity_comes_from_headers(vault, client, daemon, token):
    assert client.get("/search?q=wal")[0] == 200
    Client(daemon.urls[0], token).get("/notes/SQLite")  # no identity headers: a guest
    last = events(vault)[-2:]
    assert (last[0]["agent"], last[0]["role"], last[0]["session"]) == ("Finch", "vault", "task-7/1")
    assert last[1]["agent"] == "guest"
    status, body = Client(daemon.urls[0], token, agent="x" * 200).get("/search?q=wal")
    assert status == 400 and "X-Praetorium-Agent" in body["message"]


def test_l4_identity_headers_are_read_as_utf8(vault, daemon, token):
    url = daemon.urls[0]
    assert Client(url, token).get("/search?q=wal", headers={"X-Praetorium-Agent": "Łukasz".encode()})[0] == 200
    assert Client(url, token).get("/search?q=wal", headers={"X-Praetorium-Agent": "José".encode("latin-1")})[0] == 200
    assert [e["agent"] for e in events(vault)[-2:]] == ["Łukasz", "José"]


def test_m3_the_reserved_agent_is_refused(vault, daemon, token):
    for name in ("external", "EXTERNAL"):
        status, body = Client(daemon.urls[0], token, agent=name).post(
            "/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-12-01: posing as an outside edit."}
        )
        assert (status, body["error"]) == (400, "usage") and "reserved" in body["message"]
    assert not [e for e in events(vault) if e["agent"].casefold() == "external"]


# --- reading -----------------------------------------------------------------------------------------------------
def test_read_endpoints(client):
    status, body = client.get("/search?q=" + quote("database is locked") + "&limit=1")
    assert status == 200 and body["results"][0]["note"] == "Knowledge/SQLite.md" and body["tokens"] > 0
    status, body = client.get("/notes/sqlite3")
    assert status == 200 and body["tier"] == "summary" and body["lease"] is None
    status, body = client.get("/notes?path=" + quote("Knowledge/SQLite.md") + "&section=Gotchas")
    assert body["tier"] == "section" and body["section"] == "Gotchas" and body["section_hash"]
    status, body = client.get("/notes/SQLite?block=b-bm25")
    assert body["tier"] == "block" and body["line"] == 23
    status, body = client.get("/notes/" + quote("Knowledge/SQLite.md", safe="") + "?tier=full")
    assert body["text"].startswith("---")
    status, body = client.get("/notes/demo/neighbors")
    assert status == 200 and {n["path"] for n in body["neighbors"]} >= {"Knowledge/SQLite.md", "Home.md"}
    status, body = client.get("/notes/demo-app/backlinks?unlinked=1")
    assert {x["note"] for x in body["linked"]} == {"Home.md", "Knowledge/SQLite.md"} and body["unlinked"]
    status, body = client.get("/graph")
    paths = {n["path"] for n in body["nodes"]}
    assert {"Home.md", "Knowledge/SQLite.md", "Projects/demo-app.md"} <= paths
    assert any(e["src"] == "Home.md" and e["dest"] == "Projects/demo-app.md" for e in body["edges"])
    sqlite = next(n for n in body["nodes"] if n["path"] == "Knowledge/SQLite.md")
    assert sqlite["updated"] == "2026-11-01" and sqlite["tags"][:2] == ["knowledge", "database"]  # Task 3c
    assert all(set(n) == {"path", "target"} for n in body["nodes"] if n["path"] is None)  # unresolved: unchanged
    status, body = client.get("/graph?local=demo-app&hops=1")
    assert "Projects/demo-app.md" in {n["path"] for n in body["nodes"]}
    assert all(e["dest"] is None or e["dest"] in {n["path"] for n in body["nodes"]} for e in body["edges"])
    status, body = client.get("/events?agent=Finch&limit=3")
    assert status == 200 and len(body["events"]) == 3 and body["events"][0]["kind"] == "backlinks"
    status, body = client.get("/agents")
    me = next(a for a in body["agents"] if a["agent"] == "Finch")
    assert me["state"] == "reading" and me["session"] == "task-7/1"
    assert me["profile"] is None and me["profile_by"] is None  # the fixture vault has no profiles (Task 3b)
    assert body["profiles"] == []


def test_write_endpoints(client, vault):
    status, body = client.post("/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: via HTTP."})
    assert status == 200 and body["note"] == "Knowledge/SQLite.md" and body["hash"]
    status, body = client.post(
        "/ops/supersede",
        {"note": "SQLite", "match": "via HTTP", "text": "now via the engine.", "if_match": body["hash"]},
    )
    assert status == 200
    status, body = client.post("/ops/set-props", {"note": "SQLite", "props": {"owner": "Finch", "applies_to": None}})
    assert status == 200
    status, body = client.post(
        "/ops/create",
        {"type": "knowledge", "title": "New one", "props": {"summary": "Short."}, "body": "# New one\n\n## Gotchas\n"},
    )
    assert status == 201 and body["note"] == "Knowledge/New one.md"
    status, body = client.post("/ops/draft", {"type": "knowledge", "title": "Idea"})
    assert status == 201 and body["note"] == "Inbox/drafts/Idea.md"
    _, read = client.get("/notes/demo-app?section=Summary")
    status, lease = client.post("/leases", {"note": "demo-app", "section": "Summary", "ttl": 60})
    assert status == 201 and lease["token"]
    status, body = client.post(
        "/ops/replace-section",
        {
            "note": "demo-app",
            "section": "Summary",
            "body": "Rewritten.",
            "if_match": read["section_hash"],
            "lease": lease["token"],
        },
    )
    assert status == 200 and body["section"] == "Summary"
    assert client.call("DELETE", f"/leases/{lease['token']}")[0] == 200
    status, body = client.post("/ops/rename", {"note": "demo-app", "path": "Projects/Web app"})
    assert status == 200 and body["new"] == "Projects/Web app.md" and body["links"] == 3
    status, body = client.get("/versions/" + quote("Web app"))
    assert [v["op"] for v in body["versions"]][:2] == ["rename", "write"]
    first = body["versions"][-1]["hash"]
    status, body = client.get(f"/versions/{quote('Web app')}/{first}")
    assert status == 200 and body["text"].startswith("---")
    writes = [e for e in events(vault) if e["kind"] in ("append", "rename")]
    assert {e["agent"] for e in writes} == {"Finch"}


def test_lease_endpoints_and_holders(client, daemon, token):
    other = Client(daemon.urls[0], token, agent="Wren", session="task-8/1")
    status, lease = client.post("/leases", {"note": "SQLite", "section": "Gotchas"})
    assert status == 201
    _, mine = client.get("/leases")
    _, theirs = other.get("/leases?note=SQLite")
    assert mine["leases"][0]["token"] == lease["token"] and "token" not in theirs["leases"][0]
    status, body = other.get("/notes/SQLite?section=Gotchas")
    assert status == 200 and body["lease"]["agent"] == "Finch"
    status, body = other.post("/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: blocked."})
    assert status == 423 and body["error"] == "lease_held" and body["holders"][0]["agent"] == "Finch"
    assert "token" not in json.dumps(body["holders"])
    status, body = other.post(
        "/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: waited.", "wait": 0.5}
    )
    assert status == 504 and body["error"] == "timeout" and body["waited"] > 0
    status, body = other.get("/notes/SQLite?section=Gotchas&wait=0.3")
    assert status == 504
    assert other.post(f"/leases/{lease['token']}/renew", {"ttl": 60})[0] == 409  # not its holder
    assert other.call("DELETE", f"/leases/{lease['token']}")[0] == 409
    status, body = client.post(f"/leases/{lease['token']}/renew", {"ttl": 60})
    assert status == 200 and body["limit"] is False
    assert client.call("DELETE", f"/leases/{lease['token']}")[0] == 200


# --- errors ------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("method", "path", "body", "expected"),
    [
        ("GET", "/search?q=x&unit=paragraph", None, (400, "usage")),
        ("GET", "/search?q=x&limit=lots", None, (400, "usage")),
        ("GET", "/search?q=x&limit=0", None, (400, "usage")),
        ("GET", "/search?q=" + quote("(sqlite"), None, (400, "usage")),
        ("GET", "/search?q=x&all=maybe", None, (400, "usage")),
        ("GET", "/notes/SQLite?tier=everything", None, (400, "usage")),
        ("GET", "/notes/SQLite?section=Nope", None, (400, "usage")),
        ("GET", "/notes", None, (400, "usage")),
        ("GET", "/notes/" + quote("no such note"), None, (404, "not_found")),
        ("GET", "/nowhere", None, (404, "not_found")),
        ("DELETE", "/search", None, (405, "method_not_allowed")),
        ("GET", "/versions/SQLite/000000000000", None, (404, "not_found")),
        ("POST", "/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "undated"}, (409, "refused")),
        ("POST", "/ops/append", {"note": "SQLite", "section": "Gotchas"}, (400, "usage")),
        ("POST", "/ops/append", {"note": "SQLite", "section": 3, "text": "x"}, (400, "usage")),
        ("POST", "/ops/append", {"note": "SQLite", "section": "G", "text": "x", "wait": 9999}, (400, "usage")),
        (
            "POST",
            "/ops/append",
            {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: x", "if_match": "abc"},
            (409, "refused"),
        ),
        ("POST", "/ops/supersede", {"note": "SQLite", "block": "b-bm25", "text": "x"}, (400, "usage")),
        ("POST", "/ops/set-props", {"note": "SQLite", "props": {"a": 1}}, (400, "usage")),
        ("POST", "/ops/set-props", {"note": "SQLite"}, (400, "usage")),
        ("POST", "/ops/replace-section", {"note": "SQLite", "section": "Gotchas", "body": "x"}, (400, "usage")),
        ("POST", "/leases", {"note": "SQLite", "ttl": 5000}, (409, "refused")),
        ("POST", "/leases/nope/renew", {}, (409, "refused")),
    ],
)
def test_error_codes(client, method, path, body, expected):
    got, payload = client.call(method, path, body)
    assert (got, payload["error"]) == expected, payload
    assert payload["message"]


def test_bad_bodies(client):
    status, body = client.post("/ops/append", raw=b"{not json")
    assert status == 400 and "JSON" in body["message"]
    status, body = client.post("/ops/append", raw=b"[1, 2]")
    assert status == 400 and "object" in body["message"]
    status, body = client.post("/ops/append", raw=b"x" * 1_000_001)
    assert status == 413


def test_connection_cap_answers_503(vault, tokens):
    tokens.new("t")
    token, _ = tokens.new("c")
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, max_connections=1) as d:
        host, port = d.listeners[0].server_address[:2]
        hog = socket.create_connection((host, port))  # holds the only worker while it sends nothing
        try:
            time.sleep(0.2)
            status, body = Client(d.urls[0], token).get("/search?q=x")
            assert status == 503 and body["error"] == "busy"
        finally:
            hog.close()
        deadline = time.monotonic() + 5
        while Client(d.urls[0], token).get("/search?q=wal")[0] != 200:
            assert time.monotonic() < deadline
            time.sleep(0.05)


def test_a_refused_connection_still_reads_its_503(vault, tokens):
    """Over the cap, the engine answers 503 as soon as it accepts, before the request arrives. If it then closed
    the socket, the request arriving afterwards would make the OS reset the connection, and on Windows the reset
    destroys the 503 the client already received (about 1 run in 5 of the test above failed with WinError 10053).
    The engine keeps a refused socket open to read the request out until the client closes, so the client always
    gets its answer, and a silent connection doesn't hold up the next refusal."""
    token, _ = tokens.new("c")
    request = f"GET /search?q=x HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\n\r\n".encode()
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, max_connections=1) as d:
        address = d.listeners[0].server_address[:2]
        hog = socket.create_connection(address)  # holds the only worker
        silent = socket.create_connection(address)  # refused too, and never sends or closes
        try:
            for _ in range(5):
                with socket.create_connection(address, timeout=5) as s:
                    time.sleep(0.3)  # the engine has answered by now (its accept loop polls every 0.2 s)
                    s.sendall(request)  # the request reaches a socket the engine has already answered on
                    answer = b""
                    while chunk := s.recv(65536):
                        answer += chunk
                assert answer.startswith(b"HTTP/1.1 503 ") and b'"busy"' in answer
        finally:
            hog.close()
            silent.close()


def test_the_refuser_caps_what_it_keeps_open_and_closes_all_on_stop():
    def read_all(sock):
        sock.settimeout(5)
        data = b""
        while chunk := sock.recv(65536):
            data += chunk
        return data

    refuser = Refuser(limit=1, linger=30)
    kept, kept_peer = socket.socketpair()
    over, over_peer = socket.socketpair()
    try:
        refuser.refuse(kept)  # answered, then kept open to read the request out
        refuser.refuse(over)  # over the limit: answered and closed at once
        assert over.fileno() == -1 and read_all(over_peer).startswith(b"HTTP/1.1 503 ")
        assert kept.fileno() != -1 and read_all(kept_peer).startswith(b"HTTP/1.1 503 ")  # the answer has ended
        refuser.stop()
        assert kept.fileno() == -1  # stopping closes what was kept open
        late, late_peer = socket.socketpair()
        refuser.refuse(late)
        assert late.fileno() == -1
        late_peer.close()
    finally:
        refuser.stop()
        for s in (kept, kept_peer, over, over_peer):
            s.close()


def test_the_refuser_keeps_going_after_an_error(monkeypatch):
    """Audit M2 (the refuser's half): an error in its thread used to end it, leaving every later refused socket
    open until the cap. Now it logs, closes what it held, and carries on."""
    import selectors

    from praetorium import server

    failures: list[int] = []

    class Flaky(selectors.DefaultSelector):  # type: ignore[misc,valid-type]
        def select(self, timeout=None):
            if not failures:
                failures.append(1)
                raise ValueError("filedescriptor out of range in select()")
            return super().select(timeout)

    monkeypatch.setattr(server.selectors, "DefaultSelector", Flaky)
    logged: list[str] = []
    refuser = Refuser(linger=30, log=logged.append)
    pairs = [socket.socketpair() for _ in range(2)]
    try:
        refuser.refuse(pairs[0][0])  # its first look fails: the socket is closed, the thread lives on
        deadline = time.monotonic() + 5
        while pairs[0][0].fileno() != -1:
            assert time.monotonic() < deadline, "the refuser never recovered"
            time.sleep(0.05)
        assert failures and any("out of range" in line for line in logged)
        refuser.refuse(pairs[1][0])  # served as usual afterwards
        pairs[1][1].close()  # the client goes: the refuser notices and closes its end
        deadline = time.monotonic() + 5
        while pairs[1][0].fileno() != -1:
            assert time.monotonic() < deadline, "the refuser stopped serving"
            time.sleep(0.05)
        # the refuser counts a socket out just after closing it, so wait for the count too (issue #13)
        while refuser._count != 0:
            assert time.monotonic() < deadline, f"the refuser still counts {refuser._count} open"
            time.sleep(0.01)
    finally:
        refuser.stop()
        for pair in pairs:
            for s in pair:
                s.close()


# --- a burst of connections (#51) ---------------------------------------------------------------------------------
def test_51_a_burst_waits_while_the_accept_loop_is_held(vault, tokens, monkeypatch):
    """Connections arriving while the accept loop is behind (its thread waiting for the GIL behind busy workers, or
    starting a pool thread) wait in the listen queue. With the old queue of 5, Windows refused the next connection
    outright (or reset one it had already completed), and Linux dropped its SYN, so a burst of agents saw errors.
    Holding the loop here makes "behind" last as long as the test needs."""
    import threading

    from praetorium import server

    token, _ = tokens.new("c")
    burst = 40  # far over the old queue of 5, well within the new one
    assert burst < server.LISTEN_BACKLOG
    request = f"GET /health HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n".encode()
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True) as d:
        release = threading.Event()
        take_peer = d.engine.take_peer

        def held(host: str) -> bool:  # the listener thread stops here, inside the first connection it accepted
            release.wait(30)
            return take_peer(host)

        monkeypatch.setattr(d.engine, "take_peer", held)
        address = d.listeners[0].server_address[:2]
        socks: list[socket.socket] = []
        try:
            for _ in range(burst):
                # with a full queue: refused after ~2 s on Windows; on Linux the connect times out
                socks.append(socket.create_connection(address, timeout=3))
                socks[-1].sendall(request)
            release.set()
            for s in socks:
                assert answer(s).startswith(b"HTTP/1.1 200 ")
        finally:
            release.set()
            for s in socks:
                s.close()


# --- holding workers (audit 2d M4, L1, L6) ------------------------------------------------------------------------
def answer(sock: socket.socket, timeout: float = 5.0) -> bytes:
    """Everything the engine sends on `sock` until it closes the connection."""
    sock.settimeout(timeout)
    data = b""
    try:
        while chunk := sock.recv(65536):
            data += chunk
    except (ConnectionResetError, ConnectionAbortedError):
        pass
    return data


def test_m4_headers_trickled_in_are_cut_off_by_the_deadline(daemon, monkeypatch):
    """A socket timeout applies per read, so a client sending a byte every few seconds held its worker forever.
    The line and headers now have one deadline, however the bytes arrive."""
    from praetorium.server import Handler

    monkeypatch.setattr(Handler, "timeout", 1.0)
    host, port = daemon.listeners[0].server_address[:2]
    request = b"GET /search?q=wal HTTP/1.1\r\nHost: x\r\nX-Padding: " + b"y" * 40 + b"\r\n\r\n"
    with socket.create_connection((host, port)) as s:
        s.settimeout(0.2)
        start, closed = time.monotonic(), False
        for byte in request:
            try:
                s.sendall(bytes([byte]))
                closed = s.recv(65536) == b""
            except TimeoutError:
                continue  # still open: trickle the next byte
            except OSError:
                closed = True
            if closed:
                break
        assert closed, "the trickled request was served in full"
        assert time.monotonic() - start < 3


def test_m4_a_body_trickled_in_gets_408(daemon, token, monkeypatch):
    from praetorium import server

    monkeypatch.setattr(server, "BODY_FLOOR_S", 0.5)
    host, port = daemon.listeners[0].server_address[:2]
    body = json.dumps({"note": "SQLite", "section": "Gotchas", "text": "2026-12-01: slow."}).encode()
    head = (
        f"POST /ops/append HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\n"
        f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n"
    ).encode()
    with socket.create_connection((host, port)) as s:
        s.sendall(head)
        start = time.monotonic()
        for byte in body[:3]:  # a few bytes, then silence: the deadline passes while the body is incomplete
            time.sleep(0.1)
            s.sendall(bytes([byte]))
        got = answer(s)  # (a client still sending when the engine closes may see a reset instead, as with 413)
    assert got.startswith(b"HTTP/1.1 408 ") and b'"request_timeout"' in got
    assert time.monotonic() - start < 4


def test_m4_one_tailnet_address_can_hold_only_its_share_of_workers(vault, tokens, monkeypatch):
    from praetorium import server

    assert not server.peer_capped("127.0.0.1") and not server.peer_capped("::1")  # a local fleet shares the pool
    assert server.peer_capped("100.101.102.103") and server.peer_capped("fd7a:115c:a1e0::5")
    monkeypatch.setattr(server, "peer_capped", lambda host: True)  # treat this test's loopback as a tailnet peer
    token, _ = tokens.new("c")
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, max_per_peer=1) as d:
        host, port = d.listeners[0].server_address[:2]
        hog = socket.create_connection((host, port))  # holds this address's only worker while it sends nothing
        try:
            time.sleep(0.3)
            status, body = Client(d.urls[0], token).get("/search?q=wal")
            assert status == 503 and body["error"] == "busy"  # the pool has 63 idle workers, the peer none
        finally:
            hog.close()
        deadline = time.monotonic() + 5
        while Client(d.urls[0], token).get("/search?q=wal")[0] != 200:  # its worker freed: served again
            assert time.monotonic() < deadline
            time.sleep(0.05)
        while d.engine._peers:  # each connection gives its place back when it ends
            assert time.monotonic() < deadline
            time.sleep(0.05)


def test_l1_without_a_token_the_body_is_neither_parsed_nor_read(daemon, token):
    url = daemon.urls[0]
    deep = b"[" * 200_000
    status, body = Client(url, None).post("/ops/append", raw=deep)
    assert (status, body["error"]) == (401, "unauthorized")  # was 500 and a RecursionError traceback in the log
    status, body = Client(url, token).post("/ops/append", raw=deep)
    assert (status, body["error"]) == (400, "usage") and "JSON" in body["message"]
    host, port = daemon.listeners[0].server_address[:2]
    with socket.create_connection((host, port)) as s:  # declares 2 MB and sends none of it
        s.sendall(b"POST /ops/append HTTP/1.1\r\nHost: x\r\nContent-Length: 2000000\r\n\r\n")
        start = time.monotonic()
        got = answer(s)
    assert got.startswith(b"HTTP/1.1 401 ") and time.monotonic() - start < 2  # not read: answered and closed


def test_l6_lease_tokens_stay_out_of_the_log(vault, tokens, capsys):
    from praetorium.leases import lease_ref

    token, _ = tokens.new("c")
    with Daemon(vault, tokens, [("127.0.0.1", 0)]) as d:
        finch = Client(d.urls[0], token, agent="Finch", session="s")
        lease = finch.post("/leases", {"note": "SQLite"})[1]["token"]
        assert finch.post(f"/leases/{lease}/renew", {"ttl": 60})[0] == 200
        assert finch.call("DELETE", f"/leases/{lease}")[0] == 200
    log = capsys.readouterr().err
    assert lease not in log
    assert f"POST /leases/{lease_ref(lease)}/renew 200 Finch" in log and f"DELETE /leases/{lease_ref(lease)} 200" in log


def test_threads_reuse_their_api(vault, tokens, monkeypatch):
    """Audit L3: the old bound (at most 10 `Api`s for 10 requests) held without any reuse."""
    from praetorium import server

    made: list[object] = []
    real = server.Api

    def counting(*args, **kwargs):
        made.append(1)
        return real(*args, **kwargs)

    monkeypatch.setattr(server, "Api", counting)
    token, _ = tokens.new("c")
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, max_connections=2) as d:
        for _ in range(10):
            assert Client(d.urls[0], token).get("/search?q=wal")[0] == 200
    assert 1 <= len(made) <= 2  # one per worker thread at most


TIGHT = r"""[bullets]
start_pattern = '^(\d{4}-\d{2}-\d{2}|Task \d+):'
max_words = 3
superseded_marker = "**Superseded"
"""  # the default [bullets] table with max_words cut from 60 to 3


def test_l7_the_engine_rereads_a_changed_schema(vault, tokens):
    """Audit L7: each worker kept the schema it loaded first, so after the owner changed it the engine and
    direct-mode commands enforced different rules."""
    token, _ = tokens.new("c")
    text = {"note": "SQLite", "section": "Gotchas"}
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, max_connections=1) as d:  # one worker, one Api
        finch = Client(d.urls[0], token, agent="Finch")
        assert finch.post("/ops/append", {**text, "text": "2026-12-01: five words in all."})[0] == 200
        (vault / ".praetorium" / "schema.toml").write_text(TIGHT, encoding="utf-8")
        status, body = finch.post("/ops/append", {**text, "text": "2026-12-01: five more words here."})
        assert (status, body["error"]) == (409, "refused") and "words" in body["message"]
        assert len(d.engine._apis) == 1  # the old one was closed, not leaked


# --- limits nothing else covers (audit L2) ------------------------------------------------------------------------
def test_l2_an_idle_connection_is_closed_after_the_timeout(daemon, monkeypatch):
    from praetorium.server import Handler

    monkeypatch.setattr(Handler, "timeout", 0.5)
    host, port = daemon.listeners[0].server_address[:2]
    with socket.create_connection((host, port)) as s:
        start = time.monotonic()
        assert answer(s) == b""  # closed without a word
        assert time.monotonic() - start < 3


def test_l2_a_body_over_the_drain_limit_is_not_read(daemon, token):
    host, port = daemon.listeners[0].server_address[:2]
    with socket.create_connection((host, port)) as s:  # declares 9 MB, sends none of it
        s.sendall(
            f"POST /ops/append HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\n"
            "Content-Length: 9000000\r\n\r\n".encode()
        )
        start = time.monotonic()
        got = answer(s)
    assert got.startswith(b"HTTP/1.1 413 ") and time.monotonic() - start < 2


def test_l2_identity_headers_must_be_printable(client, daemon, token):
    status, body = Client(daemon.urls[0], token, agent="a\x1bb").get("/search?q=wal")
    assert status == 400 and "printable" in body["message"]  # no terminal escapes in the engine's log


def test_shared_names_over_http(client, vault):
    """Task 2g: the refusal's details in the 409 body; `shared_name` lets the write through."""
    body = {"type": "project", "title": "SQLite", "props": {"summary": "s"}}
    status, answer = client.post("/ops/create", body)
    assert (status, answer["error"]) == (409, "refused")
    assert answer["path"] == "Projects/SQLite.md" and answer["shared_with"] == ["Knowledge/SQLite.md"]
    assert {(ln["note"], ln["line"], ln["change"]) for ln in answer["links"]} == {
        ("Home.md", 11, "captured"),
        ("Projects/demo-app.md", 19, "captured"),
    }
    status, answer = client.post("/ops/create", {**body, "shared_name": "yes"})
    assert status == 400 and "'shared_name' must be true or false" in answer["message"]
    status, answer = client.post("/ops/draft", {**body, "shared_name": True})
    assert status == 201 and answer["note"] == "Inbox/drafts/SQLite.md" and answer["links"] == 2
    status, answer = client.post("/ops/rename", {"note": "Old trick", "path": "Knowledge/Home"})
    assert status == 409 and answer["links"] == [] and answer["shared_with"] == ["Home.md"]
    status, answer = client.post("/ops/rename", {"note": "Old trick", "path": "Knowledge/Home", "shared_name": True})
    assert status == 200 and answer["shared_with"] == ["Home.md"]
    status, answer = client.post("/ops/create", {**body, "title": "Fresh", "shared_name": False})
    assert status == 201 and "shared_with" not in answer


# --- a listen address that comes up late (Task 2h increment 3) -----------------------------------------------------
ABSENT = "100.127.255.254"  # in the tailnet's range, on no machine that runs these tests


def _engine_info(vault) -> dict:
    """engine.json, read while the engine may be replacing it: on Windows, a read that meets `os.replace` can be
    refused for a moment, so it is tried again (the Phase 2 gate's flake of the 2h L3 test)."""
    path = vault / ".praetorium" / "engine.json"
    deadline = time.monotonic() + 5
    while True:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except OSError:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.02)


def _until(check, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)


def test_a_listen_address_this_machine_lacks_yet_is_tried_again_until_it_binds(vault, tokens, monkeypatch, capsys):
    """On the hub the engine starts at boot, often before Tailscale has its address. It must serve loopback at once
    and pick up the tailnet address when it appears, not fail (Task Scheduler wouldn't restart it: increment 1)."""
    import errno

    from praetorium import server

    token, _ = tokens.new("t")
    monkeypatch.setattr(server, "LATE_BIND_S", 0.02)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        late = int(s.getsockname()[1])
    state = {"mode": "absent", "denied": 0}

    class Late(server.Listener):
        def __init__(self, address, engine):
            if address[1] == late and state["mode"] == "absent":
                raise OSError(errno.EADDRNOTAVAIL, "The requested address is not valid in its context")
            if address[1] == late and state["mode"] == "denied":
                state["denied"] += 1
                raise PermissionError(errno.EACCES, "An attempt was made to access a socket in a forbidden way")
            super().__init__(address, engine)

    monkeypatch.setattr(server, "Listener", Late)
    d = Daemon(vault, tokens, [("127.0.0.1", 0), ("127.0.0.1", late)], quiet=True)
    d.start()
    try:
        first, late_url = d.urls[0], f"http://127.0.0.1:{late}"
        status, health = Client(first, token).get("/health")
        assert status == 200 and (health["listening"], health["waiting"]) == ([first], [late_url])
        assert health["git_sync"] is False and health["pid"] == os.getpid() and health["version"]
        assert health["started"].endswith("Z")
        assert _engine_info(vault)["urls"] == [first]
        state["mode"] = "denied"  # another error meanwhile: said once, and tried again
        _until(lambda: state["denied"] >= 3)
        state["mode"] = "present"
        _until(lambda: not d.addresses()["waiting"])
        assert Client(late_url, token).get("/agents")[0] == 200
        assert Client(late_url, token).get("/health")[1]["listening"] == [first, late_url]
        assert Client(first, token).post("/health", {})[0] == 405
        # the binder updates engine.json just after it stops waiting for the address
        _until(lambda: _engine_info(vault)["urls"] == [first, late_url])
    finally:
        d.stop()
    err = capsys.readouterr().err
    assert err.count(f"can't listen on {late_url} yet: ") == 1 and "forbidden" in err
    assert f"praetoriumd: now listening on {late_url}" in err


def test_an_engine_waiting_for_an_address_stops_cleanly(vault, tokens, monkeypatch):
    from praetorium import server

    monkeypatch.setattr(server, "LATE_BIND_S", 0.05)
    tokens.new("t")
    d = Daemon(vault, tokens, [(ABSENT, 7341)], quiet=True)  # a real address this machine doesn't have
    d.start()
    assert d.addresses() == {"listening": [], "waiting": [f"http://{ABSENT}:7341"]}
    started = time.monotonic()
    d.stop()
    assert time.monotonic() - started < 5 and d._binder is not None and not d._binder.is_alive()


def test_serve_says_which_addresses_it_waits_for_and_stops_on_request(vault, tokens, capsys):
    """`serve` in this process: what it says at start, and `praetoriumd stop`'s request ending its loop."""
    import threading

    tokens.new("t")
    state = vault / ".praetorium"

    def ask_to_stop() -> None:
        _until((state / "engine.json").exists)
        (state / "stop").write_text('{"user": "owner"}', encoding="utf-8")

    asker = threading.Thread(target=ask_to_stop)
    asker.start()
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--listen", f"{ABSENT}:7341", "--quiet"]
    assert daemon_main(argv) == 0
    asker.join(10)
    err = capsys.readouterr().err
    assert f"serving {vault} on no address yet" in err
    assert f"praetoriumd: waiting for http://{ABSENT}:7341: this machine doesn't have that address yet" in err
    assert "praetoriumd: stop requested by owner" in err and "praetoriumd: stopping" in err


# --- a client that goes away (Task 2h live check, F1) -------------------------------------------------------------
def test_f1_a_client_that_resets_its_connection_is_one_log_line(daemon, monkeypatch):
    """Windows PowerShell resets its keep-alive connections when it exits, and each reset was logged as a
    traceback. A client going away is now one line; anything else still logs its traceback."""
    listener = daemon.listeners[0]
    logged: list[str] = []
    monkeypatch.setattr(listener.engine, "log", logged.append)
    gone: list[OSError] = [ConnectionResetError(10054, "reset"), ConnectionAbortedError(), BrokenPipeError()]
    for error in gone:
        try:
            raise error
        except OSError:
            listener.handle_error(None, ("100.64.0.9", 50000))
    assert logged == [f"connection from ('100.64.0.9', 50000) closed by the client ({type(e).__name__})" for e in gone]
    logged.clear()
    try:
        raise ValueError("a bug")
    except ValueError:
        listener.handle_error(None, ("100.64.0.9", 50001))
    assert len(logged) == 1 and "connection error from" in logged[0] and "ValueError: a bug" in logged[0]


# --- audit 2h: engine.json and the late binder --------------------------------------------------------------------
def _late_listener(monkeypatch, ports: set[int], state: dict):
    import errno

    from praetorium import server

    class Late(server.Listener):
        def __init__(self, address, engine):
            if address[1] in ports and not state["present"]:
                raise OSError(errno.EADDRNOTAVAIL, "The requested address is not valid in its context")
            super().__init__(address, engine)

    monkeypatch.setattr(server, "Listener", Late)
    monkeypatch.setattr(server, "LATE_BIND_S", 0.02)


def _late_state() -> dict:
    """A late address's state: `present` once the machine has it, and the sockets that hold its ports meanwhile."""
    return {"present": False, "held": []}


def _held_port(state: dict) -> int:
    """A free port kept bound until `_arrive`: released at once, another connection could take it while the test
    waits, and the late bind would then fail on "address in use" until the wait ran out (seen on CI, 2026-12-15)."""
    held = socket.socket()
    held.bind(("127.0.0.1", 0))
    state["held"].append(held)
    return int(held.getsockname()[1])


def _arrive(state: dict) -> None:
    """The machine now has the late addresses: free their ports, and let the late binder bind them."""
    for held in state["held"]:
        held.close()  # closing twice is harmless, so `finally` can call this again
    state["present"] = True


def test_l3_engine_json_keeps_the_start_time_after_a_late_bind(vault, tokens, monkeypatch):
    token, _ = tokens.new("t")
    state = _late_state()
    late = _held_port(state)
    _late_listener(monkeypatch, {late}, state)
    d = Daemon(vault, tokens, [("127.0.0.1", 0), ("127.0.0.1", late)], quiet=True)
    d.start()
    try:
        time.sleep(1.1)  # past a second, so a new time would differ
        _arrive(state)
        _until(lambda: not d.addresses()["waiting"])
        _until(lambda: len(_engine_info(vault)["urls"]) == 2)
        info = _engine_info(vault)
        assert info["started"] == Client(d.urls[0], token).get("/health")[1]["started"] == d.engine.started
    finally:
        _arrive(state)
        d.stop()


def test_l4_a_failed_engine_json_write_is_said_and_the_engine_carries_on(vault, tokens, monkeypatch, capsys):
    """engine.json only names the engine in messages: a write that fails must not end the engine at start, nor end
    the late binder with an address still waiting."""
    from praetorium.errors import WriteRefused
    from praetorium.running import Claim

    tokens.new("t")
    state = _late_state()
    first, second = _held_port(state), _held_port(state)
    _late_listener(monkeypatch, {first, second}, state)
    real, failures = Claim.announce, {"left": 2}

    def flaky(self, *args, **kwargs):
        if failures["left"]:
            failures["left"] -= 1
            raise WriteRefused("engine.json stayed locked by another program, so it wasn't written.")
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Claim, "announce", flaky)
    d = Daemon(vault, tokens, [("127.0.0.1", 0), ("127.0.0.1", first), ("127.0.0.1", second)], quiet=True)
    d.start()  # the first announce fails: the engine starts anyway
    try:
        _arrive(state)  # both bind; the next announce fails too, and the binder carries on
        _until(lambda: not d.addresses()["waiting"])
        assert len(d.addresses()["listening"]) == 3
        _until((vault / ".praetorium" / "engine.json").exists)
    finally:
        _arrive(state)
        d.stop()
    assert capsys.readouterr().err.count("can't update ") == 2


def test_l10_a_listener_bound_as_the_engine_stops_is_closed_not_kept(vault, tokens, monkeypatch):
    """The late binder can bind just as `stop()` begins; `stop()` won't see that listener, so the binder closes it."""
    from praetorium import server

    tokens.new("t")
    state = _late_state()
    late = _held_port(state)
    _late_listener(monkeypatch, {late}, state)
    closed: list[object] = []
    d = Daemon(vault, tokens, [("127.0.0.1", 0), ("127.0.0.1", late)], quiet=True)
    real_bind = d._bind

    def bind_as_stop_begins(addr):
        listener = real_bind(addr)
        if listener is not None:
            d._stopping.set()  # stop() began between the bind and the binder taking the lock
            real_close = listener.server_close
            listener.server_close = lambda: (closed.append(listener), real_close())  # type: ignore[method-assign]
        return listener

    monkeypatch.setattr(d, "_bind", bind_as_stop_begins)
    d.start()
    try:
        _arrive(state)
        _until(lambda: bool(closed))
        assert d.addresses()["listening"] == [d.urls[0]] and len(d.listeners) == 1
        with socket.socket() as probe:  # the port is free again: nothing kept it
            probe.bind(("127.0.0.1", late))
    finally:
        _arrive(state)
        d.stop()
    assert server.LATE_BIND_S == 0.02


def test_l10_a_crash_writes_its_traceback_to_the_log_file(vault, tokens, tmp_path, monkeypatch):
    from praetorium import server

    tokens.new("t")
    log = tmp_path / "logs" / "engine.log"

    def crash(args):
        raise RuntimeError("a bug in serve")

    monkeypatch.setattr(server, "_run", crash)
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--log-file", str(log)]
    with pytest.raises(RuntimeError, match="a bug in serve"):
        daemon_main(argv)
    text = log.read_text(encoding="utf-8")
    assert "Traceback (most recent call last)" in text and "RuntimeError: a bug in serve" in text


def _keep_alive_daemon(vault, tokens):
    token, _ = tokens.new("t")
    d = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
    d.start()
    host, port = d.urls[0].removeprefix("http://").rsplit(":", 1)
    return d, token, (host, int(port))


def test_an_idle_keep_alive_connection_does_not_hold_up_stop(vault, tokens):
    """A browser keeps its connection open between requests (HTTP/1.1 keep-alive) and polls more often than the idle
    timeout. A worker waiting for that connection's next request must give up as the engine stops, or a hub tab left
    open holds up `praetoriumd stop` (Task 3a, increment 5 live check: about 80 s)."""
    import http.client

    from praetorium.server import IDLE_TIMEOUT_S

    d, token, (host, port) = _keep_alive_daemon(vault, tokens)
    conn = http.client.HTTPConnection(host, port, timeout=30)
    try:
        conn.request("GET", "/health", headers={"Authorization": f"Bearer {token}"})
        reply = conn.getresponse()
        reply.read()
        assert reply.status == 200 and not reply.will_close  # the connection stays open for the next request
    finally:
        started = time.monotonic()
        d.stop()
        took = time.monotonic() - started
        conn.close()
    assert took < IDLE_TIMEOUT_S / 5, f"stop took {took:.1f} s with an idle connection open"


def test_a_request_arriving_as_the_engine_stops_is_still_answered(vault, tokens):
    """Only the wait for a request that hasn't begun is cut short: one partway in is read and answered."""
    import threading

    d, token, address = _keep_alive_daemon(vault, tokens)
    with socket.create_connection(address, timeout=10) as sock:
        sock.sendall(b"GET /health HTTP/1.1\r\nHost: x\r\n")  # the rest of the headers come later
        time.sleep(0.2)  # the worker has the first bytes
        stopper = threading.Thread(target=d.stop)
        stopper.start()
        time.sleep(0.5)
        sock.sendall(f"Authorization: Bearer {token}\r\n\r\n".encode())
        answer = b""
        while chunk := sock.recv(65536):
            answer += chunk
        stopper.join(10)
    assert not stopper.is_alive()
    assert answer.startswith(b"HTTP/1.1 200 ")


def test_audit_m3_the_graph_revalidates_with_an_etag(daemon, token, client):
    """Task 3c, audit M3: the live graph asks again after every write; an unchanged answer is a bodiless 304."""
    from test_vault_files import ask, bearer

    status, headers, body = ask(daemon, "/graph", headers=bearer(token))
    tag = headers["ETag"]
    assert status == 200 and tag.startswith('"') and json.loads(body)["nodes"]
    assert headers["Cache-Control"] == "no-store"  # nothing of the vault kept on the browser's disk
    status, headers, body = ask(daemon, "/graph", headers={**bearer(token), "If-None-Match": f'"other", {tag}'})
    assert (status, body, headers["ETag"]) == (304, b"", tag)
    # the vault changes: the old tag no longer matches, and a new one comes with the new answer
    status, _ = client.post(
        "/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-12-09: a longer note, more tokens."}
    )
    assert status == 200
    status, headers, body = ask(daemon, "/graph", headers={**bearer(token), "If-None-Match": tag})
    assert status == 200 and headers["ETag"] != tag and json.loads(body)["nodes"]
    # other answers carry no tag
    _, headers, _ = ask(daemon, "/health", headers=bearer(token))
    assert "ETag" not in headers


def test_render_read_over_http(client):
    """`render=1` (Task 3e) adds properties, the outline and the resolved links; graph nodes carry aliases."""
    status, body = client.get("/notes?path=" + quote("Knowledge/SQLite.md") + "&tier=full&render=1")
    assert status == 200 and body["tier"] == "full" and body["text"].startswith("---")
    assert body["properties"]["aliases"] == ["sqlite3", "FTS5"]
    assert body["resolved"]["demo-app"] == "Projects/demo-app.md"
    _, summary = client.get("/notes/SQLite?tier=summary")
    assert body["outline"] == summary["outline"]
    _, plain = client.get("/notes/SQLite?tier=full&render=0")
    assert "resolved" not in plain and "properties" not in plain
    _, graph = client.get("/graph")
    assert next(n for n in graph["nodes"] if n["path"] == "Knowledge/SQLite.md")["aliases"] == ["sqlite3", "FTS5"]
