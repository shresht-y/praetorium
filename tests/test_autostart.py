"""`praetoriumd autostart` (Task 2h increment 5): the Task Scheduler XML and the schtasks calls, with a fake schtasks.
A real registration was checked on a desktop (local/task2h/); the hub's comes at the live check."""

import subprocess
import sys
import types
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

import pytest

from praetorium import autostart
from praetorium.errors import UsageError
from praetorium.server import main as daemon_main

Q = {"t": autostart.NS}
NOW = datetime(2026, 12, 5, 13, 30, 15, 123456)


def parse(xml: str) -> ET.Element:
    assert xml.startswith('<?xml version="1.0" encoding="UTF-16"?>\n')
    return ET.fromstring(xml.split("?>", 1)[1].strip())


def text(root: ET.Element, path: str) -> str:
    return root.findtext(path, namespaces=Q) or ""


def test_the_task_starts_at_boot_with_a_watchdog_and_no_time_limit(tmp_path):
    args = ["-m", "praetorium.server", "serve", "--vault", str(tmp_path / "My Vault")]
    root = parse(autostart.task_xml("C:\\py\\python.exe", args, tmp_path, "DESK\\owner", now=NOW))
    assert root.find("t:Triggers/t:BootTrigger", Q) is not None and root.find("t:Triggers/t:LogonTrigger", Q) is None
    assert text(root, "t:Triggers/t:TimeTrigger/t:Repetition/t:Interval") == "PT5M"
    assert text(root, "t:Triggers/t:TimeTrigger/t:StartBoundary") == "2026-12-05T13:30:15"
    assert text(root, "t:Principals/t:Principal/t:UserId") == "DESK\\owner"
    assert text(root, "t:Principals/t:Principal/t:LogonType") == "Password"
    assert text(root, "t:Principals/t:Principal/t:RunLevel") == "LeastPrivilege"
    settings = {el.tag.split("}")[1]: el.text for el in root.find("t:Settings", Q)}
    assert settings["MultipleInstancesPolicy"] == "IgnoreNew"  # the watchdog never starts a second engine
    assert settings["ExecutionTimeLimit"] == "PT0S" and settings["Priority"] == "5"
    assert settings["DisallowStartIfOnBatteries"] == settings["StopIfGoingOnBatteries"] == "false"
    assert text(root, "t:Settings/t:RestartOnFailure/t:Count") == "3"
    assert text(root, "t:Actions/t:Exec/t:Command") == "C:\\py\\python.exe"
    assert text(root, "t:Actions/t:Exec/t:Arguments") == subprocess.list2cmdline(args)
    assert '"' + str(tmp_path / "My Vault") + '"' in text(root, "t:Actions/t:Exec/t:Arguments")
    assert text(root, "t:Actions/t:Exec/t:WorkingDirectory") == str(tmp_path)


def test_an_interactive_task_starts_at_sign_in_and_the_watchdog_interval_is_set(tmp_path):
    xml = autostart.task_xml("py", [], tmp_path, "DESK\\owner", logon="interactive", watchdog_minutes=1, now=NOW)
    root = parse(xml)
    assert root.find("t:Triggers/t:BootTrigger", Q) is None
    assert text(root, "t:Triggers/t:LogonTrigger/t:UserId") == "DESK\\owner"
    assert text(root, "t:Principals/t:Principal/t:LogonType") == "InteractiveToken"
    assert text(root, "t:Triggers/t:TimeTrigger/t:Repetition/t:Interval") == "PT1M"
    with pytest.raises(UsageError, match="--logon takes password or interactive"):
        autostart.task_xml("py", [], tmp_path, "u", logon="s4u")


def test_the_serve_arguments_are_absolute_and_pass_sync_only_with_git_sync(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    argv = autostart.serve_arguments(Path("tokens"), Path("vault"), ["100.64.0.1"], 7341, Path("e.log"))
    assert argv[:4] == ["-m", "praetorium.server", "--token-file", str(tmp_path / "tokens")]
    assert argv[4:] == [
        "serve",
        "--vault",
        str(tmp_path / "vault"),
        "--port",
        "7341",
        "--log-file",
        str(tmp_path / "e.log"),
        "--listen",
        "100.64.0.1",
    ]
    synced = autostart.serve_arguments(
        Path("t"), Path("v"), [], 1, Path("l"), quiet=True, git_sync=True, pull_every=60, commit_every=300.5
    )
    assert synced[-6:] == ["--quiet", "--git-sync", "--pull-every", "60", "--commit-every", "300.5"]
    plain = autostart.serve_arguments(Path("t"), Path("v"), [], 1, Path("l"), pull_every=60, commit_every=300)
    assert "--pull-every" not in plain


def test_the_vault_is_found_again_in_a_registered_command_line():
    line = subprocess.list2cmdline(["-m", "x", "serve", "--vault", "C:\\My Vaults\\Dev Vault", "--port", "7341"])
    assert autostart.vault_of(line) == Path("C:\\My Vaults\\Dev Vault")
    assert autostart.vault_of("-m x serve") is None


class FakeSchtasks:
    def __init__(self, codes: dict[str, int] | None = None, stdout: str = ""):
        self.calls: list[tuple[list[str], dict]] = []
        self.xml: list[str] = []
        self.codes = codes or {}
        self.stdout = stdout

    def __call__(self, argv, **kw):
        self.calls.append((argv, kw))
        if "/XML" in argv and argv[1] == "/Create":
            self.xml.append(Path(argv[argv.index("/XML") + 1]).read_text(encoding="utf-16"))
        return subprocess.CompletedProcess(argv, self.codes.get(argv[1], 0), self.stdout, "")


def test_install_with_a_password_lets_schtasks_ask_for_it_on_the_console(tmp_path):
    fake = FakeSchtasks()
    autostart.install("<task/>\n", "DESK\\owner", run=fake)
    argv, kw = fake.calls[0]
    assert argv[0].lower().endswith("schtasks.exe") and argv[1:4] == ["/Create", "/TN", "Praetorium"]
    assert argv[-5:] == ["/F", "/RU", "DESK\\owner", "/RP", "*"]
    assert "capture_output" not in kw  # the prompt and the answer stay between schtasks and the person
    assert fake.xml == ["<task/>\n"] and not Path(argv[argv.index("/XML") + 1]).exists()  # written, then removed
    interactive = FakeSchtasks()
    autostart.install("<task/>", "DESK\\owner", logon="interactive", name="Other", run=interactive)
    argv, kw = interactive.calls[0]
    assert argv[3] == "Other" and "/RU" not in argv and kw["capture_output"] is True


def test_a_refused_registration_says_why(tmp_path):
    failing = FakeSchtasks({"/Create": 1}, stdout="ERROR: The user name or password is incorrect.")
    with pytest.raises(UsageError, match=r"password is incorrect..*elevated"):
        autostart.install("<task/>", "DESK\\owner", logon="interactive", run=failing)


def test_status_reads_the_registered_task_back(tmp_path):
    args = ["-m", "praetorium.server", "serve", "--vault", str(tmp_path)]
    xml = autostart.task_xml("C:\\py\\python.exe", args, tmp_path, "DESK\\owner", now=NOW)
    task = autostart.registered(run=FakeSchtasks(stdout=xml))
    assert task == {
        "command": "C:\\py\\python.exe",
        "arguments": subprocess.list2cmdline(args),
        "user": "DESK\\owner",
        "logon": "Password",
        "triggers": ["BootTrigger", "TimeTrigger"],
        "watchdog": "PT5M",
        "enabled": True,
    }
    assert autostart.registered(run=FakeSchtasks({"/Query": 1})) is None
    assert autostart.remove(run=FakeSchtasks()) is True and autostart.remove(run=FakeSchtasks({"/Delete": 1})) is False
    assert autostart.start(run=FakeSchtasks()) is True


def test_autostart_is_windows_only(monkeypatch):
    monkeypatch.setattr(autostart, "sys", types.SimpleNamespace(platform="linux"))
    with pytest.raises(UsageError, match="launchd or systemd"):
        autostart.windows_only()


def test_the_default_account_and_log(monkeypatch, tmp_path):
    def no_whoami() -> str:
        raise OSError("whoami failed")

    monkeypatch.setattr(autostart.private, "current_account", lambda: "desk-pc\\owner")
    if sys.platform == "win32":  # whoami's name, not %USERDOMAIN% (WORKGROUP in an SSH session, as on the hub)
        monkeypatch.setenv("USERDOMAIN", "WORKGROUP")
        assert autostart.default_user() == "desk-pc\\owner"
    monkeypatch.setattr(autostart.private, "current_account", no_whoami)  # then the environment
    monkeypatch.setenv("USERNAME", "owner")
    monkeypatch.setenv("USERDOMAIN", "DESK")
    assert autostart.default_user() == "DESK\\owner"
    monkeypatch.delenv("USERDOMAIN")
    assert autostart.default_user() == "owner"
    monkeypatch.delenv("USERNAME")
    with pytest.raises(UsageError, match="--user"):
        autostart.default_user()
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    assert autostart.default_log() == tmp_path / "praetorium" / "engine.log"


# --- the command ----------------------------------------------------------------------------------------------------
@pytest.fixture
def schtasks(monkeypatch):
    fake = FakeSchtasks()
    monkeypatch.setattr(autostart, "windows_only", lambda: None)
    monkeypatch.setattr(autostart, "runner", fake)
    return fake


def test_autostart_install_checks_like_serve_then_registers_and_starts(vault, tokens, tmp_path, schtasks, capsys):
    tokens.new("t")
    base = ["--token-file", str(tokens.path), "autostart", "install", "--vault", str(vault), "--user", "DESK\\owner"]
    log = tmp_path / "logs" / "engine.log"
    assert daemon_main([*base, "--listen", "100.64.0.1", "--log-file", str(log)]) == 0
    assert [argv[1] for argv, _ in schtasks.calls] == ["/Create", "/Run"]
    root = parse(schtasks.xml[0])
    arguments = text(root, "t:Actions/t:Exec/t:Arguments")
    assert f"--vault {vault}" in arguments or f'--vault "{vault}"' in arguments
    assert "--listen 100.64.0.1" in arguments and str(log) in arguments and str(tokens.path) in arguments
    out = capsys.readouterr().out
    assert "schtasks asks for DESK\\owner's Windows password next" in out and "Started it now." in out
    assert f"praetoriumd stop --vault {vault}" in out and "schtasks /Change /TN Praetorium /DISABLE" in out

    schtasks.calls.clear()
    assert daemon_main([*base, "--logon", "interactive", "--no-start", "--watchdog", "1"]) == 0
    assert [argv[1] for argv, _ in schtasks.calls] == ["/Create"]
    assert "when DESK\\owner signs in" in capsys.readouterr().out

    schtasks.calls.clear()
    for bad, said in (
        (["--watchdog", "0"], "--watchdog takes 1 to 60"),
        (["--listen", "192.168.1.5"], "Refusing to listen"),
        (["--git-sync"], "--git-sync: "),  # the fixture vault isn't a repository
    ):
        assert daemon_main([*base, *bad]) == 1
        assert said in capsys.readouterr().err
    assert schtasks.calls == []  # nothing registered for a command serve would refuse


def test_autostart_status_and_remove(vault, tmp_path, schtasks, capsys):
    args = ["-m", "praetorium.server", "serve", "--vault", str(vault)]
    schtasks.stdout = autostart.task_xml("C:\\py\\python.exe", args, vault, "DESK\\owner", now=NOW)
    assert daemon_main(["autostart", "status"]) == 0
    out = capsys.readouterr().out
    assert "task Praetorium: enabled, runs as DESK\\owner (Password)" in out
    assert "triggers: BootTrigger, TimeTrigger; watchdog every PT5M" in out
    assert f"engine: not running for {vault}" in out
    schtasks.codes = {"/Query": 1, "/Delete": 1}
    assert daemon_main(["autostart", "status"]) == 0 and "No task named Praetorium." in capsys.readouterr().out
    assert daemon_main(["autostart", "remove"]) == 0 and "No task named Praetorium." in capsys.readouterr().out
    schtasks.codes = {}
    assert daemon_main(["autostart", "remove", "--name", "Other"]) == 0
    assert "Removed the task Other" in capsys.readouterr().out


def test_autostart_status_names_the_engine_serving_the_vault(vault, tokens, schtasks, capsys):
    from praetorium.server import Daemon

    tokens.new("t")
    args = ["-m", "praetorium.server", "serve", "--vault", str(vault)]
    schtasks.stdout = autostart.task_xml("py", args, vault, "DESK\\owner", now=NOW)
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True) as d:
        assert daemon_main(["autostart", "status"]) == 0
        assert f"engine: serving {vault} (pid " in capsys.readouterr().out and d.urls[0]


def test_f2_status_names_this_account_where_schtasks_stored_its_sid(vault, schtasks, capsys, monkeypatch):
    """`schtasks` stores the account as a SID, so status printed `runs as S-1-5-21-…` (Task 2h live check, F2)."""
    me, other = "S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002"
    monkeypatch.setenv("USERDOMAIN", "WORKGROUP")  # an SSH session's: not the account's (found on the hub)
    monkeypatch.setattr(autostart.private, "current_account", lambda: "DESK\\owner")
    monkeypatch.setattr(autostart.private, "current_sid", lambda: me)
    args = ["-m", "praetorium.server", "serve", "--vault", str(vault)]
    for user, shown in ((me, "DESK\\owner"), (other, other), ("DESK\\owner", "DESK\\owner")):
        schtasks.stdout = autostart.task_xml("py", args, vault, user, now=NOW)
        assert daemon_main(["autostart", "status"]) == 0
        assert f"runs as {shown} (Password)" in capsys.readouterr().out

    def no_whoami() -> str:
        raise OSError("whoami failed")

    monkeypatch.setattr(autostart.private, "current_sid", no_whoami)
    assert autostart.account_name(me) == me  # can't tell: shown as stored


# --- audit 2h -----------------------------------------------------------------------------------------------------
def test_l8_the_tasks_own_uri_is_the_name_it_is_registered_under(vault, tokens, schtasks):
    tokens.new("t")
    argv = ["--token-file", str(tokens.path), "autostart", "install", "--vault", str(vault), "--user", "DESK\\owner"]
    assert daemon_main([*argv, "--name", "Other", "--no-start"]) == 0
    assert text(parse(schtasks.xml[0]), "t:RegistrationInfo/t:URI") == "\\Other"
    assert text(parse(autostart.task_xml("py", [], vault, "u", now=NOW)), "t:RegistrationInfo/t:URI") == "\\Praetorium"


def test_l8_a_python_in_uvs_cache_is_warned_about(vault, tokens, schtasks, capsys, monkeypatch):
    assert autostart.cached_python(r"C:\Users\o\AppData\Local\uv\cache\archive-v0\abc\Scripts\python.exe")
    assert not autostart.cached_python(r"C:\Users\o\AppData\Roaming\uv\tools\praetorium\Scripts\python.exe")
    tokens.new("t")
    monkeypatch.setattr(autostart.sys, "executable", r"C:\Users\o\AppData\Local\uv\cache\archive-v0\x\python.exe")
    monkeypatch.setattr("praetorium.server.sys.executable", autostart.sys.executable)
    argv = ["--token-file", str(tokens.path), "autostart", "install", "--vault", str(vault), "--user", "DESK\\owner"]
    assert daemon_main([*argv, "--no-start", "--logon", "interactive"]) == 0
    assert "is in uv's cache, which `uv cache clean` deletes" in capsys.readouterr().out


def test_l9_schtasks_output_is_read_in_the_oem_code_page(vault, schtasks):
    """`schtasks` writes its XML in the console's OEM code page when piped: `é` comes back as one byte, 0x82 in
    cp437, which the ANSI code page (Python's default) can't decode. Checked on a real task on a desktop."""
    schtasks.stdout = autostart.task_xml("py", ["--vault", r"C:\Users\José\vault"], vault, "u", now=NOW)
    task = autostart.registered()
    assert task is not None and autostart.vault_of(task["arguments"]) == Path(r"C:\Users\José\vault")
    _, kw = schtasks.calls[-1]
    assert kw["encoding"] == autostart.oem_encoding() and kw["errors"] == "replace" and "text" not in kw
    if sys.platform == "win32":
        assert autostart.oem_encoding().startswith("cp")
    assert "é".encode("cp437") == b"\x82"


def test_install_says_to_change_the_task_from_an_elevated_prompt_when_it_was_made_from_one(
    vault, tokens, schtasks, capsys, monkeypatch
):
    """An ordinary prompt can't disable a task registered from an elevated one: `schtasks /Change` gets "access is
    denied" (2h audit L9, checked on the hub)."""
    from praetorium import server

    tokens.new("t")
    argv = ["--token-file", str(tokens.path), "autostart", "install", "--vault", str(vault), "--user", "u"]
    for elevated in (True, False):
        monkeypatch.setattr(server, "_elevated", lambda elevated=elevated: elevated)
        assert daemon_main([*argv, "--no-start", "--logon", "interactive"]) == 0
        said = "Change or remove the task from an elevated prompt" in capsys.readouterr().out
        assert said is elevated
