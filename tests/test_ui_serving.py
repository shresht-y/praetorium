"""The engine serves the hub UI (Task 3a, increment 2): `/app/` from the package's `ui_dist`, without a token, with an
SPA fallback, fixed content types, cache headers and no way out of the folder (server.py `_ui`, docs/http-api.md)."""

import http.client
import os
import sys

import pytest

from praetorium.server import CONTENT_TYPES, UI_DIST, Daemon

PAGE = b"<!doctype html><title>hub</title>"
SCRIPT = b"console.log('hub')"
SECRET = b"the token file's neighbour"


@pytest.fixture
def ui(tmp_path):
    root = tmp_path / "ui"
    (root / "assets").mkdir(parents=True)
    (root / "index.html").write_bytes(PAGE)
    (root / "assets" / "index-3f2a1b.js").write_bytes(SCRIPT)
    (root / "assets" / "index-3f2a1b.css").write_bytes(b"body{}")
    (root / "assets" / "inter-latin.woff2").write_bytes(b"wOF2")
    (root / "favicon.svg").write_bytes(b"<svg/>")
    (root / "notes.bin").write_bytes(b"\x00\x01")
    (root / ".hidden").write_bytes(SECRET)
    (tmp_path / "secret.txt").write_bytes(SECRET)
    return root


@pytest.fixture
def engine(vault, tokens, ui):
    tokens.new("tests")
    d = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, ui_dir=ui)
    d.start()
    yield d
    d.stop()


def get(daemon, path: str, method: str = "GET"):
    host, port = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
    conn = http.client.HTTPConnection(host, int(port), timeout=30)
    try:
        conn.request(method, path)  # sent as written: `..` and encoded separators reach the engine unchanged
        resp = conn.getresponse()
        return resp.status, resp.headers, resp.read()
    finally:
        conn.close()


def test_the_root_and_app_redirect_to_the_ui(engine):
    for path in ("/", "/app", "/?x=1"):
        status, headers, _ = get(engine, path)
        assert (status, headers["Location"]) == (302, "/app/"), path


def test_the_page_needs_no_token_and_carries_its_policy(engine):
    status, headers, body = get(engine, "/app/")
    assert (status, body) == (200, PAGE)
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert headers["Cache-Control"] == "no-cache"
    assert "script-src 'self'" in headers["Content-Security-Policy"]
    assert "frame-ancestors 'none'" in headers["Content-Security-Policy"]
    assert headers["X-Frame-Options"] == "DENY" and headers["X-Content-Type-Options"] == "nosniff"
    assert get(engine, "/app/index.html")[2] == PAGE


def test_hashed_assets_are_cached_for_good_with_fixed_types(engine):
    status, headers, body = get(engine, "/app/assets/index-3f2a1b.js")
    assert (status, body) == (200, SCRIPT)
    assert headers["Content-Type"] == "text/javascript; charset=utf-8"  # never the registry's guess (Windows)
    assert headers["Cache-Control"] == "public, max-age=31536000, immutable"
    assert "Content-Security-Policy" not in headers
    assert get(engine, "/app/assets/index-3f2a1b.css")[1]["Content-Type"] == "text/css; charset=utf-8"
    assert get(engine, "/app/assets/inter-latin.woff2")[1]["Content-Type"] == "font/woff2"
    status, headers, _ = get(engine, "/app/favicon.svg")  # not hashed: checked again each time
    assert (status, headers["Content-Type"], headers["Cache-Control"]) == (200, "image/svg+xml", "no-cache")
    assert get(engine, "/app/notes.bin")[1]["Content-Type"] == "application/octet-stream"
    assert all(t == t.strip() and "/" in t for t in CONTENT_TYPES.values())


def test_a_screens_path_gets_the_page(engine):
    for path in ("/app/notes", "/app/notes/Knowledge/SQLite.md", "/app/graph?local=SQLite"):
        status, headers, body = get(engine, path)
        assert (status, body) == (200, PAGE), path
        assert headers["Cache-Control"] == "no-cache"


def test_a_missing_asset_is_a_404_never_the_page(engine):
    for path in ("/app/assets/gone-123.js", "/app/assets/", "/app/assets"):
        status, headers, body = get(engine, path)
        assert status == 404 and PAGE not in body, path
        assert headers["Content-Type"].startswith("application/json")


@pytest.mark.parametrize(
    "path",
    [
        "/app/../secret.txt",
        "/app/%2e%2e/secret.txt",
        "/app/assets/../../secret.txt",
        "/app/assets%2f..%2f..%2fsecret.txt",
        "/app/..%5csecret.txt",
        "/app/..%2fsecret.txt",
        "/app/.hidden",
        "/app/C:%5cWindows%5cwin.ini",
        "/app/a%00b",
    ],
)
def test_nothing_outside_the_ui_folder_is_served(engine, path):
    status, _, body = get(engine, path)
    assert status == 404 and SECRET not in body, (path, status, body)


def test_a_link_out_of_the_folder_is_not_followed(engine, ui):
    try:
        os.symlink(ui.parent / "secret.txt", ui / "link.txt")
    except OSError:
        pytest.skip("this account can't make symbolic links")
    status, _, body = get(engine, "/app/link.txt")
    assert SECRET not in body and (status, body) == (200, PAGE)  # treated as a screen's path


@pytest.mark.skipif(sys.platform != "win32", reason="directory junctions are Windows'")
def test_a_junction_out_of_the_folder_is_not_followed(engine, ui):
    import _winapi

    outside = ui.parent / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(SECRET)
    _winapi.CreateJunction(str(outside), str(ui / "jump"))  # needs no privilege, unlike a symbolic link
    status, _, body = get(engine, "/app/jump/secret.txt")
    assert SECRET not in body and (status, body) == (200, PAGE)


def test_the_ui_takes_get_only_and_the_api_still_needs_the_token(engine):
    for method in ("POST", "DELETE"):
        assert get(engine, "/app/", method)[0] == 405
    assert get(engine, "/search?q=sqlite")[0] == 401
    assert get(engine, "/health")[0] == 401


def test_l5_head_answers_like_get_and_other_methods_are_405_not_501(engine):
    """Audit L5: http.server answered `501` to any method without a `do_` handler, before the engine saw it. On one
    kept-alive connection, so an answer that wrongly carried a body would garble the next one."""
    host, port = engine.urls[0].removeprefix("http://").rsplit(":", 1)
    conn = http.client.HTTPConnection(host, int(port), timeout=30)
    try:

        def ask(method: str, path: str, body: bytes | None = None):
            conn.request(method, path, body=body)
            resp = conn.getresponse()
            return resp.status, resp.headers, resp.read()

        status, headers, body = ask("HEAD", "/app/")
        assert (status, body) == (200, b"") and headers["Content-Length"] == str(len(PAGE))
        assert "script-src 'self'" in headers["Content-Security-Policy"]
        assert ask("HEAD", "/app/assets/index-3f2a1b.js")[:3:2] == (200, b"")
        assert ask("HEAD", "/app/assets/missing.js")[:3:2] == (404, b"")
        for method, path in (("HEAD", "/health"), ("HEAD", "/session")):
            status, _, body = ask(method, path)
            assert status in (401, 405) and body == b"", (method, path, status)
        for method in ("PUT", "PATCH", "OPTIONS"):
            for path in ("/app/", "/search?q=x", "/session"):
                status, _, body = ask(method, path, b'{"a": 1}' if method != "OPTIONS" else None)
                assert status == 405, (method, path, status)
                assert b"method_not_allowed" in body
                if conn.sock is None:  # a body the engine skipped closes the connection; open the next one
                    conn.connect()
        assert ask("GET", "/app/")[:3:2] == (200, PAGE)  # the connection still lines up
    finally:
        conn.close()


def test_without_a_build_the_page_says_so(vault, tokens, tmp_path):
    tokens.new("tests")
    empty = tmp_path / "empty"
    empty.mkdir()
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, ui_dir=empty) as d:
        status, _, body = get(d, "/app/")
    assert status == 404 and b"isn't built" in body


def test_the_package_ships_its_ui():
    assert (UI_DIST / "index.html").is_file()
