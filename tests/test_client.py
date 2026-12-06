"""The CLI's client mode (client.py, cli.py), Task 2d increment 4: talking to the engine, and what happens when it
isn't there. The CLI's own tests (test_cli.py) also run in client mode."""

import json
import socket
import threading

import pytest

from conftest import events
from praetorium.cli import main


def run(capsys, *argv):
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def engine_env(daemon, tokens, monkeypatch):
    token, _ = tokens.new("cli")
    monkeypatch.setenv("PRAETORIUM_URL", daemon.urls[0])
    monkeypatch.setenv("PRAETORIUM_TOKEN", token)
    return token


@pytest.fixture
def down(vault, monkeypatch):
    """An engine address nothing listens on."""
    monkeypatch.setenv("PRAETORIUM_URL", f"http://127.0.0.1:{free_port()}")
    monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_whatever")
    return vault


class Canned:
    """A server that answers every connection with fixed bytes (or none, closing at once)."""

    def __init__(self, reply: bytes):
        self.sock = socket.create_server(("127.0.0.1", 0))
        self.reply = reply
        self.url = f"http://127.0.0.1:{self.sock.getsockname()[1]}"
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self) -> None:
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                conn.recv(65536)
                if self.reply:
                    conn.sendall(self.reply)

    def close(self) -> None:
        self.sock.close()


def test_identity_travels_in_headers(vault, engine_env, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_ROLE", "vault")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-9/2")
    code, out, _ = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-11-25: through the engine.")
    assert code == 0 and out.startswith("Appended to Knowledge/SQLite.md › Gotchas")
    last = events(vault)[-1]
    assert (last["kind"], last["agent"], last["role"], last["session"]) == ("append", "Finch", "vault", "task-9/2")


def test_l4_names_outside_latin1_work_in_both_modes(vault, engine_env, capsys, monkeypatch):
    """Audit L4: client mode sent identity headers as Latin-1, so `Łukasz` failed there while direct mode took it."""
    monkeypatch.setenv("PRAETORIUM_AGENT", "Łukasz")
    monkeypatch.setenv("PRAETORIUM_SESSION", "zadanie-7/ż")
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-12-01: through the engine.")
    assert code == 0, err
    monkeypatch.delenv("PRAETORIUM_URL")  # direct mode, same identity
    code, _, err = run(capsys, "append", "SQLite", "--vault", str(vault), "--section", "Gotchas", "2026-12-01: direct.")
    assert code == 0, err
    last = [(e["agent"], e["session"]) for e in events(vault) if e["kind"] == "append"][-2:]
    assert last == [("Łukasz", "zadanie-7/ż")] * 2


def test_m3_the_reserved_agent_is_refused_in_both_modes(vault, engine_env, capsys, monkeypatch):
    """Audit M3: `external` is the agent outside changes are recorded under; a client using it could pass its writes
    off as outside edits."""
    for name in ("external", "External"):
        monkeypatch.setenv("PRAETORIUM_AGENT", name)
        code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-12-01: posing.")
        assert code == 1 and "reserved" in err
    monkeypatch.delenv("PRAETORIUM_URL")
    code, _, err = run(capsys, "search", "wal", "--vault", str(vault))
    assert code == 1 and "reserved" in err
    assert not [e for e in events(vault) if e["agent"].casefold() == "external"]


def test_lease_conflicts_are_exit_code_3(vault, engine_env, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_SESSION", "s1")
    code, out, _ = run(capsys, "lease", "SQLite#Gotchas", "--json")
    assert code == 0 and json.loads(out)["token"]
    monkeypatch.setenv("PRAETORIUM_AGENT", "Wren")
    monkeypatch.setenv("PRAETORIUM_SESSION", "s2")
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-11-25: blocked.")
    assert code == 3 and "Finch" in err
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-11-25: waited.", "--wait", "0.3")
    assert code == 3
    code, _, err = run(capsys, "read", "SQLite#Gotchas")
    assert code == 0 and "is being edited by Finch" in err


def test_engine_down_reads_fall_back_to_the_files(down, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(down))
    code, out, err = run(capsys, "search", "database is locked", "--json", "--limit", "1")
    assert code == 0 and json.loads(out)["results"][0]["note"] == "Knowledge/SQLite.md"
    assert "is not answering" in err and "reading" in err and "directly (read-only)" in err
    code, out, _ = run(capsys, "read", "SQLite#Gotchas")
    assert code == 0 and out.startswith("## Gotchas")


@pytest.mark.parametrize(
    "argv",
    [
        ("append", "SQLite", "--section", "Gotchas", "2026-11-25: nowhere."),
        ("supersede", "SQLite", "--match", "busy timeout", "gone."),
        ("set-props", "SQLite", "owner=Finch"),
        ("create", "--type", "knowledge", "--title", "X"),
        ("rename", "SQLite", "Knowledge/Other"),
        ("lease", "SQLite"),
        ("release", "sometoken"),
    ],
)
def test_engine_down_writes_fail_clearly(down, capsys, monkeypatch, argv):
    monkeypatch.setenv("PRAETORIUM_VAULT", str(down))
    before = (down / "Knowledge" / "SQLite.md").read_bytes()
    code, _, err = run(capsys, *argv)
    assert code == 4 and "is not answering" in err and "writes go through the engine" in err
    assert (down / "Knowledge" / "SQLite.md").read_bytes() == before


def test_an_engine_name_that_does_not_resolve_says_so_and_names_the_sandbox(vault, capsys, monkeypatch):
    """Task 2f, G6: a `prae` run inside an agent's sandbox has no DNS. The error says that, not only "not answering",
    and points at the MCP tools and --file."""
    monkeypatch.setenv("PRAETORIUM_URL", "http://hub.example.invalid:7341")
    monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_whatever")

    def no_dns(*args, **kw):
        raise socket.gaierror(socket.EAI_NONAME, "Temporary failure in name resolution")

    monkeypatch.setattr(socket, "getaddrinfo", no_dns)
    before = (vault / "Knowledge" / "SQLite.md").read_bytes()
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-12-03: nowhere.")
    assert code == 4 and "'hub.example.invalid'" in err and "doesn't resolve" in err
    assert "sandbox" in err and "MCP tools" in err and "--file" in err
    assert (vault / "Knowledge" / "SQLite.md").read_bytes() == before


def test_l5_file_in_client_mode_sends_the_text_and_never_the_path(vault, engine_env, capsys, monkeypatch, tmp_path):
    """Audit 2f L5: `--file` was only tested in direct mode. Against an engine, the CLI reads the file and the
    request holds its text alone."""
    from praetorium.client import Client

    sent: list[dict] = []
    real = Client._post

    def recording(self, path, body):
        sent.append({"path": path, **body})
        return real(self, path, body)

    monkeypatch.setattr(Client, "_post", recording)
    bullet_file = tmp_path / "bullet-from-a-file.md"
    bullet_file.write_text("2026-12-03: through the engine, with `backticks` and $(not run).\n", encoding="utf-8")
    code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "--file", str(bullet_file))
    assert code == 0, err
    (append,) = [b for b in sent if b["path"] == "/ops/append"]
    assert "through the engine, with `backticks` and $(not run)." in json.dumps(append)
    assert "bullet-from-a-file" not in json.dumps(sent) and "file" not in append
    assert "with `backticks` and $(not run). ^b-" in (vault / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")


@pytest.mark.parametrize("argv", [("search", "sqlite"), ("read", "SQLite")])
def test_m3_a_read_with_an_unresolved_engine_names_the_sandbox(capsys, monkeypatch, argv):
    """Audit 2f M3: with no vault to fall back to (an agent in the distro), a read lost the hint and said "start
    praetoriumd serve". The live check's failing command was a search."""
    monkeypatch.setenv("PRAETORIUM_URL", "http://hub.example.invalid:7341")
    monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_whatever")
    monkeypatch.delenv("PRAETORIUM_VAULT", raising=False)

    def no_dns(*args, **kw):
        raise socket.gaierror(socket.EAI_NONAME, "Temporary failure in name resolution")

    monkeypatch.setattr(socket, "getaddrinfo", no_dns)
    code, _, err = run(capsys, *argv)
    assert code == 4 and "doesn't resolve" in err and "no PRAETORIUM_VAULT" in err
    assert "sandbox" in err and "MCP tools" in err and "leave it out of the query" in err
    assert "praetoriumd serve" not in err and "--file" not in err


def test_engine_down_without_a_vault(down, capsys):
    code, _, err = run(capsys, "search", "wal")
    assert code == 4 and "no PRAETORIUM_VAULT" in err


def test_configuration_errors(vault, daemon, capsys, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_URL", daemon.urls[0])
    code, _, err = run(capsys, "search", "wal")
    assert code == 1 and "PRAETORIUM_TOKEN isn't" in err
    monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_not_a_real_one")
    code, _, err = run(capsys, "search", "wal")
    assert code == 1 and "refused the token" in err
    monkeypatch.setenv("PRAETORIUM_URL", "localhost:7341")
    code, _, err = run(capsys, "search", "wal")
    assert code == 1 and "PRAETORIUM_URL must look like" in err


def test_a_write_cut_off_mid_request_may_have_landed(vault, capsys, monkeypatch):
    server = Canned(b"")  # reads the request, then closes without answering
    try:
        monkeypatch.setenv("PRAETORIUM_URL", server.url)
        monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_x")
        code, _, err = run(capsys, "append", "SQLite", "--section", "Gotchas", "2026-11-25: lost?")
        assert code == 4 and "may or may not have landed" in err
    finally:
        server.close()


def http_reply(status: str, body: bytes) -> bytes:
    return f"HTTP/1.1 {status}\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body


@pytest.mark.parametrize(
    ("reply", "message"),
    [
        (http_reply("500 Internal Server Error", b'{"error": "internal", "message": "oops"}'), "failed (500 internal)"),
        (http_reply("200 OK", b"hello"), "isn't JSON"),
    ],
)
def test_engine_failures_are_exit_code_4(vault, capsys, monkeypatch, reply, message):
    server = Canned(reply)
    try:
        monkeypatch.setenv("PRAETORIUM_URL", server.url)
        monkeypatch.setenv("PRAETORIUM_TOKEN", "prae_x")
        code, _, err = run(capsys, "search", "wal")
        assert code == 4 and message in err
    finally:
        server.close()
