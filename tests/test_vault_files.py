"""The engine serves vault images at `/files/<path>` (Task 3b, increment 2): avatars and images in notes, with the
same auth as reads, an allowlist of types, and nothing outside the vault, hidden or skipped (server.py `_file`,
files.py, docs/http-api.md "Vault files")."""

import http.client
import os
import sys

import pytest

from praetorium import server
from test_signin import jar, origin, sign_in

PNG = b"\x89PNG\r\n\x1a\n" + b"pixels" * 100
SVG = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
SECRET = b"not for the hub"


def ask(daemon, path: str, method: str = "GET", headers: dict[str, str] | None = None):
    """One request, sent as written (`..` and encoded separators reach the engine unchanged)."""
    host, port = daemon.urls[0].removeprefix("http://").rsplit(":", 1)
    conn = http.client.HTTPConnection(host, int(port), timeout=30)
    try:
        conn.request(method, path, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, resp.headers, resp.read()
    finally:
        conn.close()


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def images(vault, tmp_path):
    """Images where the engine serves them, and secrets where it mustn't, as images too."""
    for rel, data in {
        "Agents/avatars/finch.png": PNG,
        "Agents/avatars/Moss Green.webp": PNG,
        "Diagrams/flow.svg": SVG,
        ".praetorium/stolen.png": SECRET,
        ".git/stolen.png": SECRET,
        ".obsidian/stolen.png": SECRET,
        "Templates/stolen.png": SECRET,
        "Projects/.hidden/stolen.png": SECRET,
        "Agents/notes.pdf": SECRET,
        "Agents/page.html": SECRET,
    }.items():
        (vault / rel).parent.mkdir(parents=True, exist_ok=True)
        (vault / rel).write_bytes(data)
    (vault / "Agents" / "folder.png").mkdir()
    (tmp_path / "stolen.png").write_bytes(SECRET)  # next to the vault
    return vault


def test_an_image_is_served_with_its_type_and_headers(daemon, token, images):
    status, headers, body = ask(daemon, "/files/Agents/avatars/finch.png", headers=bearer(token))
    assert (status, body) == (200, PNG)
    assert headers["Content-Type"] == "image/png" and headers["Content-Length"] == str(len(PNG))
    assert headers["X-Content-Type-Options"] == "nosniff" and headers["Cache-Control"] == "private, no-cache"
    assert headers["Cross-Origin-Resource-Policy"] == "same-origin" and "sandbox" in headers["Content-Security-Policy"]
    status, headers, body = ask(daemon, "/files/Agents/avatars/Moss%20Green.webp", headers=bearer(token))
    assert (status, body, headers["Content-Type"]) == (200, PNG, "image/webp")


def test_svg_is_served_sandboxed(daemon, token, images):
    status, headers, body = ask(daemon, "/files/Diagrams/flow.svg", headers=bearer(token))
    assert (status, body, headers["Content-Type"]) == (200, SVG, "image/svg+xml")
    policy = headers["Content-Security-Policy"]
    assert "sandbox" in policy and "default-src 'none'" in policy and "script-src" not in policy


def test_etag_answers_304_and_head_has_no_body(daemon, token, images):
    status, headers, _ = ask(daemon, "/files/Agents/avatars/finch.png", headers=bearer(token))
    etag = headers["ETag"]
    status, headers, body = ask(
        daemon, "/files/Agents/avatars/finch.png", headers={**bearer(token), "If-None-Match": f'"x", {etag}'}
    )
    assert (status, body, headers["ETag"]) == (304, b"", etag)
    (images / "Agents/avatars/finch.png").write_bytes(PNG + b"more")  # a changed file is a new tag
    status, headers, body = ask(
        daemon, "/files/Agents/avatars/finch.png", headers={**bearer(token), "If-None-Match": etag}
    )
    assert status == 200 and body == PNG + b"more" and headers["ETag"] != etag
    status, headers, body = ask(daemon, "/files/Agents/avatars/finch.png", "HEAD", bearer(token))
    assert (status, body) == (200, b"") and headers["Content-Length"] == str(len(PNG) + 4)


@pytest.mark.parametrize(
    "path",
    [
        "/files/../stolen.png",
        "/files/%2e%2e/stolen.png",
        "/files/Agents/../../stolen.png",
        "/files/Agents%2f..%2f..%2fstolen.png",
        "/files/..%5cstolen.png",
        "/files/C:%5cstolen.png",
        "/files/C:stolen.png",
        "/files/%2Fstolen.png",
        "/files/.praetorium/stolen.png",
        "/files/.PRAETORIUM/stolen.png",
        "/files/%2epraetorium/stolen.png",
        "/files/.git/stolen.png",
        "/files/.obsidian/stolen.png",
        "/files/Templates/stolen.png",
        "/files/templates/stolen.png",
        "/files/Projects/.hidden/stolen.png",
        "/files/Agents/notes.pdf",
        "/files/Agents/page.html",
        "/files/Knowledge/SQLite.md",
        "/files/Agents/avatars/finch.png%00.png",
        "/files/Agents/avatars/finch.png:stream",
        "/files/Agents/avatars/nobody.png",
        "/files/Agents/folder.png",
        "/files/",
        "/files",
    ],
)
def test_nothing_outside_hidden_skipped_or_not_an_image_is_served(daemon, token, images, path):
    status, _, body = ask(daemon, path, headers=bearer(token))
    assert status == 404 and SECRET not in body, (path, status, body)


def test_a_link_out_of_the_vault_is_not_followed(daemon, token, images, tmp_path):
    try:
        os.symlink(tmp_path / "stolen.png", images / "Agents" / "out.png")
        os.symlink(images / ".praetorium" / "stolen.png", images / "Agents" / "in.png")
    except OSError:
        pytest.skip("this account can't make symbolic links")
    for path in ("/files/Agents/out.png", "/files/Agents/in.png"):
        status, _, body = ask(daemon, path, headers=bearer(token))
        assert status == 404 and SECRET not in body, path


@pytest.mark.skipif(sys.platform != "win32", reason="directory junctions are Windows'")
def test_a_junction_out_of_the_vault_or_into_a_hidden_folder_is_not_followed(daemon, token, images, tmp_path):
    import _winapi

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "stolen.png").write_bytes(SECRET)
    _winapi.CreateJunction(str(outside), str(images / "Agents" / "jump"))  # needs no privilege, unlike a link
    _winapi.CreateJunction(str(images / ".praetorium"), str(images / "Agents" / "engine"))
    for path in ("/files/Agents/jump/stolen.png", "/files/Agents/engine/stolen.png"):
        status, _, body = ask(daemon, path, headers=bearer(token))
        assert status == 404 and SECRET not in body, path


@pytest.mark.parametrize(
    "path",
    [
        "/files/Templates./stolen.png",
        "/files/Templates%20/stolen.png",
        "/files/Templates.%20./stolen.png",
        "/files/.praetorium./stolen.png",
        "/files/Agents/avatars/finch.png.",
        "/files/Agents/avatars/finch.png%20",
        "/files/Agents/notes.pdf.",
    ],
)
def test_l4_trailing_dots_and_spaces_dont_reach_a_skipped_folder_or_another_type(daemon, token, images, path):
    """Windows drops a trailing dot or space from a name, so `Templates.` opens `Templates` (audit 3b L4)."""
    status, _, body = ask(daemon, path, headers=bearer(token))
    assert status == 404 and SECRET not in body, (path, status, body)


@pytest.mark.skipif(sys.platform != "win32", reason="8.3 short names are Windows'")
def test_l4_a_short_name_doesnt_reach_a_hidden_or_skipped_folder(daemon, token, images):
    """`PRAETO~1` and `TEMPLA~1` pass the check on the path as written; only the check on the resolved path
    refuses them (audit 3b L4)."""
    import ctypes

    def short(path):
        buf = ctypes.create_unicode_buffer(260)
        n = ctypes.windll.kernel32.GetShortPathNameW(str(path), buf, 260)
        return buf.value.rsplit("\\", 1)[-1] if n else path.name

    names = {folder: short(images / folder) for folder in (".praetorium", "Templates")}
    if all(name == folder for folder, name in names.items()):
        pytest.skip("this volume makes no short names")
    for folder, name in names.items():
        if name == folder:
            continue
        assert "~" in name
        status, _, body = ask(daemon, f"/files/{name}/stolen.png", headers=bearer(token))
        assert status == 404 and SECRET not in body, (name, status)


def test_without_a_credential_nothing_is_served(daemon, images):
    status, _, body = ask(daemon, "/files/Agents/avatars/finch.png")
    assert status == 401 and PNG not in body
    status, _, body = ask(daemon, "/files/Agents/avatars/finch.png", headers=bearer("wrong"))
    assert status == 401 and PNG not in body


def test_the_sign_in_cookie_opens_images_from_the_hubs_own_pages(daemon, token, images):
    cookie = jar(sign_in(daemon, token), daemon)
    for method in ("GET", "HEAD"):
        status, _, body = ask(
            daemon, "/files/Agents/avatars/finch.png", method, {**cookie, "Sec-Fetch-Site": "same-origin"}
        )
        assert (status, body) == (200, PNG if method == "GET" else b"")
    status, _, _ = ask(daemon, "/files/Agents/avatars/finch.png", headers={**cookie, "Origin": origin(daemon)})
    assert status == 200
    for site in ("cross-site", "same-site"):  # an <img> on another site or port
        status, _, body = ask(daemon, "/files/Agents/avatars/finch.png", headers={**cookie, "Sec-Fetch-Site": site})
        assert status == 403 and PNG not in body
    status, _, _ = ask(daemon, "/files/Agents/avatars/finch.png", headers={**cookie, "Origin": "http://evil.example"})
    assert status == 403


def test_files_take_get_and_head_only(daemon, token, images):
    for method in ("POST", "DELETE"):
        status, _, body = ask(daemon, "/files/Agents/avatars/finch.png", method, bearer(token))
        assert status == 405 and b"method_not_allowed" in body


def test_a_file_over_the_cap_is_refused(daemon, token, images, monkeypatch):
    monkeypatch.setattr(server, "MAX_FILE", len(PNG) - 1)
    status, _, body = ask(daemon, "/files/Agents/avatars/finch.png", headers=bearer(token))
    assert status == 413 and b"too_large" in body
