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
from praetorium.sessions import MAX_SESSIONS, SESSION_S, SessionStore, cookie_name, sessions_path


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


def port(daemon) -> int:
    return int(daemon.urls[0].rsplit(":", 1)[1])


def sign_in(daemon, token: str) -> str:
    status, headers, body = call(daemon, "POST", "/session", {"token": token})
    assert status == 201 and body["signed_in"] is True, body
    name, _, rest = headers["Set-Cookie"].partition("=")
    assert name == cookie_name(port(daemon))
    return rest.split(";")[0]


def jar(secret: str, daemon=None, *, for_port: int | None = None) -> dict[str, str]:
    """A Cookie header holding the sign-in for `daemon` (or `for_port`)."""
    name = cookie_name(for_port if for_port is not None else port(daemon))
    return {"Cookie": f"{name}={secret}"}


def origin(daemon) -> str:
    return daemon.urls[0]  # http://127.0.0.1:<port>, the Host http.client sends


def test_signing_in_sets_a_strict_http_only_cookie_good_for_reads(daemon, token):
    status, headers, body = call(daemon, "POST", "/session", {"token": token}, headers={"Origin": origin(daemon)})
    assert status == 201 and body["signed_in"] and body["expires"].endswith("Z")
    attrs = [a.strip() for a in headers["Set-Cookie"].split(";")]
    assert {"Path=/", f"Max-Age={SESSION_S}", "HttpOnly", "SameSite=Strict"} <= set(attrs)
    secret = attrs[0].split("=", 1)[1]
    assert secret and token not in headers["Set-Cookie"]  # the cookie is a session, never the token
    assert call(daemon, "GET", "/session", headers=jar(secret, daemon))[2] == {
        "signed_in": True,
        "expires": body["expires"],
    }
    for path in ("/search?q=sqlite", "/notes/SQLite", "/graph", "/agents", "/events", "/health", "/sync"):
        assert call(daemon, "GET", path, headers=jar(secret, daemon))[0] == 200, path
    assert call(daemon, "GET", "/health", headers=jar(secret, daemon))[2]["vault"] == "vault"  # for the breadcrumb


def test_without_a_session_nothing_opens(daemon):
    assert call(daemon, "GET", "/session")[2] == {"signed_in": False, "expires": None}
    assert call(daemon, "GET", "/search?q=sqlite")[0] == 401
    assert call(daemon, "GET", "/search?q=sqlite", headers=jar("made-up", daemon))[0] == 401
    # a malformed Cookie header counts as none: 401, not a crash
    assert call(daemon, "GET", "/health", headers={"Cookie": 'a"b; =; praetorium_session'})[0] == 401


def test_other_cookies_on_the_host_dont_hide_the_sign_in(daemon, token):
    """On localhost the browser sends every local server's cookies; ones `http.cookies` can't parse (a quoted JSON
    value, a pair named like an attribute) must not hide ours."""
    secret = sign_in(daemon, token)
    for others in ('prefs={"a":1}', "expires=1", "a,b=c", "path=/x; other"):
        name = cookie_name(port(daemon))
        for header in (f"{others}; {name}={secret}", f"{name}={secret}; {others}"):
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
    status, _, payload = call(daemon, method, path, body, headers=jar(secret, daemon))
    assert (status, payload["error"]) == (401, "unauthorized"), payload
    assert "reads and the event stream only" in payload["message"]
    assert len(events(vault)) == before  # nothing ran


def test_the_cookie_cannot_write_even_with_the_right_body(daemon, token, vault):
    secret = sign_in(daemon, token)
    text = (vault / "Knowledge" / "SQLite.md").read_bytes()
    body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-06: written with a cookie"}
    assert call(daemon, "POST", "/ops/append", body, headers=jar(secret, daemon))[0] == 401
    assert (vault / "Knowledge" / "SQLite.md").read_bytes() == text
    # the bearer token still writes, cookie or not
    both = {**jar(secret, daemon), "Authorization": f"Bearer {token}"}
    assert call(daemon, "POST", "/ops/append", body, headers=both)[0] == 200


def test_a_wrong_bearer_token_is_not_rescued_by_the_cookie(daemon, token):
    secret = sign_in(daemon, token)
    headers = {**jar(secret, daemon), "Authorization": "Bearer prae_wrong"}
    assert call(daemon, "GET", "/health", headers=headers)[0] == 401


def test_pages_on_another_origin_get_nothing(daemon, token):
    secret = sign_in(daemon, token)
    evil = {"Origin": "http://evil.example:7341"}
    status, _, payload = call(daemon, "GET", "/health", headers={**jar(secret, daemon), **evil})
    assert (status, payload["error"]) == (403, "forbidden")
    assert call(daemon, "GET", "/health", headers={**jar(secret, daemon), "Origin": origin(daemon)})[0] == 200
    status, headers, _ = call(daemon, "POST", "/session", {"token": token}, headers=evil)
    assert status == 403 and "Set-Cookie" not in headers
    assert call(daemon, "DELETE", "/session", headers={**jar(secret, daemon), **evil})[0] == 403
    assert call(daemon, "GET", "/health", headers=jar(secret, daemon))[0] == 200  # not signed out by the other page


def test_m1_two_engines_on_one_host_keep_their_own_sign_ins(daemon, token, vault, tmp_path):
    """Audit M1: browsers scope cookies by host, not port. A second engine on the same host, with its own token file,
    must not replace the first one's sign-in in the browser's one cookie jar."""
    import shutil

    from praetorium.server import Daemon
    from praetorium.tokens import TokenStore

    other_vault = shutil.copytree(vault, tmp_path / "other" / "vault", ignore=shutil.ignore_patterns(".praetorium"))
    other_tokens = TokenStore(tmp_path / "other" / "tokens")
    other_token, _ = other_tokens.new("other")
    other = Daemon(other_vault, other_tokens, [("127.0.0.1", 0)], quiet=True)
    other.start()
    try:
        assert port(other) != port(daemon)
        first, second = sign_in(daemon, token), sign_in(other, other_token)
        # one jar for the host: the browser sends both cookies to both engines
        both = {"Cookie": f"{jar(first, daemon)['Cookie']}; {jar(second, other)['Cookie']}"}
        assert call(daemon, "GET", "/health", headers=both)[0] == 200
        assert call(other, "GET", "/health", headers=both)[0] == 200
        assert call(daemon, "GET", "/session", headers=both)[2]["signed_in"] is True
        # one engine's cookie opens nothing on the other
        assert call(other, "GET", "/health", headers=jar(first, for_port=port(other)))[0] == 401
        # signing out of one clears only its own cookie
        _, headers, _ = call(other, "DELETE", "/session", headers=both)
        assert headers["Set-Cookie"].startswith(f"{cookie_name(port(other))}=;")
        assert call(daemon, "GET", "/health", headers=both)[0] == 200
    finally:
        other.stop()


@pytest.mark.parametrize(
    ("site", "status"), [("same-origin", 200), ("none", 200), ("same-site", 403), ("cross-site", 403)]
)
def test_m1_a_cookie_request_another_site_or_port_made_is_refused(daemon, token, site, status):
    """Audit M1: a page on another port of the same host (same-site) or elsewhere can make no-CORS GETs that carry
    the cookie and no Origin; where the browser says so in Sec-Fetch-Site, the engine refuses them."""
    secret = sign_in(daemon, token)
    got, _, payload = call(daemon, "GET", "/search?q=sqlite", headers={**jar(secret, daemon), "Sec-Fetch-Site": site})
    assert got == status, payload
    if status == 403:
        assert payload["error"] == "forbidden"
    # the bearer token isn't a browser credential: the header doesn't matter to it
    bearer = {"Authorization": f"Bearer {token}", "Sec-Fetch-Site": site}
    assert call(daemon, "GET", "/search?q=sqlite", headers=bearer)[0] == 200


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
    status, headers, body = call(daemon, "DELETE", "/session", headers=jar(secret, daemon))
    assert status == 200 and body["signed_in"] is False
    assert headers["Set-Cookie"].startswith(f"{cookie_name(port(daemon))}=;") and "Max-Age=0" in headers["Set-Cookie"]
    assert call(daemon, "GET", "/health", headers=jar(secret, daemon))[0] == 401
    assert call(daemon, "DELETE", "/session")[0] == 200  # signing out twice, or without a cookie, is fine


def test_revoking_the_token_ends_its_sessions_at_once(daemon, tokens, token):
    other, _ = tokens.new("other")
    secret, kept = sign_in(daemon, token), sign_in(daemon, other)
    time.sleep(0.01)  # a new modification time, even on coarse clocks
    tokens.revoke("client")
    assert call(daemon, "GET", "/health", headers=jar(secret, daemon))[0] == 401
    assert call(daemon, "GET", "/session", headers=jar(secret, daemon))[2]["signed_in"] is False
    assert call(daemon, "GET", "/health", headers=jar(kept, daemon))[0] == 200


def test_a_session_expires_after_thirty_days(daemon, token):
    secret = sign_in(daemon, token)
    store = daemon.engine.sessions
    store.clock = lambda: time.time() + SESSION_S - 60
    assert call(daemon, "GET", "/health", headers=jar(secret, daemon))[0] == 200
    store.clock = lambda: time.time() + SESSION_S + 1
    assert call(daemon, "GET", "/health", headers=jar(secret, daemon))[0] == 401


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
    with _stream(daemon, jar(secret, daemon)) as sock:
        if how == "sign out":
            call(daemon, "DELETE", "/session", headers=jar(secret, daemon))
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
    store = SessionStore(sessions_path(tokens.path), tokens)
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
    store = SessionStore(sessions_path(tokens.path), tokens, clock=lambda: now[0])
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
    store = SessionStore(sessions_path(tokens.path), tokens, clock=lambda: now[0])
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
    store = SessionStore(sessions_path(tokens.path), tokens)
    secret, session = store.start(entry)
    with open(store.path, "a", encoding="utf-8") as f:
        f.write("garbage\n" + "a" * 64 + " " + "b" * 64 + " notanumber 5\n")
    assert SessionStore(store.path, tokens).check(secret) == session


def test_l2_the_sessions_file_is_named_after_the_token_file_and_never_replaces_another(vault, tmp_path):
    """Audit L2: a token file in a shared folder must not claim (and rewrite) a generic `sessions` file there."""
    from praetorium.server import Daemon
    from praetorium.tokens import TokenStore

    shared = tmp_path / "shared"
    shared.mkdir()
    theirs = shared / "sessions"
    theirs.write_text("another tool's data\n", encoding="utf-8")
    tokens = TokenStore(shared / "praetorium-tokens")
    token, _ = tokens.new("browser")
    ours = shared / "praetorium-tokens.sessions"
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True) as daemon:
        sign_in(daemon, token)
        assert theirs.read_text(encoding="utf-8") == "another tool's data\n"
        assert ours.is_file()
        # a foreign file at the sessions path itself is refused, said, and left alone
        ours.write_text("not ours\n", encoding="utf-8")
        status, headers, body = call(daemon, "POST", "/session", {"token": token})
        assert status == 500 and "isn't a praetoriumd sessions file" in body["message"]
        assert "Set-Cookie" not in headers
        assert ours.read_text(encoding="utf-8") == "not ours\n"


def test_l6_a_sign_in_without_content_length_is_a_usage_error(daemon):
    """Audit L6: a chunked sign-in was refused as too large; it is a missing Content-Length."""
    host, port_ = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
    conn = http.client.HTTPConnection(host, int(port_), timeout=30)
    try:
        conn.putrequest("POST", "/session")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Transfer-Encoding", "chunked")
        conn.endheaders()
        conn.send(b"2\r\n{}\r\n0\r\n\r\n")
        resp = conn.getresponse()
        body = json.loads(resp.read())
    finally:
        conn.close()
    assert (resp.status, body["error"]) == (400, "usage") and "Content-Length" in body["message"]


def test_the_hub_watching_is_not_logged_but_agents_reading_are(daemon, token, vault):
    """Reads through the browser sign-in record no event (Task 3c): whoever watches from the hub must not show up as
    an agent reading, on the live graph or the agents screen. With the token, the same reads are logged as ever."""
    bearer = {"Authorization": f"Bearer {token}", "X-Praetorium-Agent": "moss", "X-Praetorium-Session": "moss-1"}
    status, _, lease = call(daemon, "POST", "/leases", {"note": "demo-app"}, headers=bearer)
    assert status == 201, lease
    secret = sign_in(daemon, token)
    before = events(vault, 500)
    for path in (
        "/notes/SQLite",
        "/notes/SQLite?tier=full",
        "/search?q=sqlite",
        "/notes/SQLite/neighbors",
        "/notes/SQLite/backlinks",
        "/notes/demo-app?wait=1",  # behind moss's lease: a reader's wait, which logs `wait` events for an agent
        "/leases?note=demo-app",
        "/graph",
        "/agents",
    ):
        status, _, body = call(daemon, "GET", path, headers=jar(secret, daemon))
        assert status in (200, 504), (path, body)
    assert events(vault, 500) == before

    assert call(daemon, "GET", "/notes/SQLite", headers=bearer)[0] == 200
    latest = events(vault, 500)[-1]
    assert (latest["agent"], latest["kind"], latest["note"]) == ("moss", "read", "Knowledge/SQLite.md")


def test_only_what_a_watcher_does_goes_unlogged(vault):
    """`observed` drops reads, searches and waits, never a change: an outside edit or a write found while the hub
    reads is still recorded."""
    from praetorium.history import History
    from praetorium.identity import OBSERVER_KINDS, observed

    with observed(), History(vault) as history:
        for kind in sorted(OBSERVER_KINDS):
            history.record_event(kind, "Knowledge/SQLite.md", None, {})
        history.record_event("external_change", "Knowledge/SQLite.md", None, {"hash": "abc"})
        history.record_event("append", "Knowledge/SQLite.md", None, {"hash": "def"})
    with observed(False), History(vault) as history:
        history.record_event("read", "Home.md", None, {})
    assert [(e["kind"], e["note"]) for e in events(vault)[-3:]] == [
        ("external_change", "Knowledge/SQLite.md"),
        ("append", "Knowledge/SQLite.md"),
        ("read", "Home.md"),
    ]


def test_audit_l1_the_sign_in_runs_as_the_hub_whatever_headers_it_sends(daemon, token, vault, monkeypatch):
    """Audit 3c L1: a token holder signed in, then read as `moss` through the cookie: a read as an agent, unseen. The
    sign-in's requests now run as the reserved agent `hub`, whatever `X-Praetorium-*` headers they carry, and no
    client can claim that name."""
    from praetorium.api import Api
    from praetorium.identity import identity

    seen: list[tuple[str, str, str]] = []
    for name in ("read", "search", "neighbors"):
        original = getattr(Api, name)

        def spy(self, *args, _original=original, _name=name, **kwargs):
            who = identity()
            seen.append((_name, who["agent"], who["session"]))
            return _original(self, *args, **kwargs)

        monkeypatch.setattr(Api, name, spy)
    secret = sign_in(daemon, token)
    posing = {**jar(secret, daemon), "X-Praetorium-Agent": "moss", "X-Praetorium-Session": "moss-1"}
    before = events(vault, 500)
    for path in ("/notes/SQLite?tier=full", "/search?q=sqlite", "/notes/SQLite/neighbors"):
        status, _, body = call(daemon, "GET", path, headers=posing)
        assert status == 200, (path, body)
    assert seen == [("read", "hub", ""), ("search", "hub", ""), ("neighbors", "hub", "")]
    assert events(vault, 500) == before  # still unlogged: the hub watching
    status, _, body = call(daemon, "GET", "/agents", headers=posing)
    assert status == 200 and all(a["agent"] != "moss" for a in body["agents"])

    # the name is the hub's own: no client can act as it
    for agent in ("hub", "HUB"):
        status, _, body = call(
            daemon, "GET", "/notes/SQLite", headers={"Authorization": f"Bearer {token}", "X-Praetorium-Agent": agent}
        )
        assert (status, body["error"]) == (400, "usage") and "reserved" in body["message"]
