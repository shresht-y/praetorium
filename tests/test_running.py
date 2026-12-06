"""One engine per vault, and `praetoriumd stop` (Task 2h increment 2, src/praetorium/running.py).

Task Scheduler's own stop kills the engine outright (increment 1), so `praetoriumd stop` is how a scheduled engine
stops cleanly. The git sync side (its last commit on a stop request) is in test_sync.py.
"""

import json
import socket
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from praetorium import private, running
from praetorium.errors import UsageError
from praetorium.locks import release, try_hold
from praetorium.private import current_sid
from praetorium.server import Daemon
from praetorium.server import main as daemon_main


def test_a_second_engine_on_the_same_vault_is_refused_until_the_first_stops(vault, tokens):
    daemon = Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
    daemon.start()
    try:
        info = json.loads((vault / ".praetorium" / "engine.json").read_text(encoding="utf-8"))
        assert info["urls"] == daemon.urls and info["git_sync"] is False and isinstance(info["pid"], int)
        with pytest.raises(UsageError, match="Another engine is already serving") as refused:
            Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True)
        assert f"pid {info['pid']}" in str(refused.value) and daemon.urls[0] in str(refused.value)
        assert "praetoriumd stop --vault" in str(refused.value)
        assert running.running(vault)
    finally:
        daemon.stop()
    assert not running.running(vault)
    assert not (vault / ".praetorium" / "engine.json").exists()
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True):  # free again
        assert running.running(vault)


def test_an_engine_that_fails_to_start_lets_the_vault_go(vault, tokens):
    """`--git-sync` on a folder that isn't a repository fails in Engine(): the claim must not outlive it."""
    from praetorium.sync import SyncError

    with pytest.raises(SyncError):
        Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, git_sync=True)
    assert not running.running(vault)
    with socket.socket() as taken:  # a listen address that can't be bound fails after the engine opened
        taken.bind(("127.0.0.1", 0))
        taken.listen()
        with pytest.raises(OSError):
            Daemon(vault, tokens, [("127.0.0.1", 0), taken.getsockname()], quiet=True)
    assert not running.running(vault)


def test_a_stop_request_left_from_before_does_not_stop_the_next_engine(vault, tokens):
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "stop").write_text("{}", encoding="utf-8")
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True) as d:
        assert d.stop_request() is None
        (vault / ".praetorium" / "stop").write_text('{"user": "owner"}', encoding="utf-8")
        assert d.stop_request() == {"user": "owner"}
        (vault / ".praetorium" / "stop").write_text("half-writ", encoding="utf-8")
        assert d.stop_request() == {}  # unreadable still counts as a request
    assert not (vault / ".praetorium" / "stop").exists()


def test_stop_with_no_engine_says_so(vault, capsys):
    assert daemon_main(["stop", "--vault", str(vault)]) == 0  # no state folder at all
    assert capsys.readouterr().out == f"No engine is serving {vault}.\n"
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "engine.lock").touch()  # a lock file nobody holds: a crashed engine's
    assert daemon_main(["stop", "--vault", str(vault)]) == 0
    assert "No engine is serving" in capsys.readouterr().out
    assert not (vault / ".praetorium" / "stop").exists()


def test_stop_asks_needs_a_vault_and_a_sane_wait(vault, tmp_path, capsys, monkeypatch):
    monkeypatch.delenv("PRAETORIUM_VAULT", raising=False)
    assert daemon_main(["stop"]) == 1
    assert "No vault given" in capsys.readouterr().err
    assert daemon_main(["stop", "--vault", str(tmp_path / "nowhere")]) == 1
    assert "Vault folder not found" in capsys.readouterr().err
    assert daemon_main(["stop", "--vault", str(vault), "--wait", "-1"]) == 1
    assert "--wait takes" in capsys.readouterr().err


def test_stop_says_so_when_the_engine_outlives_the_wait(vault, capsys):
    (vault / ".praetorium").mkdir(exist_ok=True)
    fd = try_hold(vault / ".praetorium" / "engine.lock")  # an engine that never looks at its requests
    assert fd is not None
    try:
        assert running.request_stop(vault, wait=0.2) == ("running", None)
        assert json.loads((vault / ".praetorium" / "stop").read_text(encoding="utf-8"))["pid"] > 0
        assert daemon_main(["stop", "--vault", str(vault), "--wait", "0.2"]) == 1
        assert "still running 0.2 s after the stop request" in capsys.readouterr().err
    finally:
        release(fd)


def test_stop_without_write_access_to_the_state_folder_says_who_may(vault, monkeypatch):
    def denied(path, text):
        raise PermissionError(13, "Access is denied", str(path))

    (vault / ".praetorium").mkdir(exist_ok=True)
    fd = try_hold(vault / ".praetorium" / "engine.lock")
    assert fd is not None
    monkeypatch.setattr(running, "atomic_write", denied)
    try:
        with pytest.raises(UsageError, match="only an account that may write the vault's state folder"):
            running.request_stop(vault, wait=0.2)
    finally:
        release(fd)


def test_describe_shows_what_engine_json_holds():
    assert running.describe(None) == running.describe({}) == ""
    assert running.describe({"pid": 7}) == " (pid 7)"
    info = {"pid": 7, "started": "t", "urls": ["http://127.0.0.1:1", "http://100.64.0.1:1"]}
    assert running.describe(info) == " (pid 7, since t, on http://127.0.0.1:1, http://100.64.0.1:1)"


# --- audit 2h -----------------------------------------------------------------------------------------------------
def test_l1_stop_by_an_account_shut_out_of_the_state_folder_gets_the_promised_message(vault, monkeypatch):
    """The fence denies the agents' account the whole folder, so its access fails at the first look, not at the
    write: that must still be the message the spec gives, not a raw access error."""

    def denied(path):
        raise PermissionError(13, "Access is denied", str(path))

    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "engine.lock").touch()
    monkeypatch.setattr(running, "try_hold", denied)
    with pytest.raises(UsageError, match="only an account that may write the vault's state folder"):
        running.request_stop(vault, wait=0.2)


@pytest.mark.skipif(sys.platform != "win32", reason="a Windows deny entry, as the hub's fence")
def test_l1_stop_through_a_real_deny_entry_says_who_may_stop(vault, capsys):
    state = vault / ".praetorium"
    state.mkdir(exist_ok=True)
    fd = try_hold(state / "engine.lock")  # the engine, which holds it from before the fence
    assert fd is not None
    # the fence denies F; this denies only reading and writing data, so the test can still take it off (a temp folder
    # may carry an OWNER RIGHTS entry, which takes away the owner's own right to change the ACL)
    deny = f"*{current_sid()}:(OI)(CI)(RD,WD,AD,DC,D)"
    subprocess.run(["icacls", str(state), "/deny", deny], check=True, capture_output=True)
    try:
        assert daemon_main(["stop", "--vault", str(vault), "--wait", "0.2"]) == 1
        assert "only an account that may write the vault's state folder can stop its engine" in capsys.readouterr().err
    finally:
        subprocess.run(["icacls", str(state), "/remove:d", f"*{current_sid()}"], check=True, capture_output=True)
        release(fd)


def test_l2_an_engine_starting_while_a_check_holds_the_lock_waits_for_it(vault):
    """`running()` takes the lock for a moment; an engine claiming the vault right then retries, not refuses."""
    (vault / ".praetorium").mkdir(exist_ok=True)
    fd = try_hold(vault / ".praetorium" / "engine.lock")
    assert fd is not None
    letgo = threading.Timer(0.2, release, (fd,))
    letgo.start()
    claim = running.Claim(vault)
    try:
        assert running.running(vault)
    finally:
        claim.release()
        letgo.join()
    held = try_hold(vault / ".praetorium" / "engine.lock")
    assert held is not None
    try:
        started = time.monotonic()
        with pytest.raises(UsageError, match="Another engine is already serving"):
            running.Claim(vault, wait=0.1)  # a real engine holds it for good: refused once the wait is up
        assert time.monotonic() - started >= 0.1
    finally:
        release(held)


def test_l5_the_state_folder_an_engine_makes_is_its_account_only(vault):
    state = vault / ".praetorium"
    assert not state.exists()
    # a vault others may write (one outside your profile, say): the state folder must not inherit that
    if sys.platform == "win32":
        subprocess.run(["icacls", str(vault), "/grant", "*S-1-5-11:(OI)(CI)M"], check=True, capture_output=True)
    else:
        vault.chmod(0o777)
    assert private.others_who_can_write(vault) != []
    running.Claim(vault).release()
    assert private.others_who_can_write(state) == []
    if sys.platform != "win32":
        assert stat.S_IMODE(state.stat().st_mode) == 0o700


def test_l8_stop_with_wait_0_asks_and_returns_at_once(vault, capsys):
    (vault / ".praetorium").mkdir(exist_ok=True)
    fd = try_hold(vault / ".praetorium" / "engine.lock")
    assert fd is not None
    try:
        assert daemon_main(["stop", "--vault", str(vault), "--wait", "0"]) == 0
        assert "Asked the engine to stop." in capsys.readouterr().out
        assert (vault / ".praetorium" / "stop").exists()
    finally:
        release(fd)


def test_l10_a_claim_that_cannot_clear_an_old_request_lets_the_vault_go(vault, monkeypatch):
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "stop").write_text("{}", encoding="utf-8")
    real = Path.unlink

    def refused(self, missing_ok=False):
        if self.name == "stop":
            raise PermissionError(13, "in use", str(self))
        return real(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", refused)
    with pytest.raises(PermissionError):
        running.Claim(vault)
    monkeypatch.setattr(Path, "unlink", real)
    assert not running.running(vault)  # the lock went with it
