"""MCP over streamable HTTP at the engine's /mcp (Task 2e increment 2)."""

import http.client
import json
import socket
import threading
import time

import pytest

from conftest import Client, events
from praetorium import mcp
from praetorium.server import Daemon, origin_allowed

MODERN = {mcp.META_VERSION: mcp.LATEST, mcp.META_CAPABILITIES: {}}
FINCH = {"X-Praetorium-Agent": "Finch", "X-Praetorium-Role": "vault", "X-Praetorium-Session": "task-7/1"}


def post(url, token, message, *, raw=None, headers=None, method="POST"):
    """(status, headers, decoded body or None) for one request to /mcp."""
    host, port = url.removeprefix("http://").rsplit(":", 1)
    conn = http.client.HTTPConnection(host, int(port), timeout=30)
    try:
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if token is not None:
            h["Authorization"] = f"Bearer {token}"
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}  # None leaves a header out
        data = raw if raw is not None else (json.dumps(message).encode() if message is not None else None)
        conn.request(method, "/mcp", body=data, headers=h)
        resp = conn.getresponse()
        body = resp.read()
        return resp.status, dict(resp.getheaders()), json.loads(body) if body else None
    finally:
        conn.close()


def modern_call(url, token, tool, arguments, msg_id=1, **extra_headers):
    message = {
        "jsonrpc": "2.0",
        "id": msg_id,
        "method": "tools/call",
        "params": {"name": tool, "arguments": arguments, "_meta": MODERN},
    }
    headers = {"MCP-Protocol-Version": mcp.LATEST, "Mcp-Method": "tools/call", "Mcp-Name": tool, **FINCH}
    headers.update(extra_headers)
    return post(url, token, message, headers=headers)


def test_the_handshake_era_over_http(vault, daemon, token):
    url = daemon.urls[0]
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}
    status, headers, body = post(url, token, init)
    assert status == 200 and body["result"]["protocolVersion"] == "2025-06-18"
    assert headers["Content-Type"].startswith("application/json") and "Mcp-Session-Id" not in headers
    status, _, body = post(url, token, {"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert (status, body) == (202, None)
    after = {"MCP-Protocol-Version": "2025-06-18", "Mcp-Session-Id": "ignored", **FINCH}
    status, _, body = post(url, token, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=after)
    assert status == 200 and len(body["result"]["tools"]) == 17
    call = {
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "append",
            "arguments": {"note": "SQLite", "section": "Gotchas", "bullet": "2026-12-01: http"},
        },
    }
    status, _, body = post(url, token, call, headers=after)
    assert status == 200 and body["result"]["isError"] is False
    append = next(e for e in events(vault) if e["kind"] == "append")
    assert (append["agent"], append["role"], append["session"]) == ("Finch", "vault", "task-7/1")


def test_the_stateless_era_over_http(vault, daemon, token):
    url = daemon.urls[0]
    discover = {"jsonrpc": "2.0", "id": "d", "method": "server/discover", "params": {"_meta": MODERN}}
    headers = {"MCP-Protocol-Version": mcp.LATEST, "Mcp-Method": "server/discover"}
    status, _, body = post(url, token, discover, headers=headers)
    assert status == 200 and body["result"]["supportedVersions"][0] == mcp.LATEST
    status, _, body = modern_call(url, token, "search", {"query": "database is locked", "limit": 1})
    assert status == 200 and body["result"]["resultType"] == "complete"
    assert body["result"]["content"][0]["text"].startswith("1. Knowledge/SQLite › Gotchas")
    status, _, body = modern_call(url, token, "append", {"note": "SQLite", "section": "Gotchas", "bullet": "undated"})
    assert (
        status == 200
        and body["result"]["isError"] is True
        and body["result"]["content"][0]["text"].endswith("(exit 2)")
    )


@pytest.mark.parametrize(
    "headers,code",
    [
        ({"Mcp-Method": "tools/list"}, -32020),  # the method header is another method
        ({"Mcp-Method": None}, -32020),  # missing
        ({"Mcp-Name": "read"}, -32020),  # the tool header is another tool
        ({"MCP-Protocol-Version": "2025-11-25"}, -32020),  # the header's version isn't the body's
        ({"MCP-Protocol-Version": None}, -32020),
    ],
)
def test_stateless_headers_must_match_the_body(daemon, token, headers, code):
    status, _, body = modern_call(daemon.urls[0], token, "search", {"query": "x"}, **headers)
    assert status == 400 and body["error"]["code"] == code and body["id"] == 1


def test_http_statuses_for_json_rpc_errors(daemon, token):
    url = daemon.urls[0]
    meta = {mcp.META_VERSION: "2099-01-01", mcp.META_CAPABILITIES: {}}
    message = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"_meta": meta}}
    status, _, body = post(
        url, token, message, headers={"MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/list"}
    )
    assert status == 400 and body["error"]["code"] == -32022
    unknown = {"jsonrpc": "2.0", "id": 2, "method": "prompts/list", "params": {"_meta": MODERN}}
    status, _, body = post(
        url, token, unknown, headers={"MCP-Protocol-Version": mcp.LATEST, "Mcp-Method": "prompts/list"}
    )
    assert status == 404 and body["error"]["code"] == -32601
    # an earlier client gets 200 for the same error: its transport reads 404 as "session gone"
    status, _, body = post(url, token, {"jsonrpc": "2.0", "id": 3, "method": "prompts/list"})
    assert status == 200 and body["error"]["code"] == -32601
    status, _, body = post(url, token, None, headers={"MCP-Protocol-Version": "2024-01-01"}, raw=b'{"jsonrpc": "2.0"}')
    assert status == 400 and body["error"]["code"] == -32022
    status, _, body = post(url, token, None, raw=b"{nope")
    assert status == 400 and body == {
        "jsonrpc": "2.0",
        "id": None,
        "error": {"code": -32700, "message": "Not valid JSON."},
    }
    status, _, body = post(url, token, [{"jsonrpc": "2.0", "id": 1, "method": "ping"}])
    assert status == 400 and body["error"]["code"] == -32600
    status, _, body = post(url, token, None, raw=b"")
    assert status == 400 and body["error"]["code"] == -32700


def test_only_post_with_a_token(daemon, token):
    url = daemon.urls[0]
    ping = {"jsonrpc": "2.0", "id": 1, "method": "ping"}
    assert post(url, None, ping)[0] == 401
    assert post(url, "wrong", ping)[0] == 401
    for method in ("GET", "DELETE"):
        status, _, body = post(url, token, None, method=method)
        assert status == 405 and body["error"] == "method_not_allowed"


@pytest.mark.parametrize(
    "origin,allowed",
    [
        ("http://127.0.0.1:7341", True),
        ("http://localhost:3000", True),
        ("http://[::1]:7341", True),
        ("http://100.80.1.2:7341", True),
        ("https://evil.example", False),
        ("http://192.168.1.5", False),
        ("null", False),
        ("file://", False),
    ],
)
def test_origin_is_checked_against_dns_rebinding(daemon, token, origin, allowed):
    assert origin_allowed(origin) is allowed
    status, _, _ = post(
        daemon.urls[0], token, {"jsonrpc": "2.0", "id": 1, "method": "ping"}, headers={"Origin": origin}
    )
    assert status == (200 if allowed else 403)


def test_a_tool_waiting_on_a_lease_stops_when_its_client_leaves(vault, daemon, token, client):
    assert client.post("/leases", {"note": "SQLite", "section": "Gotchas"})[0] == 201
    message = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "append",
            "arguments": {"note": "SQLite", "section": "Gotchas", "bullet": "2026-12-01: queued.", "wait": 60},
        },
    }
    data = json.dumps(message).encode()
    host, port = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
    sock = socket.create_connection((host, int(port)))
    head = (
        f"POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\nX-Praetorium-Agent: Wren\r\n"
        f"X-Praetorium-Session: w1\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n"
    )
    sock.sendall(head.encode() + data)
    deadline = time.monotonic() + 10
    while not client.get("/leases")[1]["waiting"]:
        assert time.monotonic() < deadline
        time.sleep(0.05)
    started = time.monotonic()
    sock.close()

    def left():
        return any(e["kind"] == "wait" and e["detail"].get("outcome") == "left" for e in events(vault))

    while not left():
        assert time.monotonic() - started < 3
        time.sleep(0.05)
    assert client.get("/leases")[1]["waiting"] == []


def test_a_tool_waiting_when_the_engine_stops_is_answered_busy(vault, tokens):
    token, _ = tokens.new("t")
    d = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
    d.start()
    try:
        finch = Client(d.urls[0], token, agent="Finch", session="s")
        assert finch.post("/leases", {"note": "SQLite", "section": "Gotchas"})[0] == 201
        out = {}

        def waiting():
            out["reply"] = modern_call(
                d.urls[0],
                token,
                "append",
                {"note": "SQLite", "section": "Gotchas", "bullet": "2026-12-01: w", "wait": 60},
            )

        t = threading.Thread(target=waiting)
        t.start()
        deadline = time.monotonic() + 10
        while not finch.get("/leases")[1]["waiting"]:
            assert time.monotonic() < deadline
            time.sleep(0.05)
    finally:
        d.stop()
    t.join(10)
    status, _, body = out["reply"]
    assert status == 200 and body["result"]["isError"] is True
    assert body["result"]["content"][0]["text"].startswith("busy: The wait was abandoned") and "(exit 3)" in str(body)


def test_concurrent_tool_calls_from_many_agents(vault, daemon, token):
    url, agents, each = daemon.urls[0], 6, 8
    failures = []

    def agent(n):
        for i in range(each):
            status, _, body = modern_call(
                url,
                token,
                "append",
                {"note": "SQLite", "section": "Gotchas", "bullet": f"2026-12-01: agent {n} bullet {i}.", "wait": 30},
                msg_id=i,
                **{"X-Praetorium-Agent": f"A{n}", "X-Praetorium-Session": f"s{n}"},
            )
            if status != 200 or body["result"]["isError"]:
                failures.append(body)

    threads = [threading.Thread(target=agent, args=(n,)) for n in range(agents)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert failures == []
    text = (vault / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")
    assert all(f"agent {n} bullet {i}." in text for n in range(agents) for i in range(each))


def test_the_log_names_the_method_and_tool_but_not_arguments(vault, tokens, capsys):
    token, _ = tokens.new("c")
    with Daemon(vault, tokens, [("127.0.0.1", 0)]) as d:
        status, _, body = modern_call(d.urls[0], token, "lease", {"note": "SQLite", "json": True})
        assert status == 200
        lease = json.loads(body["result"]["content"][0]["text"])["token"]
        assert modern_call(d.urls[0], token, "release", {"token": lease})[0] == 200
        assert post(d.urls[0], token, {"jsonrpc": "2.0", "method": "notifications/initialized"})[0] == 202
    log = capsys.readouterr().err
    assert "POST /mcp 200 Finch (tools/call lease)" in log and "POST /mcp 200 Finch (tools/call release)" in log
    assert "POST /mcp 202 guest (notifications/initialized)" in log
    assert lease not in log
