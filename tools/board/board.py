"""The repository's GitHub project board, one short command per move (dev tool; wraps the gh CLI).

    python tools/board/board.py list [<status>]        # issues on the board: number, status, title
    python tools/board/board.py next                   # the earliest open "Task <phase><slice>" issue
    python tools/board/board.py move <issue> <status>  # add to the board if needed and set its column
                                                       # (In Progress sets Start the first time;
                                                       #  Done sets End and closes the issue)

Statuses: Backlog, Ready, In Progress, Live check, In Review, Done (case-insensitive).

The board is the GitHub project titled like the repository (`Praetorium`), owned by the repository's owner;
both are read from `gh`, so nothing here names an account. Needs `gh auth login --scopes project`.
Workflow: docs/engineering/workflow.md.
"""

from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import subprocess
import sys
from functools import cache

BOARD_TITLE = "Praetorium"
STATUSES = ["Backlog", "Ready", "In Progress", "Live check", "In Review", "Done"]
TASK = re.compile(r"Task (\d+)([a-z]?):")


def gh(*args: str) -> str:
    exe = shutil.which("gh") or os.path.join(
        os.environ.get("PROGRAMFILES", r"C:\Program Files"), "GitHub CLI", "gh.exe"
    )
    done = subprocess.run([exe, *args], capture_output=True, text=True, encoding="utf-8", check=False)  # noqa: S603 -- fixed gh subcommands
    if done.returncode != 0:
        sys.exit(f"gh {' '.join(args[:3])} failed: {done.stderr.strip()}")
    return done.stdout


@cache
def repo() -> tuple[str, str]:
    """(owner, owner/name) of the repository this checkout belongs to."""
    data = json.loads(gh("repo", "view", "--json", "nameWithOwner,owner"))
    return data["owner"]["login"], data["nameWithOwner"]


@cache
def project() -> tuple[str, str]:
    """(number, node id) of the board."""
    owner, _ = repo()
    for p in json.loads(gh("project", "list", "--owner", owner, "--format", "json"))["projects"]:
        if p["title"] == BOARD_TITLE:
            return str(p["number"]), p["id"]
    sys.exit(f"no GitHub project titled {BOARD_TITLE!r} for {owner}")


def items() -> list[dict]:
    number, _ = project()
    data = json.loads(gh("project", "item-list", number, "--owner", repo()[0], "--format", "json", "--limit", "500"))
    return [i for i in data["items"] if i.get("content", {}).get("number")]


def status_name(text: str) -> str:
    for s in STATUSES:
        if s.lower() == text.lower():
            return s
    sys.exit(f"unknown status {text!r}; one of: {', '.join(STATUSES)}")


def cmd_list(args: list[str]) -> None:
    want = status_name(" ".join(args)) if args else None
    rows = [i for i in items() if want is None or i.get("status") == want]
    order = {s: n for n, s in enumerate(STATUSES)}
    for i in sorted(rows, key=lambda i: (order.get(i.get("status"), 99), i["content"]["number"])):
        print(f"#{i['content']['number']:<4} {i.get('status', '-'):<12} {i['content']['title']}")


def cmd_next(_: list[str]) -> None:
    """Tasks are named by phase and slice (`Task 2c: …`) and run in that order."""
    tasks = []
    for i in items():
        m = TASK.match(i["content"]["title"])
        if m and i.get("status") != "Done":
            tasks.append(((int(m[1]), m[2]), i))
    if not tasks:
        sys.exit("no open Task issue on the board")
    _, i = min(tasks, key=lambda t: t[0])
    print(f"issue #{i['content']['number']} ({i.get('status', '-')}) {i['content']['title']}")


def cmd_move(args: list[str]) -> None:
    if len(args) < 2:
        sys.exit("usage: move <issue> <status>")
    number, want = args[0].lstrip("#"), status_name(" ".join(args[1:]))
    board, project_id = project()
    owner, name = repo()
    fields = {
        f["name"]: f
        for f in json.loads(gh("project", "field-list", board, "--owner", owner, "--format", "json"))["fields"]
    }
    status = fields["Status"]
    option = next(o["id"] for o in status["options"] if o["name"] == want)
    url = f"https://github.com/{name}/issues/{number}"
    item = json.loads(gh("project", "item-add", board, "--owner", owner, "--url", url, "--format", "json"))["id"]
    edit = ("project", "item-edit", "--id", item, "--project-id", project_id)
    gh(*edit, "--field-id", status["id"], "--single-select-option-id", option)
    # The roadmap draws each task from Start to End: Start is the first move to In Progress (a task sent back
    # from Live check keeps it), End the move to Done.
    today = datetime.date.today().isoformat()
    current = next((i for i in items() if str(i["content"]["number"]) == number), {})
    if want == "In Progress" and not current.get("start"):
        gh(*edit, "--field-id", fields["Start"]["id"], "--date", today)
    if want == "Done":  # Done and closed go together; nothing else closes a task issue
        gh(*edit, "--field-id", fields["End"]["id"], "--date", today)
        gh("issue", "close", number, "--repo", name)
    print(f"#{number} -> {want}")


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")  # titles may hold characters the Windows console default can't
    commands = {"list": cmd_list, "next": cmd_next, "move": cmd_move}
    if len(sys.argv) < 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]](sys.argv[2:])
