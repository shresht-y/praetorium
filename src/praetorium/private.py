"""Folders only their owner can open (Task 2h). Standard library only.

`private_dir(path)` makes a folder (and any missing parents) and restricts the folder itself to the account
running `praetoriumd`:
- POSIX: mode 0o700;
- Windows, where modes don't apply: an ACL with inheritance removed, granting full control to this account and
  to SYSTEM only (`icacls`, by SID, so it works whatever the language of Windows). Files made inside inherit it.

Only a folder made here is changed, never one that already exists (a home folder, say), as on POSIX before.
The folder is made under a temporary name, restricted, then renamed into place, so a restriction that fails leaves
nothing behind for a later run to mistake for a private folder (audit 2h M1).

`open_warning(path, what)` checks a folder that already exists: a warning naming the other accounts that can write
it, and the command that restricts it, or None. Nothing changes an existing folder by itself.
"""

from __future__ import annotations

import functools
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SYSTEM_SID = "S-1-5-18"
ADMINISTRATORS_SID = "S-1-5-32-544"
# SDDL's names for accounts that may write anything of yours anyway: SYSTEM, Administrators, and the two that stand
# for a file's own owner (CREATOR OWNER, OWNER RIGHTS)
TRUSTED = {"SY", "BA", "CO", "OW", SYSTEM_SID, ADMINISTRATORS_SID, "S-1-3-0", "S-1-3-4"}
ALIASES = {  # SDDL alias: (SID, name), for the ones a profile or a drive's root commonly grants
    "AU": ("S-1-5-11", "Authenticated Users"),
    "BU": ("S-1-5-32-545", "Users"),
    "WD": ("S-1-1-0", "Everyone"),
    "IU": ("S-1-5-4", "INTERACTIVE"),
    "AN": ("S-1-5-7", "ANONYMOUS LOGON"),
    "BG": ("S-1-5-32-546", "Guests"),
    "PU": ("S-1-5-32-547", "Power Users"),
}
WELL_KNOWN = {  # SDDL alias: SID, for the aliases a new folder's own entries may use (to remove them by SID)
    "SY": SYSTEM_SID,
    "BA": ADMINISTRATORS_SID,
    "CO": "S-1-3-0",
    "OW": "S-1-3-4",
    **{alias: sid for alias, (sid, _) in ALIASES.items()},
}
RIGHTS = {  # SDDL's two-letter rights, as access masks
    "GA": 0x10000000, "GR": 0x80000000, "GW": 0x40000000, "GX": 0x20000000,
    "RC": 0x20000, "SD": 0x10000, "WD": 0x40000, "WO": 0x80000,
    "CC": 0x1, "DC": 0x2, "LC": 0x4, "SW": 0x8, "RP": 0x10, "WP": 0x20, "DT": 0x40, "LO": 0x80, "CR": 0x100,
    "FA": 0x1F01FF, "FR": 0x120089, "FW": 0x120116, "FX": 0x1200A0,
}  # fmt: skip
# what lets an account change a folder's files: add, append, delete a child, delete, change the ACL or the owner,
# generic write or all
WRITE = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000


def _system32(name: str) -> str:
    return str(Path(os.environ.get("SYSTEMROOT", r"C:\Windows")) / "System32" / name)


@functools.cache
def _whoami() -> tuple[str, str]:
    """This process's account as `whoami /user` gives it: (`COMPUTER\\name`, `S-1-5-21-…`)."""
    done = subprocess.run(  # noqa: S603 - a fixed Windows program and arguments; no shell
        [_system32("whoami.exe"), "/user", "/fo", "csv", "/nh"],
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    name, _, sid = done.stdout.strip().rpartition(",")
    sid, name = sid.strip().strip('"'), name.strip().strip('"')
    if not sid.startswith("S-1-"):
        raise OSError(f"Couldn't read this account's SID from whoami: {done.stdout.strip()!r}")
    return name, sid


def current_sid() -> str:
    """This process's account SID (`S-1-5-21-…`), from `whoami /user`."""
    return _whoami()[1]


def current_account() -> str:
    """This process's account name, `COMPUTER\\name` (or `DOMAIN\\name`), from `whoami /user`. Unlike
    `%USERDOMAIN%`, which an SSH session sets to the workgroup's name, it names the account itself (2h audit fixes,
    found on the hub)."""
    return _whoami()[0]


def owner_only(path: Path) -> None:
    """Windows: restrict `path` to this account and SYSTEM, removing what it inherits."""
    grant = "(OI)(CI)F"
    done = subprocess.run(  # noqa: S603 - a fixed Windows program and arguments; no shell
        [
            _system32("icacls.exe"),
            str(path),
            "/inheritance:r",
            "/grant:r",
            f"*{current_sid()}:{grant}",
            f"*{SYSTEM_SID}:{grant}",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if done.returncode != 0:
        raise OSError(f"Couldn't make {path} owner-only (icacls): {(done.stdout + done.stderr).strip()}")
    # `/inheritance:r` drops inherited entries only. A folder made where nothing is inherited gets the token's
    # default entries as its own instead (an elevated administrator's: Administrators, OWNER RIGHTS), which
    # `/grant:r` leaves in place; remove them too, so the folder is this account's and SYSTEM's alone (CI, Phase 2's
    # PR)
    me = current_sid()
    others = sorted(
        {WELL_KNOWN.get(sid, sid) for sid in _granted(_sddl(path)) if canonical(sid, me) not in (me, "SY", SYSTEM_SID)}
    )
    named = [f"*{sid}" for sid in others if sid.startswith("S-1-")]
    if named:
        done = subprocess.run(  # noqa: S603 - a fixed Windows program and arguments; no shell
            [_system32("icacls.exe"), str(path), "/remove:g", *named],
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        if done.returncode != 0:
            raise OSError(f"Couldn't make {path} owner-only (icacls): {(done.stdout + done.stderr).strip()}")


def canonical(sid: str, me: str) -> str:
    """An SDDL account as `me` when it is this account under another name: SDDL writes the built-in Administrator
    account (RID 500, as on CI runners) as `LA`, never by its SID (CI, Phase 2's PR)."""
    return me if sid == "LA" and me.endswith("-500") else sid


def _granted(sddl: str) -> list[str]:
    """The accounts the DACL's allow entries name."""
    dacl = re.search(r"D:[A-Z]*((?:\([^)]*\))*)", sddl)
    entries = [ace.split(";") for ace in re.findall(r"\(([^)]*)\)", dacl.group(1) if dacl else "")]
    return [parts[5] for parts in entries if len(parts) >= 6 and parts[0] in ("A", "OA")]


def restrict(path: Path) -> None:
    """This account (and SYSTEM, on Windows) only."""
    if sys.platform == "win32":
        owner_only(path)
    else:
        os.chmod(path, 0o700)


def private_dir(path: Path) -> None:
    """Make `path` (and missing parents), owner-only. Raises OSError if it can't be restricted, and then leaves no
    folder at `path`; FileExistsError if `path` exists by the time it is ready."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    tmp.mkdir()
    try:
        restrict(tmp)
        tmp.rename(path)  # the same folder, so it keeps the restricted ACL; refused if `path` exists meanwhile
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


def _sddl(path: Path) -> str:
    """The folder's security descriptor as SDDL (`icacls /save`, which writes it to a file in UTF-16)."""
    fd, saved = tempfile.mkstemp(prefix="praetoriumd-acl-", suffix=".txt")
    os.close(fd)
    try:
        done = subprocess.run(  # noqa: S603 - a fixed Windows program and arguments; no shell
            [_system32("icacls.exe"), str(path), "/save", saved],
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        if done.returncode != 0:
            raise OSError(f"Couldn't read the ACL of {path} (icacls): {(done.stdout + done.stderr).strip()}")
        lines = Path(saved).read_bytes().decode("utf-16-le").lstrip("\ufeff").splitlines()  # no BOM, usually
    finally:
        os.unlink(saved)
    return lines[1].strip() if len(lines) > 1 else ""


def _mask(rights: str) -> int:
    if rights.lower().startswith("0x"):
        return int(rights, 16)
    return sum(RIGHTS.get(rights[i : i + 2], 0) for i in range(0, len(rights), 2))


def _name(sid: str) -> str:
    return f"{sid} ({ALIASES[sid][1]})" if sid in ALIASES else sid


def writers(sddl: str, me: str) -> list[str]:
    """Who, besides `me` and the trusted accounts, may write the folder this SDDL describes: an allow entry with a
    write right, or an owner other than them. Deny entries take rights away, so they never count."""
    found: list[str] = []
    owner = re.match(r"O:(.*?)(?:G:|D:|S:|$)", sddl)
    if owner and owner.group(1) and owner.group(1) not in TRUSTED and canonical(owner.group(1), me) != me:
        found.append(f"{_name(owner.group(1))}, its owner")
    dacl = re.search(r"D:[A-Z]*((?:\([^)]*\))*)", sddl)
    for ace in re.findall(r"\(([^)]*)\)", dacl.group(1) if dacl else ""):
        parts = ace.split(";")
        if len(parts) < 6 or parts[0] not in ("A", "OA"):
            continue
        sid = parts[5]
        if sid in TRUSTED or canonical(sid, me) == me or not _mask(parts[2]) & WRITE:
            continue
        if _name(sid) not in found:
            found.append(_name(sid))
    return found


def others_who_can_write(path: Path) -> list[str]:
    """The accounts besides this one (and SYSTEM and Administrators) that may write `path`. Raises OSError if it
    can't tell."""
    if sys.platform == "win32":
        return writers(_sddl(path), current_sid())
    st = path.stat()
    found = []
    if st.st_uid != os.getuid():
        found.append(f"uid {st.st_uid}, its owner")
    if st.st_mode & 0o022:
        found.append(f"group or others (mode {oct(st.st_mode & 0o777)})")
    return found


def fix_command(path: Path, others: list[str]) -> str:
    if sys.platform != "win32":
        return f'chmod 700 "{path}"'
    removes = []
    for who in others:
        sid = who.split(" ", 1)[0].rstrip(",")
        sid = ALIASES[sid][0] if sid in ALIASES else sid
        if sid.startswith("S-1-"):
            removes.append(f"*{sid}")
    remove = f" /remove:g {' '.join(removes)}" if removes else ""
    grant = "(OI)(CI)F"
    return f'icacls "{path}" /inheritance:r /grant:r "*{current_sid()}:{grant}" "*{SYSTEM_SID}:{grant}"{remove}'


def open_warning(path: Path, what: str) -> str | None:
    """A warning if accounts other than this one may write the existing folder `path`, else None. `what` says what
    such an account could do there."""
    try:
        others = others_who_can_write(path)
    except (OSError, subprocess.SubprocessError) as exc:
        return f"warning: can't check who may write {path} ({exc}). Only your account should: {what}."
    if not others:
        return None
    return (
        f"warning: other accounts may write {path}: {'; '.join(others)}. Only your account should: {what}. "
        f"Restrict it: {fix_command(path, others)}"
    )
