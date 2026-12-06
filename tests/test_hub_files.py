"""The engine's own files on a hub (Task 2h increment 4): the rotating log (logfile.py) and owner-only folders
(private.py), on Windows through an ACL."""

import os
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from praetorium import logfile, private, server
from praetorium.errors import UsageError
from praetorium.logfile import RotatingLog
from praetorium.private import SYSTEM_SID, current_sid, private_dir
from praetorium.server import main as daemon_main
from praetorium.tokens import TokenStore

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="Windows ACLs")
posix_only = pytest.mark.skipif(sys.platform == "win32", reason="POSIX modes")


@pytest.fixture(autouse=True)
def fresh_sid():
    """`current_sid` is cached per process; tests that fake `whoami` need it read again."""
    private._whoami.cache_clear()
    yield
    private._whoami.cache_clear()


def sddl(path: Path, tmp_path: Path) -> str:
    """The folder's own ACL as SDDL (`D:PAI(A;OICI;FA;;;S-1-5-21-…)(A;OICI;FA;;;SY)`), from `icacls /save`."""
    out = tmp_path / "acl.txt"
    subprocess.run(["icacls", str(path), "/save", str(out)], check=True, capture_output=True)
    return out.read_bytes().decode("utf-16").splitlines()[1]


def aces(descriptor: str) -> list[str]:
    """The DACL's entries, with this account under its own SID even where SDDL names it `LA` (the built-in
    Administrator account, which CI runners use)."""
    me = current_sid()
    return [
        f"{entry.rsplit(';', 1)[0]};{private.canonical(entry.rsplit(';', 1)[1], me)}"
        for entry in descriptor.split("(", 1)[1].rstrip(")").split(")(")
    ]


# --- owner-only folders -------------------------------------------------------------------------------------------
@windows_only
def test_a_folder_made_here_is_this_account_and_system_only_on_windows(tmp_path):
    folder = tmp_path / "config" / "praetorium"
    private_dir(folder)
    descriptor = sddl(folder, tmp_path)
    assert descriptor.startswith("D:P")  # protected: nothing inherited from the parent folder
    assert sorted(aces(descriptor)) == sorted([f"A;OICI;FA;;;{current_sid()}", "A;OICI;FA;;;SY"])


@windows_only
def test_the_token_folder_is_owner_only_on_windows_and_an_existing_one_is_left_alone(tmp_path):
    store = TokenStore(tmp_path / "new" / "tokens")
    store.new("t")
    assert sorted(aces(sddl(store.path.parent, tmp_path))) == sorted([f"A;OICI;FA;;;{current_sid()}", "A;OICI;FA;;;SY"])
    existing = tmp_path / "existing"
    existing.mkdir()
    before = sddl(existing, tmp_path)
    TokenStore(existing / "tokens").new("t")
    assert sddl(existing, tmp_path) == before


@posix_only
def test_a_folder_made_here_is_mode_700_on_posix(tmp_path):
    private_dir(tmp_path / "a" / "b")
    assert stat.S_IMODE((tmp_path / "a" / "b").stat().st_mode) == 0o700


def test_a_folder_that_cannot_be_restricted_is_an_error(tmp_path, monkeypatch):
    def failing(*args, **kwargs):
        return subprocess.CompletedProcess(args, 1, stdout="", stderr="Access is denied.")

    monkeypatch.setattr(private, "current_sid", lambda: "S-1-5-21-1-2-3-1001")
    monkeypatch.setattr(private.subprocess, "run", failing)
    with pytest.raises(OSError, match=r"Couldn't make .* owner-only \(icacls\): Access is denied."):
        private.owner_only(tmp_path)


def test_an_unreadable_sid_is_an_error(monkeypatch):
    monkeypatch.setattr(
        private.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout="nonsense\n", stderr="")
    )
    with pytest.raises(OSError, match="SID"):
        current_sid()
    line = '"desk\\owner","S-1-5-21-9-8-7-1001"\n'
    monkeypatch.setattr(
        private.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=line, stderr="")
    )
    assert current_sid() == "S-1-5-21-9-8-7-1001"
    assert SYSTEM_SID == "S-1-5-18"


# --- folders others may write (audit 2h M1, L5) -------------------------------------------------------------------
ME = "S-1-5-21-1-2-3-1001"


def test_m1_a_folder_whose_restriction_fails_is_not_left_behind(tmp_path, monkeypatch):
    """`private_dir` made the folder, then restricted it: a failed restriction left a folder with what it inherited,
    which the next `token new` used without a word. Now nothing is left at the path."""

    def refused(path):
        raise OSError("icacls timed out")

    monkeypatch.setattr(private, "restrict", refused)
    target = tmp_path / "praetorium"
    with pytest.raises(OSError, match="icacls timed out"):
        private_dir(target)
    assert list(tmp_path.iterdir()) == []  # neither the folder nor its temporary name
    store = TokenStore(target / "tokens")
    with pytest.raises(OSError, match="icacls timed out"):
        store.new("again")  # tried again, and refused again: never written into an open folder
    assert not target.exists()


def test_m1_a_token_folder_left_open_by_a_failed_restriction_is_not_used_silently(tmp_path, monkeypatch, capsys):
    """A folder that exists already (made before 2h, or by hand) is never changed, but `token new` and `serve` say
    so when other accounts may write it, with the command that restricts it."""
    folder = tmp_path / "praetorium"
    folder.mkdir()
    monkeypatch.setattr(private, "others_who_can_write", lambda path: ["S-1-5-11 (Authenticated Users)"])
    monkeypatch.setattr(private, "current_sid", lambda: ME)
    assert daemon_main(["--token-file", str(folder / "tokens"), "token", "new", "--label", "x"]) == 0
    err = capsys.readouterr().err
    assert f"warning: other accounts may write {folder}: S-1-5-11 (Authenticated Users)" in err
    assert "add a token of their own" in err
    if sys.platform == "win32":
        assert f'icacls "{folder}" /inheritance:r /grant:r "*{ME}:(OI)(CI)F"' in err and "/remove:g *S-1-5-11" in err
    else:
        assert f'chmod 700 "{folder}"' in err


def test_m1_who_may_write_reads_the_folders_acl():
    sddl = (
        f"O:{ME}G:S-1-5-21-1-2-3-513D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{ME})(A;OICIIO;GA;;;CO)"
        "(A;OICI;0x1301bf;;;AU)(A;OICI;0x1200a9;;;BU)(D;OICI;FA;;;S-1-5-21-1-2-3-1500)(A;;FR;;;S-1-5-21-1-2-3-1600)"
    )
    # Authenticated Users may modify; Users may only read; the deny and the read-only grant never count
    assert private.writers(sddl, ME) == ["AU (Authenticated Users)"]
    assert private.writers(f"O:S-1-5-21-9G:SYD:P(A;OICI;FA;;;{ME})", ME) == ["S-1-5-21-9, its owner"]
    assert private.writers(f"O:{ME}G:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{ME})", ME) == []
    assert private.writers(f"O:{ME}D:P(A;;WD;;;WD)", ME) == ["WD (Everyone)"]  # change the ACL: as good as write


def test_the_built_in_administrator_is_this_account_when_it_runs_as_that_account():
    """SDDL names the built-in Administrator account (RID 500) `LA`, never by its SID. CI runners run as that
    account, and every folder it made was reported open to `LA` (Phase 2's PR)."""
    admin = "S-1-5-21-1-2-3-500"
    descriptor = "O:BAG:S-1-5-21-1-2-3-513D:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)"
    assert private.writers(descriptor, admin) == []
    assert private.writers("O:LAD:P(A;OICI;FA;;;SY)", admin) == []
    assert private.writers(descriptor, ME) == ["LA"]  # for anyone else, it is another account
    assert private.canonical("LA", admin) == admin and private.canonical("BA", admin) == "BA"


@windows_only
def test_a_folder_restricted_here_keeps_no_entries_of_its_own_but_this_accounts_and_systems(tmp_path):
    """Where a folder inherits nothing, Windows gives it the creating token's default entries as its own (an
    elevated administrator's: Administrators, OWNER RIGHTS). `/inheritance:r` leaves those; restricting removes them
    too (CI, Phase 2's PR)."""
    folder = tmp_path / "made"
    folder.mkdir()
    own = ["*S-1-5-32-544:(OI)(CI)F", "*S-1-3-4:(OI)(CI)F", "*S-1-5-11:(OI)(CI)M"]
    subprocess.run(["icacls", str(folder), "/grant", *own], check=True, capture_output=True)
    private.restrict(folder)
    assert sorted(aces(sddl(folder, tmp_path))) == sorted([f"A;OICI;FA;;;{current_sid()}", "A;OICI;FA;;;SY"])


@windows_only
def test_m1_an_existing_folder_open_to_others_is_found_on_windows(tmp_path):
    folder = tmp_path / "open"
    private_dir(folder)
    assert private.others_who_can_write(folder) == []
    assert private.open_warning(folder, "x") is None
    subprocess.run(["icacls", str(folder), "/grant", "*S-1-5-11:(OI)(CI)M"], check=True, capture_output=True)
    assert private.others_who_can_write(folder) == ["AU (Authenticated Users)"]  # icacls /save writes the alias
    warning = private.open_warning(folder, "x")
    assert warning is not None and "/remove:g *S-1-5-11" in warning
    subprocess.run(warning.split("Restrict it: ", 1)[1], shell=True, check=True, capture_output=True)
    assert private.others_who_can_write(folder) == []  # the command it gives does fix it


def test_m1_a_folder_it_cannot_check_is_said_too(tmp_path, monkeypatch):
    def broken(path):
        raise OSError("icacls missing")

    monkeypatch.setattr(private, "others_who_can_write", broken)
    assert "can't check who may write" in (private.open_warning(tmp_path, "x") or "")


def test_l6_a_log_file_in_the_vault_is_refused_before_it_is_made(vault, tokens, capsys):
    tokens.new("t")
    log = vault / "engine.log"
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--log-file", str(log)]
    assert daemon_main(argv) == 1
    assert "is inside the vault, where git sync would commit and push it" in capsys.readouterr().err
    assert not log.exists()
    with pytest.raises(UsageError, match="inside the vault"):
        server._check_log_file(vault, Path(vault / "logs" / "engine.log"))
    server._check_log_file(vault, vault / ".praetorium" / "engine.log")  # the state folder: never committed
    server._check_log_file(vault, vault.parent / "engine.log")


# --- the rotating log ---------------------------------------------------------------------------------------------
def test_the_log_rotates_by_size_keeping_one_old_file(tmp_path):
    path = tmp_path / "logs" / "engine.log"
    log = RotatingLog(path, max_bytes=100)
    try:
        for i in range(10):
            assert log.write(f"line {i:02d} " + "x" * 30 + "\n") == 39
        log.flush()
    finally:
        log.close()
    old, new = path.with_name("engine.log.1").read_text(encoding="utf-8"), path.read_text(encoding="utf-8")
    assert len(old.encode()) <= 100 and len(new.encode()) <= 100
    assert old.splitlines()[0].startswith("line 06") and new.splitlines()[-1].startswith("line 09")
    assert log.write("after close\n") == 0  # never raises, even closed


def test_a_rotation_the_os_refuses_is_tried_again_later(tmp_path, monkeypatch):
    path = tmp_path / "engine.log"
    log = RotatingLog(path, max_bytes=100)
    monkeypatch.setattr(logfile, "RETRY_BYTES", 50)
    real = os.replace
    refused: list[str] = []

    def held(src, dst):  # Windows: a viewer holds the file without sharing it
        refused.append(str(src))
        raise PermissionError(13, "The process cannot access the file", str(src))

    try:
        log.write("a" * 90 + "\n")
        monkeypatch.setattr(logfile.os, "replace", held)
        log.write("b" * 20 + "\n")  # past 100: refused, written anyway
        assert len(refused) == 1 and "b" * 20 in path.read_text(encoding="utf-8")
        log.write("c" * 10 + "\n")  # under the new limit (112 + 50): no new try
        assert len(refused) == 1
        monkeypatch.setattr(logfile.os, "replace", real)
        log.write("d" * 60 + "\n")  # past it: rotated now
        assert path.read_text(encoding="utf-8") == "d" * 60 + "\n"
        assert "c" * 10 in path.with_name("engine.log.1").read_text(encoding="utf-8")
    finally:
        log.close()


def test_a_write_that_fails_is_dropped_and_the_next_one_works(tmp_path, monkeypatch):
    path = tmp_path / "engine.log"
    log = RotatingLog(path)
    try:
        log._file.close()  # as if a rotation couldn't reopen the file: the next write opens it again
        assert log.write("reopened\n") == 9

        def full(text):
            raise OSError(28, "No space left on device")

        monkeypatch.setattr(log._file, "write", full)
        assert log.write("lost\n") == 0
        monkeypatch.undo()
        assert log.write("kept\n") == 5
    finally:
        log.close()
    assert path.read_text(encoding="utf-8") == "reopened\nkept\n"


def test_serve_writes_everything_it_says_to_the_log_file(vault, tokens, tmp_path, capsys):
    tokens.new("t")
    log = tmp_path / "logs" / "engine.log"
    state = vault / ".praetorium"

    def ask_to_stop() -> None:
        deadline = time.monotonic() + 10
        while not (state / "engine.json").exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        (state / "stop").write_text('{"user": "owner"}', encoding="utf-8")

    asker = threading.Thread(target=ask_to_stop)
    asker.start()
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--port", "0", "--log-file", str(log)]
    assert daemon_main(argv) == 0
    asker.join(10)
    assert sys.stderr is not None and not isinstance(sys.stderr, RotatingLog)  # put back
    text = log.read_text(encoding="utf-8")
    assert f"serving {vault} on http://127.0.0.1:" in text and "stop requested by owner" in text
    assert "praetoriumd: stopping" in text
    assert capsys.readouterr().err == ""  # nothing on the console
    if sys.platform != "win32":
        assert stat.S_IMODE(log.parent.stat().st_mode) == 0o700

    argv[argv.index(str(vault))] = str(tmp_path / "nowhere")  # an error at start goes to the log too
    assert daemon_main(argv) == 1
    assert "error: Vault folder not found" in log.read_text(encoding="utf-8")
    assert capsys.readouterr().err == ""


def test_a_log_file_that_cannot_be_written_is_said_on_the_console(vault, tokens, tmp_path, capsys):
    tokens.new("t")
    folder = tmp_path / "a-folder"
    folder.mkdir()
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--log-file", str(folder)]
    assert daemon_main(argv) == 1
    assert "error: can't write the log file" in capsys.readouterr().err


def test_whoami_gives_the_accounts_name_and_sid(monkeypatch):
    line = '"desk-pc\\owner","S-1-5-21-9-8-7-1001"\n'
    monkeypatch.setattr(
        private.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=line, stderr="")
    )
    assert (private.current_account(), private.current_sid()) == ("desk-pc\\owner", "S-1-5-21-9-8-7-1001")
