"""End to end, Task 2d increment 6: a real `praetoriumd` process, with real client processes talking to it.

The phase's done-when check for this slice: 8 processes making 50 appends each through the server lose nothing and
leave no invalid note.
"""

import multiprocessing
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from conftest import Client, events, read
from praetorium.checks import check_note
from praetorium.parse import parse_note
from praetorium.schema import load_schema
from praetorium.tokens import TokenStore

SERVE = "import sys; from praetorium.server import main; sys.exit(main())"
WORKERS, APPENDS = 8, 50


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def engine(vault, tmp_path):
    """`praetoriumd serve` in its own process, as on the hub."""
    token_file = tmp_path / "config" / "tokens"
    token, _ = TokenStore(token_file).new("e2e")
    port = free_port()
    argv = ["--token-file", str(token_file), "serve", "--vault", str(vault), "--port", str(port), "--quiet"]
    proc = subprocess.Popen([sys.executable, "-c", SERVE, *argv], stderr=subprocess.PIPE, text=True)
    url = f"http://127.0.0.1:{port}"
    client = Client(url, token)
    deadline = time.monotonic() + 30
    while True:
        try:
            if client.get("/agents")[0] == 200:
                break
        except OSError:
            pass
        assert proc.poll() is None, proc.stderr.read() if proc.stderr else "praetoriumd exited"
        assert time.monotonic() < deadline, "praetoriumd didn't start"
        time.sleep(0.1)
    yield {"url": url, "token": token, "proc": proc}
    if proc.poll() is None:
        proc.terminate()
    proc.wait(30)
    if proc.stderr:
        proc.stderr.close()


def _append_through_engine(url: str, token: str, worker: int, count: int) -> None:
    os.environ.update({"PRAETORIUM_AGENT": f"Worker{worker}", "PRAETORIUM_SESSION": f"w{worker}"})
    from praetorium.client import Client as EngineClient

    engine = EngineClient(url, token)
    for i in range(count):
        engine.append("SQLite", "Gotchas", f"2026-11-25: worker {worker} bullet {i}.", wait=60)


def test_8_processes_making_50_appends_each_lose_nothing(vault, engine):
    before = parse_note("Knowledge/SQLite.md", read(vault / "Knowledge" / "SQLite.md"))
    schema = load_schema(vault)
    ctx = multiprocessing.get_context("spawn")
    procs = [
        ctx.Process(target=_append_through_engine, args=(engine["url"], engine["token"], w, APPENDS))
        for w in range(WORKERS)
    ]
    started = time.monotonic()
    for p in procs:
        p.start()
    for p in procs:
        p.join(300)
        assert p.exitcode == 0
    elapsed = time.monotonic() - started

    text = read(vault / "Knowledge" / "SQLite.md")
    for w in range(WORKERS):
        for i in range(APPENDS):
            assert text.count(f"worker {w} bullet {i}.") == 1, (w, i)
    after = parse_note("Knowledge/SQLite.md", text)
    assert len(check_note(after, schema)) <= len(check_note(before, schema))  # no new violations

    client = Client(engine["url"], engine["token"])
    _, body = client.get("/versions/SQLite?limit=1000")
    assert sum(v["op"] == "append" for v in body["versions"]) == WORKERS * APPENDS
    appends = [e for e in events(vault, limit=5000) if e["kind"] == "append"]
    assert len(appends) == WORKERS * APPENDS
    assert {e["agent"] for e in appends} == {f"Worker{w}" for w in range(WORKERS)}
    assert not [e for e in events(vault, limit=5000) if e["kind"] == "external_change"]  # the watcher ran
    _, leases = client.get("/leases")
    assert leases == {"leases": [], "waiting": []}
    print(f"\n{WORKERS * APPENDS} appends from {WORKERS} processes in {elapsed:.1f} s")


def prae(engine, *argv: str, vault: Path | None = None) -> subprocess.CompletedProcess:
    env = {**os.environ, "PRAETORIUM_URL": engine["url"], "PRAETORIUM_TOKEN": engine["token"]}
    env.update({"PRAETORIUM_AGENT": "Finch", "PRAETORIUM_SESSION": "e2e"})
    env.pop("PRAETORIUM_VAULT", None)
    if vault is not None:
        env["PRAETORIUM_VAULT"] = str(vault)
    return subprocess.run(
        [sys.executable, "-m", "praetorium", *argv],
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )


def test_the_cli_against_a_real_engine_and_after_it_stops(vault, engine):
    r = prae(engine, "append", "SQLite", "--section", "Gotchas", "2026-11-25: from a real CLI process.")
    assert r.returncode == 0 and r.stdout.startswith("Appended to Knowledge/SQLite.md")
    r = prae(engine, "search", "real CLI process", "--limit", "1")
    assert r.returncode == 0 and "from a real CLI process" in r.stdout and not r.stderr
    assert events(vault)[-1]["agent"] == "Finch"

    engine["proc"].terminate()
    engine["proc"].wait(30)
    r = prae(engine, "search", "real CLI process", "--limit", "1", vault=vault)
    assert r.returncode == 0 and "from a real CLI process" in r.stdout and "directly (read-only)" in r.stderr
    r = prae(engine, "append", "SQLite", "--section", "Gotchas", "2026-11-25: refused.", vault=vault)
    assert r.returncode == 4 and "writes go through the engine" in r.stderr
    assert "refused." not in read(vault / "Knowledge" / "SQLite.md")


def test_m5_serve_stops_cleanly_on_its_stop_signal(vault, tmp_path):
    """Audit M5: `serve` waited without a timeout, which Ctrl+C can't interrupt on Windows, and SIGTERM wasn't handled,
    so the process died without `Daemon.stop()`: waits weren't answered, streams not closed. A service manager's
    stop (SIGTERM on POSIX) and Ctrl+Break (Windows) now stop it cleanly, and a waiting client is told."""
    import signal
    import threading

    token_file = tmp_path / "config" / "tokens"
    token, _ = TokenStore(token_file).new("m5")
    port = free_port()
    argv = ["--token-file", str(token_file), "serve", "--vault", str(vault), "--port", str(port), "--quiet"]
    group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if sys.platform == "win32" else {}
    proc = subprocess.Popen([sys.executable, "-c", SERVE, *argv], stderr=subprocess.PIPE, text=True, **group)
    try:
        url = f"http://127.0.0.1:{port}"
        finch, wren = Client(url, token, agent="Finch", session="s1"), Client(url, token, agent="Wren", session="s2")
        deadline = time.monotonic() + 30
        while True:
            try:
                if finch.post("/leases", {"note": "SQLite"})[0] == 201:
                    break
            except OSError:
                pass
            assert proc.poll() is None and time.monotonic() < deadline, "praetoriumd didn't start"
            time.sleep(0.1)
        answers: list = []
        text = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-01: waits.", "wait": 60}
        waiter = threading.Thread(target=lambda: answers.append(wren.post("/ops/append", text)))
        waiter.start()
        time.sleep(1.0)  # Wren is queued behind Finch's lease
        proc.send_signal(signal.CTRL_BREAK_EVENT if sys.platform == "win32" else signal.SIGTERM)
        assert proc.wait(15) == 0
        waiter.join(15)
        assert answers and answers[0][0] == 503 and answers[0][1]["error"] == "cancelled"
        assert "stopping" in (proc.stderr.read() if proc.stderr else "")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(10)
        if proc.stderr:
            proc.stderr.close()
