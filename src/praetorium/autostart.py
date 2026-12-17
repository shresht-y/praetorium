"""`praetoriumd autostart`: run the engine at boot with Windows Task Scheduler (Task 2h). Standard library only.

A Windows service would need pywin32 or a wrapper program; a scheduled task needs neither. `install` writes the
task as XML and registers it with `schtasks`:
- **Triggers:** at boot (or, with `--logon interactive`, at your sign-in), plus a watchdog every
  `--watchdog` minutes (default 5). Task Scheduler's "restart on failure" ignores an engine that exits with an
  error (increment 1, F4), so the watchdog is what brings a stopped or crashed engine back. It starts nothing while
  the engine runs (`IgnoreNew`).
- **Settings:** no time limit (the default kills a task after 72 hours), runs on battery, normal priority.
- **The account:** yours (or `--user`). `--logon password`, the default, runs it whether or not you are signed in,
  with your Windows password stored by Task Scheduler: `schtasks` asks for it, and Praetorium never sees it. Git
  and its credentials then work as they do for you. `--logon interactive` needs no password but runs only while
  you are signed in.
- **The action:** this Python, `-m praetorium.server`, with absolute paths for the token file, the vault and the
  log (`--log-file`, default `%LOCALAPPDATA%\\praetorium\\engine.log`), since a task's working folder is
  `C:\\Windows\\system32` (increment 1, F5).

Stopping: `praetoriumd stop` is the clean stop; the task's own End kills the engine outright. While the task is
enabled, the watchdog starts the engine again within `--watchdog` minutes, so to keep it stopped, disable the task
first (`schtasks /Change /TN Praetorium /DISABLE`) or remove it.
"""

from __future__ import annotations

import itertools
import os
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from praetorium import private
from praetorium.errors import UsageError

TASK_NAME = "Praetorium"
WATCHDOG_MIN = 5
NS = "http://schemas.microsoft.com/windows/2004/02/mit/task"
LOGONS = {"password": "Password", "interactive": "InteractiveToken"}

Run = Callable[..., "subprocess.CompletedProcess[str]"]
runner: Run = subprocess.run  # how schtasks is run; tests put a fake here


def default_log() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(base) / "praetorium" / "engine.log"


def default_user() -> str:
    """This account, as `schtasks /RU` takes it: from `whoami` on Windows (an SSH session's `%USERDOMAIN%` is the
    workgroup, not the computer), else from the environment."""
    if sys.platform == "win32":
        try:
            return private.current_account()
        except (OSError, subprocess.SubprocessError):
            pass
    user = os.environ.get("USERNAME") or ""
    domain = os.environ.get("USERDOMAIN") or ""
    if not user:
        raise UsageError("Can't tell which account to run the task as. Pass --user DOMAIN\\NAME.")
    return f"{domain}\\{user}" if domain else user


def serve_arguments(
    token_file: Path,
    vault: Path,
    listen: list[str],
    port: int,
    log_file: Path,
    *,
    quiet: bool = False,
    git_sync: bool = False,
    pull_every: float | None = None,
    commit_every: float | None = None,
    links: list[str] | None = None,
) -> list[str]:
    """The arguments after the interpreter: `-m praetorium.server --token-file … serve …`, every path absolute."""
    argv = ["-m", "praetorium.server", "--token-file", str(token_file.resolve()), "serve"]
    argv += ["--vault", str(vault.resolve()), "--port", str(port), "--log-file", str(log_file.resolve())]
    for spec in listen:
        argv += ["--listen", spec]
    if quiet:
        argv.append("--quiet")
    if git_sync:
        argv.append("--git-sync")
        if pull_every is not None:
            argv += ["--pull-every", f"{pull_every:g}"]
        if commit_every is not None:
            argv += ["--commit-every", f"{commit_every:g}"]
    for spec in links or []:
        argv += ["--link", spec]
    return argv


def _sub(parent: ET.Element, tag: str, text: str | None = None, **attrs: str) -> ET.Element:
    el = ET.SubElement(parent, f"{{{NS}}}{tag}", attrs)
    if text is not None:
        el.text = text
    return el


def task_xml(
    command: str,
    arguments: list[str],
    workdir: Path,
    user: str,
    *,
    logon: str = "password",
    watchdog_minutes: int = WATCHDOG_MIN,
    now: datetime | None = None,
    name: str = TASK_NAME,
) -> str:
    """The task, as the XML `schtasks /Create /XML` takes."""
    if logon not in LOGONS:
        raise UsageError(f"--logon takes {' or '.join(LOGONS)}.")
    ET.register_namespace("", NS)
    task = ET.Element(f"{{{NS}}}Task", {"version": "1.2"})
    info = _sub(task, "RegistrationInfo")
    _sub(info, "Description", "Praetorium's engine (praetoriumd). Registered by `praetoriumd autostart install`.")
    _sub(info, "URI", f"\\{name}")  # the name it is registered under (audit 2h L8)
    triggers = _sub(task, "Triggers")
    if logon == "password":
        boot = _sub(triggers, "BootTrigger")
        _sub(boot, "Enabled", "true")
    else:
        signin = _sub(triggers, "LogonTrigger")
        _sub(signin, "Enabled", "true")
        _sub(signin, "UserId", user)
    watchdog = _sub(triggers, "TimeTrigger")
    repetition = _sub(watchdog, "Repetition")
    _sub(repetition, "Interval", f"PT{watchdog_minutes}M")
    _sub(repetition, "StopAtDurationEnd", "false")
    start = (now or datetime.now()).replace(microsecond=0)
    _sub(watchdog, "StartBoundary", start.isoformat())
    _sub(watchdog, "Enabled", "true")
    principal = _sub(_sub(task, "Principals"), "Principal", id="Author")
    _sub(principal, "UserId", user)
    _sub(principal, "LogonType", LOGONS[logon])
    _sub(principal, "RunLevel", "LeastPrivilege")
    settings = _sub(task, "Settings")
    for tag, value in (
        ("MultipleInstancesPolicy", "IgnoreNew"),  # the watchdog starts nothing while the engine runs
        ("DisallowStartIfOnBatteries", "false"),
        ("StopIfGoingOnBatteries", "false"),
        ("AllowHardTerminate", "true"),
        ("StartWhenAvailable", "true"),
        ("RunOnlyIfNetworkAvailable", "false"),
    ):
        _sub(settings, tag, value)
    idle = _sub(settings, "IdleSettings")
    _sub(idle, "StopOnIdleEnd", "false")
    _sub(idle, "RestartOnIdle", "false")
    for tag, value in (
        ("AllowStartOnDemand", "true"),
        ("Enabled", "true"),
        ("Hidden", "false"),
        ("RunOnlyIfIdle", "false"),
        ("WakeToRun", "false"),
        ("ExecutionTimeLimit", "PT0S"),  # no limit: the default ends a task after 72 hours
        ("Priority", "5"),  # normal; the default, 7, is below normal
    ):
        _sub(settings, tag, value)
    restart = _sub(settings, "RestartOnFailure")  # covers a launch that fails; the watchdog covers the rest
    _sub(restart, "Interval", "PT1M")
    _sub(restart, "Count", "3")
    action = _sub(_sub(task, "Actions", Context="Author"), "Exec")
    _sub(action, "Command", command)
    _sub(action, "Arguments", subprocess.list2cmdline(arguments))
    _sub(action, "WorkingDirectory", str(workdir))
    ET.indent(task)
    return '<?xml version="1.0" encoding="UTF-16"?>\n' + ET.tostring(task, encoding="unicode") + "\n"


def oem_encoding() -> str:
    """The console's OEM code page, which `schtasks` writes in when its output is piped (cp437 on a US Windows):
    a vault path with `é` in it comes back right only when read that way (audit 2h L9)."""
    if sys.platform == "win32":
        import ctypes

        return f"cp{ctypes.windll.kernel32.GetOEMCP()}"
    return "utf-8"


def _schtasks(run: Run | None, *args: str, interactive: bool = False) -> subprocess.CompletedProcess[str]:
    run = run or runner
    exe = str(Path(os.environ.get("SYSTEMROOT", r"C:\Windows")) / "System32" / "schtasks.exe")
    if interactive:  # schtasks asks for the password on this console: nothing captured, nothing seen
        return run([exe, *args], text=True, check=False)
    return run([exe, *args], capture_output=True, encoding=oem_encoding(), errors="replace", check=False)


def install(xml: str, user: str, *, logon: str = "password", name: str = TASK_NAME, run: Run | None = None) -> None:
    """Register (or replace) the task. With a password logon, `schtasks` prompts for the account's password."""
    fd, tmp = tempfile.mkstemp(prefix="praetoriumd-task-", suffix=".xml")
    try:
        with os.fdopen(fd, "w", encoding="utf-16", newline="\r\n") as f:
            f.write(xml)
        args = ["/Create", "/TN", name, "/XML", tmp, "/F"]
        if logon == "password":
            done = _schtasks(run, *args, "/RU", user, "/RP", "*", interactive=True)
        else:
            done = _schtasks(run, *args)
    finally:
        os.unlink(tmp)
    if done.returncode != 0:
        detail = ((done.stdout or "") + (done.stderr or "")).strip()
        raise UsageError(
            f"schtasks couldn't register the task{': ' + detail if detail else ''}. A wrong password is refused; "
            "an account without the right to log on as a batch job needs an elevated (administrator) prompt."
        )


def start(name: str = TASK_NAME, run: Run | None = None) -> bool:
    return _schtasks(run, "/Run", "/TN", name).returncode == 0


def remove(name: str = TASK_NAME, run: Run | None = None) -> bool:
    """Delete the task; False if there was none. A running engine keeps running: stop it with `praetoriumd stop`."""
    return _schtasks(run, "/Delete", "/TN", name, "/F").returncode == 0


def registered(name: str = TASK_NAME, run: Run | None = None) -> dict[str, Any] | None:
    """What the registered task runs: `{command, arguments, user, logon, triggers, enabled}`, or None."""
    done = _schtasks(run, "/Query", "/TN", name, "/XML")
    if done.returncode != 0:
        return None
    # the task's own XML from schtasks on this machine; ElementTree resolves no external entities, and Python's
    # expat (2.4.1+) caps entity expansion
    root = ET.fromstring(done.stdout.split("?>", 1)[-1].strip())  # noqa: S314 - local schtasks output, see above
    q = {"t": NS}

    def text(path: str) -> str:
        return (root.findtext(path, default="", namespaces=q) or "").strip()

    found = root.find("t:Triggers", q)
    triggers = [] if found is None else [el.tag.split("}")[-1] for el in found]
    return {
        "command": text("t:Actions/t:Exec/t:Command"),
        "arguments": text("t:Actions/t:Exec/t:Arguments"),
        "user": text("t:Principals/t:Principal/t:UserId"),
        "logon": text("t:Principals/t:Principal/t:LogonType"),
        "triggers": triggers,
        "watchdog": text("t:Triggers/t:TimeTrigger/t:Repetition/t:Interval"),
        "enabled": text("t:Settings/t:Enabled") != "false",
    }


def account_name(user: str) -> str:
    """The task's account as `status` shows it. `schtasks` stores the account as a SID; this account's own SID reads
    as its name (Task 2h live check, F2). Any other SID, or one that can't be checked, shows as it is."""
    if not user.startswith("S-1-"):
        return user
    try:
        if user == private.current_sid():
            return private.current_account()
    except (OSError, subprocess.SubprocessError, UsageError):
        pass
    return user


def cached_python(executable: str) -> bool:
    """Whether `executable` lives in uv's cache (a `uvx` run, say), which `uv cache clean` deletes: a task pointing
    there then fails at every start (audit 2h L8)."""
    parts = [part.lower() for part in re.split(r"[\\/]", executable)]  # a Windows path, read on any system
    return any(a == "uv" and b == "cache" for a, b in itertools.pairwise(parts))


def vault_of(arguments: str) -> Path | None:
    """The `--vault` in a registered task's arguments."""
    import shlex

    parts = shlex.split(arguments, posix=False)
    for i, part in enumerate(parts[:-1]):
        if part == "--vault":
            return Path(parts[i + 1].strip('"'))
    return None


def windows_only() -> None:
    if sys.platform != "win32":
        raise UsageError(
            "autostart registers a Windows Task Scheduler task. On macOS and Linux, run `praetoriumd serve` under "
            "launchd or systemd (KillMode=mixed; see docs/sync.md)."
        )
