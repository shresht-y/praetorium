"""Browser sign-in (Task 3a, increment 1): the token-for-cookie exchange, what the cookie opens and what it doesn't
(server.py, sessions.py; docs/http-api.md, "Signing in from a browser")."""

import http.client
import json
import os
import socket
import stat
import sys
import time

import pytest

from conftest import events
from praetorium.server import ROUTES, same_origin
from praetorium.sessions import COOKIE, MAX_SESSIONS, SESSION_S, SessionStore


def call(daemon, method: str, path: str, body=None, *, headers=None, raw: bytes | None = None):
    """One request; returns (status, headers, JSON body)."""
    host, port = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
    conn = http.client.HTTPConnection(host, int(port), timeout=30)
    try:
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        conn.request(method, path, body=data, headers={"Content-Type": "application/json", **(headers or {})})
        resp = conn.getresponse()
        return resp.status, resp.headers, json.loads(resp.read() or b"{}")
    finally:
        conn.close()


def sign_in(daemon, token: str) -> str:
    status, headers, body = call(daemon, "POST", "/session", {"token": token})
    assert status == 201 and body["signed_in"] is True, body
    name, _, rest = headers["Set-Cookie"].partition("=")
    assert name == COOKIE
    return rest.split(";")[0]


def jar(secret: str) -> dict[str, str]:
    return {"Cookie": f"{COOKIE}={secret}"}


def origin(daemon) -> str:
    return daemon.urls[0]  # http://127.0.0.1:<port>, the Host http.client sends


def test_signing_in_sets_a_strict_http_only_cookie_good_for_reads(daemon, token):
    status, headers, body = call(daemon, "POST", "/session", {"token": token}, headers={"Origin": origin(daemon)})
    assert status == 201 and body["signed_in"] and body["expires"].endswith("Z")
    attrs = [a.strip() for a in headers["Set-Cookie"].split(";")]
    assert {"Path=/", f"Max-Age={SESSION_S}", "HttpOnly", "SameSite=Strict"} <= set(attrs)
    secret = attrs[0].split("=", 1)[1]
    assert secret and token not in headers["Set-Cookie"]  # the cookie is a session, never the token
    assert call(daemon, "GET", "/session", headers=jar(secret))[2] == {"signed_in": True, "expires": body["expires"]}
    for path in ("/search?q=sqlite", "/notes/SQLite", "/graph", "/agents", "/events", "/health", "/sync"):
        assert call(daemon, "GET", path, headers=jar(secret))[0] == 200, path
    assert call(daemon, "GET", "/health", headers=jar(secret))[2]["vault"] == "vault"  # for the breadcrumb


def test_without_a_session_nothing_opens(daemon):
    assert call(daemon, "GET", "/session")[2] == {"signed_in": False, "expires": None}
    assert call(daemon, "GET", "/search?q=sqlite")[0] == 401
    assert call(daemon, "GET", "/search?q=sqlite", headers=jar("made-up"))[0] == 401
    # a malformed Cookie header counts as none: 401, not a crash
    assert call(daemon, "GET", "/health", headers={"Cookie": 'a"b; =; praetorium_session'})[0] == 401


def test_other_cookies_on_the_host_dont_hide_the_sign_in(daemon, token):
    """On localhost the browser sends every local server's cookies; ones `http.cookies` can't parse (a quoted JSON
    value, a pair named like an attribute) must not hide ours."""
    secret = sign_in(daemon, token)
    for others in ('prefs={"a":1}', "expires=1", "a,b=c", "path=/x; other"):
        for header in (f"{others}; {COOKIE}={secret}", f"{COOKIE}={secret}; {others}"):
            assert call(daemon, "GET", "/health", headers={"Cookie": header})[0] == 200, header


def test_a_wrong_token_signs_nobody_in(daemon):
    for body in ({"token": "prae_wrong"}, {"token": 7}, {}):
        status, headers, payload = call(daemon, "POST", "/session", body)
        assert (status, payload["error"]) == (401, "unauthorized") and "Set-Cookie" not in headers
    status, _, payload = call(daemon, "POST", "/session", raw=b"{not json")
    assert (status, payload["error"]) == (400, "usage")
    status, _, payload = call(daemon, "POST", "/session", raw=b"x" * 5000)  # read before any credential: kept small
    assert (status, payload["error"]) == (413, "too_large")


WRITES = [(m, "/" + "/".join("x" if p == "*" else p for p in parts)) for m, parts, _, _ in ROUTES if m != "GET"]


@pytest.mark.parametrize(("method", "path"), [*WRITES, ("POST", "/mcp"), ("GET", "/mcp")])
def test_the_cookie_cannot_write(daemon, token, vault, method, path):
    secret = sign_in(daemon, token)
    before = len(events(vault))
    body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-06: x", "path": "New.md", "props": {"a": 1}}
    status, _, payload = call(daemon, method, path, body, headers=jar(secret))
    assert (status, payload["error"]) == (401, "unauthorized"), payload
    assert "reads and the event stream only" in payload["message"]
    assert len(events(vault)) == before  # nothing ran


def test_the_cookie_cannot_write_even_with_the_right_body(daemon, token, vault):
    secret = sign_in(daemon, token)
    text = (vault / "Knowledge" / "SQLite.md").read_bytes()
    body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-06: written with a cookie"}
    assert call(daemon, "POST", "/ops/append", body, headers=jar(secret))[0] == 401
    assert (vault / "Knowledge" / "SQLite.md").read_bytes() == text
    # the bearer token still writes, cookie or not
    both = {**jar(secret), "Authorization": f"Bearer {token}"}
    assert call(daemon, "POST", "/ops/append", body, headers=both)[0] == 200


def test_a_wrong_bearer_token_is_not_rescued_by_the_cookie(daemon, token):
    secret = sign_in(daemon, token)
    headers = {**jar(secret), "Authorization": "Bearer prae_wrong"}
    assert call(daemon, "GET", "/health", headers=headers)[0] == 401


def test_pages_on_another_origin_get_nothing(daemon, token):
    secret = sign_in(daemon, token)
    evil = {"Origin": "http://evil.example:7341"}
    status, _, payload = call(daemon, "GET", "/health", headers={**jar(secret), **evil})
    assert (status, payload["error"]) == (403, "forbidden")
    assert call(daemon, "GET", "/health", headers={**jar(secret), "Origin": origin(daemon)})[0] == 200
    status, headers, _ = call(daemon, "POST", "/session", {"token": token}, headers=evil)
    assert status == 403 and "Set-Cookie" not in headers
    assert call(daemon, "DELETE", "/session", headers={**jar(secret), **evil})[0] == 403
    assert call(daemon, "GET", "/health", headers=jar(secret))[0] == 200  # not signed out by the other page


def test_same_origin():
    assert same_origin("http://127.0.0.1:7341", "127.0.0.1:7341")
    assert same_origin("http://Hub:7341", "hub:7341")  # the hub's tailnet name, any letter case
    assert same_origin("https://hub.example.ts.net", "hub.example.ts.net")
    assert not same_origin("http://127.0.0.1:7342", "127.0.0.1:7341")
    assert not same_origin("null", "127.0.0.1:7341")
    assert not same_origin("file:///x", "x")
    assert not same_origin("http://hub:7341", "")


def test_signing_out_ends_the_session_at_once(daemon, token):
    secret = sign_in(daemon, token)
    status, headers, body = call(daemon, "DELETE", "/session", headers=jar(secret))
    assert status == 200 and body["signed_in"] is False
    assert headers["Set-Cookie"].startswith(f"{COOKIE}=;") and "Max-Age=0" in headers["Set-Cookie"]
    assert call(daemon, "GET", "/health", headers=jar(secret))[0] == 401
    assert call(daemon, "DELETE", "/session")[0] == 200  # signing out twice, or without a cookie, is fine


def test_revoking_the_token_ends_its_sessions_at_once(daemon, tokens, token):
    other, _ = tokens.new("other")
    secret, kept = sign_in(daemon, token), sign_in(daemon, other)
    time.sleep(0.01)  # a new modification time, even on coarse clocks
    tokens.revoke("client")
    assert call(daemon, "GET", "/health", headers=jar(secret))[0] == 401
    assert call(daemon, "GET", "/session", headers=jar(secret))[2]["signed_in"] is False
    assert call(daemon, "GET", "/health", headers=jar(kept))[0] == 200


def test_a_session_expires_after_thirty_days(daemon, token):
    secret = sign_in(daemon, token)
    store = daemon.engine.sessions
    store.clock = lambda: time.time() + SESSION_S - 60
    assert call(daemon, "GET", "/health", headers=jar(secret))[0] == 200
    store.clock = lambda: time.time() + SESSION_S + 1
    assert call(daemon, "GET", "/health", headers=jar(secret))[0] == 401


def _stream(daemon, headers: dict[str, str]) -> socket.socket:
    host, port = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
    sock = socket.create_connection((host, int(port)), timeout=10)
    lines = ["GET /events HTTP/1.1", f"Host: {host}:{port}", "Accept: text/event-stream"]
    lines += [f"{k}: {v}" for k, v in headers.items()]
    sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
    head = b""
    while b"retry: 2000" not in head:
        chunk = sock.recv(4096)
        assert chunk, head
        head += chunk
    assert head.startswith(b"HTTP/1.1 200")
    return sock


def _closed_within(sock: socket.socket, seconds: float) -> bool:
    sock.settimeout(seconds)
    try:
        while sock.recv(4096):
            pass
    except TimeoutError:
        return False
    return True


@pytest.mark.parametrize("how", ["sign out", "revoke"])
def test_an_event_stream_ends_when_its_sign_in_does(daemon, tokens, token, how):
    secret = sign_in(daemon, token)
    with _stream(daemon, jar(secret)) as sock:
        if how == "sign out":
            call(daemon, "DELETE", "/session", headers=jar(secret))
        else:
            time.sleep(0.01)
            tokens.revoke("client")
        assert _closed_within(sock, 5.0)


def test_a_bearer_stream_ends_when_its_token_is_revoked(daemon, tokens, token):
    with _stream(daemon, {"Authorization": f"Bearer {token}"}) as sock:
        time.sleep(0.01)
        tokens.revoke("client")
        assert _closed_within(sock, 5.0)


# --- the sessions file ---------------------------------------------------------------------------------------
def test_sessions_survive_a_restart_and_store_only_hashes(tokens):
    _, entry = tokens.new("browser")
    store = SessionStore(tokens.path.with_name("sessions"), tokens)
    secret, session = store.start(entry)
    again = SessionStore(store.path, tokens)  # the engine started again
    assert again.check(secret) == session
    text = store.path.read_text(encoding="utf-8")
    assert secret not in text and session.digest in text and entry.digest in text
    if sys.platform != "win32":
        assert stat.S_IMODE(os.stat(store.path).st_mode) == 0o600
    assert again.end(secret) and store.check(secret) is None and not store.end(secret)
    assert store.check("") is None


def test_at_most_max_sessions_are_kept_the_oldest_dropped(tokens):
    _, entry = tokens.new("browser")
    now = [1_000_000.0]
    store = SessionStore(tokens.path.with_name("sessions"), tokens, clock=lambda: now[0])
    secrets_ = []
    for _ in range(MAX_SESSIONS + 3):
        secrets_.append(store.start(entry)[0])
        now[0] += 1
    assert len(store.path.read_text(encoding="utf-8").splitlines()) == 1 + MAX_SESSIONS  # a comment, then sessions
    assert [store.check(s) is None for s in secrets_[:3]] == [True] * 3
    assert all(store.check(s) is not None for s in secrets_[3:])


def test_a_new_sign_in_clears_expired_and_revoked_sessions(tokens):
    _, entry = tokens.new("browser")
    _, gone = tokens.new("gone")
    now = [1_000_000.0]
    store = SessionStore(tokens.path.with_name("sessions"), tokens, clock=lambda: now[0])
    store.start(entry)
    store.start(gone)
    time.sleep(0.01)
    tokens.revoke("gone")
    now[0] += SESSION_S + 1
    fresh, _ = store.start(entry)
    lines = [line for line in store.path.read_text(encoding="utf-8").splitlines() if not line.startswith("#")]
    assert len(lines) == 1 and store.check(fresh) is not None


def test_a_damaged_sessions_file_is_read_around(tokens):
    _, entry = tokens.new("browser")
    store = SessionStore(tokens.path.with_name("sessions"), tokens)
    secret, session = store.start(entry)
    with open(store.path, "a", encoding="utf-8") as f:
        f.write("garbage\n" + "a" * 64 + " " + "b" * 64 + " notanumber 5\n")
    assert SessionStore(store.path, tokens).check(secret) == session
