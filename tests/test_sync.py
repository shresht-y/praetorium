"""Git sync (Task 2e increment 3): checks, batch commits and push, against a bare scratch remote."""

import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from conftest import events
from praetorium import sync as sync_module
from praetorium.api import Api
from praetorium.errors import UsageError
from praetorium.identity import acting_as, checked, make
from praetorium.locks import vault_lock
from praetorium.sync import MAX_LISTED, Sync, SyncError, mask, message

FINCH = {"agent": "Finch", "role": "vault", "session": "task-42/3"}
ROOK = {"agent": "Rook", "role": "research", "session": "task-43/1"}


def git(repo: Path, *args: str, check: bool = True) -> str:
    done = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, encoding="utf-8", check=False
    )
    if check and done.returncode != 0:
        raise AssertionError(f"git {' '.join(args)}: {done.stderr}")
    return done.stdout


@pytest.fixture(autouse=True)
def isolated_git(tmp_path, monkeypatch):
    """No global or system git config: no hooks, signing or identity from the machine running the tests."""
    empty = tmp_path / "gitconfig"
    empty.write_text("", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")


def init_repo(repo: Path) -> None:
    git(repo, "init", "--quiet", "--initial-branch=main")
    git(repo, "config", "user.name", "Vault Owner")
    git(repo, "config", "user.email", "owner@example.invalid")
    git(repo, "config", "core.autocrlf", "false")


@pytest.fixture
def remote(tmp_path) -> Path:
    bare = tmp_path / "remote.git"
    subprocess.run(["git", "init", "--quiet", "--bare", "--initial-branch=main", str(bare)], check=True)
    return bare


@pytest.fixture
def repo(vault, remote) -> Path:
    """The fixture vault as a clone with an upstream: committed and pushed once."""
    init_repo(vault)
    git(vault, "add", "--all")
    git(vault, "commit", "--quiet", "-m", "initial")
    git(vault, "remote", "add", "origin", str(remote))
    git(vault, "push", "--quiet", "-u", "origin", "main")
    # sync turned on before any write: every event belongs to the next commit (without this, writes in the same
    # second as the initial commit would count as part of it; see the test of the fallback)
    (vault / ".praetorium").mkdir(exist_ok=True)
    head = git(vault, "rev-parse", "HEAD").strip()
    state = {"committed_seq": 0, "last_commit": head}
    (vault / ".praetorium" / "sync.json").write_text(json.dumps(state), encoding="utf-8")
    return vault


@pytest.fixture
def api(repo):
    a = Api(repo)
    yield a
    a.close()


def sync_events(vault: Path) -> list[dict]:
    return [e for e in events(vault, limit=500) if e["kind"] == "sync"]


# --- checks ----------------------------------------------------------------------------------------------------
def test_check_names_the_branch_and_its_upstream(repo):
    target = Sync(repo).check()
    assert (target.branch, target.remote, target.merge) == ("main", "origin", "refs/heads/main")


def test_check_refuses_a_folder_that_is_not_a_repository_or_its_root(vault, tmp_path):
    with pytest.raises(SyncError, match="isn't in a git repository"):
        Sync(vault).check()
    outer = tmp_path / "outer"
    outer.mkdir()
    init_repo(outer)
    inner = outer / "vault"
    inner.mkdir()
    with pytest.raises(SyncError, match="must be the root of its git repository"):
        Sync(inner).check()


def test_check_refuses_a_detached_head_or_a_branch_without_upstream(repo):
    git(repo, "checkout", "--quiet", "--detach")
    with pytest.raises(SyncError, match="detached HEAD"):
        Sync(repo).check()
    git(repo, "checkout", "--quiet", "-b", "side")
    with pytest.raises(SyncError, match="Branch side has no upstream"):
        Sync(repo).check()


def test_check_refuses_a_merge_or_rebase_in_progress(repo):
    head = git(repo, "rev-parse", "HEAD").strip()
    (repo / ".git" / "MERGE_HEAD").write_text(head + "\n", encoding="utf-8")
    with pytest.raises(SyncError, match="A merge is in progress"):
        Sync(repo).check()
    (repo / ".git" / "MERGE_HEAD").unlink()
    (repo / ".git" / "rebase-merge").mkdir()
    with pytest.raises(SyncError, match="A rebase is in progress"):
        Sync(repo).check()


def test_check_needs_a_committer(repo):
    git(repo, "config", "--unset", "user.name")
    git(repo, "config", "--unset", "user.email")
    git(repo, "config", "user.useConfigOnly", "true")
    with pytest.raises(SyncError, match=r"Set user\.name and user\.email"):
        Sync(repo).check()


def test_the_engine_state_is_excluded_once_and_never_committed(repo, api):
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: makes .praetorium.")
    assert (repo / ".praetorium" / "history.db").exists()
    s = Sync(repo)
    s.check()
    s.check()
    exclude = (repo / ".git" / "info" / "exclude").read_text(encoding="utf-8")
    assert exclude.splitlines().count("/.praetorium/") == 1
    assert s.commit()
    assert not [p for p in git(repo, "ls-files").splitlines() if p.startswith(".praetorium")]
    assert git(repo, "status", "--porcelain") == ""


def test_an_ignore_rule_already_covering_the_state_is_left_alone(repo):
    (repo / ".gitignore").write_text(".praetorium/\n", encoding="utf-8")
    Sync(repo).check()
    exclude = repo / ".git" / "info" / "exclude"
    assert "/.praetorium/" not in (exclude.read_text(encoding="utf-8") if exclude.exists() else "")


def test_check_refuses_a_tracked_or_unignored_state(repo):
    (repo / ".gitignore").write_text("!.praetorium/\n!.praetorium/*\n", encoding="utf-8")
    with pytest.raises(SyncError, match="un-ignores"):
        Sync(repo).check()
    (repo / ".gitignore").unlink()
    (repo / ".praetorium").mkdir(exist_ok=True)
    (repo / ".praetorium" / "old.txt").write_text("x", encoding="utf-8")
    git(repo, "add", "--force", ".praetorium/old.txt")
    git(repo, "commit", "--quiet", "-m", "oops")
    with pytest.raises(SyncError, match="is tracked by git"):
        Sync(repo).check()


def test_without_git_sync_says_so(repo, monkeypatch):
    monkeypatch.setattr(sync_module.shutil, "which", lambda name: None)
    with pytest.raises(SyncError, match="git isn't installed"):
        Sync(repo).check()


def hook(repo: Path, name: str, body: str) -> None:
    """A git hook in the vault's repository (a shell script; Git for Windows runs it with its own sh)."""
    path = repo / ".git" / "hooks" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(("#!/bin/sh\n" + body).encode())
    path.chmod(0o755)


def test_m1_a_hook_that_outlives_the_timeout_is_killed_and_writers_never_wait(repo, api, monkeypatch):
    """A real git child (the hook's sleep) holding git's pipes: the timeout must still stop it, and since the commit
    runs outside the vault lock, an agent's write meanwhile goes straight through."""
    # a wide gap between the two outcomes, so a slow CI runner can't blur them: a write that waited for the lock
    # would take about 4 s (until the kill at 5 s), one that doesn't well under 2.5 s (it took 1.25 s on CI once)
    monkeypatch.setattr(sync_module, "LOCAL_TIMEOUT_S", 5.0)
    marker = repo.parent / "hook-finished"
    hook(repo, "pre-commit", f"sleep 8\necho done > '{marker.as_posix()}'\n")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: committed while a hook hangs.")
    s, result = Sync(repo), {}

    def run():
        start = time.monotonic()
        try:
            s.commit()
        except SyncError as exc:
            result["error"] = str(exc)
        result["took"] = time.monotonic() - start

    thread = threading.Thread(target=run)
    thread.start()
    time.sleep(1.0)  # the hook is running by now
    start = time.monotonic()
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: written while the hook runs.")
    assert time.monotonic() - start < 2.5  # under the lock, it would wait for the hook's kill, 4 s later
    thread.join(20)
    assert "took more than 5 s" in result["error"] and result["took"] < 7.5
    time.sleep(4.0)  # past the moment the hook would have finished
    assert not marker.exists()  # the hook died with git
    assert not (repo / ".git" / "index.lock").exists()


def test_m1_a_slow_merge_is_undone_within_the_lock_budget(repo, desktop, api, monkeypatch):
    monkeypatch.setattr(sync_module, "LOCKED_BUDGET_S", 1.5)
    edit(desktop, "Knowledge/Elsewhere.md", None, "---\ntype: knowledge\n---\n# Elsewhere\n")
    push_from(desktop, "desktop")
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: before a slow merge.")
    s.commit()  # this clone is ahead too, so the pull is a real merge, with its hook
    hook(repo, "pre-merge-commit", "sleep 5\n")
    head = git(repo, "rev-parse", "HEAD")
    start = time.monotonic()
    assert s.pull() == "error"
    assert time.monotonic() - start < 4.5
    assert git(repo, "rev-parse", "HEAD") == head and not (repo / "Knowledge" / "Elsewhere.md").exists()
    assert git(repo, "rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False) == ""
    assert not (repo / ".git" / "index.lock").exists()
    with vault_lock(repo, 0.5):  # free again
        pass
    assert (
        "budget" in sync_events(repo)[-1]["detail"]["error"]
        or "took more than" in sync_events(repo)[-1]["detail"]["error"]
    )
    (repo / ".git" / "hooks" / "pre-merge-commit").unlink()
    assert s.pull() == "merged"


def test_m1_stopping_does_not_wait_forever_for_a_stuck_step(repo, monkeypatch):
    from praetorium.sync import SyncLoop

    logged: list[str] = []
    release = threading.Event()
    loop = SyncLoop(repo, pull_every=1000, commit_every=1000, log=logged.append)
    monkeypatch.setattr(loop.sync, "pull", lambda: "up-to-date" if release.wait(30) else "error")
    loop.start()
    time.sleep(0.3)  # stuck in its first pull
    start = time.monotonic()
    loop.stop(wait=1.0)
    assert time.monotonic() - start < 2.0
    assert any("still busy after 1 s" in line for line in logged)
    release.set()


def test_m1_ssh_never_prompts_unless_an_ssh_command_is_configured(repo, monkeypatch):
    seen = []
    real = sync_module.subprocess.Popen

    def spy(*a, **kw):
        if kw.get("env") is not None:  # sync's git, not the test's own
            seen.append(kw["env"])
        return real(*a, **kw)

    monkeypatch.delenv("GIT_SSH_COMMAND", raising=False)
    monkeypatch.delenv("GIT_SSH", raising=False)
    monkeypatch.setattr(sync_module.subprocess, "Popen", spy)
    Sync(repo).check()
    assert seen[-1]["GIT_SSH_COMMAND"] == "ssh -o BatchMode=yes"
    git(repo, "config", "core.sshCommand", "ssh -i somekey")
    s = Sync(repo)
    s.check()
    seen.clear()
    s.git("status")
    assert "GIT_SSH_COMMAND" not in seen[-1]


# --- commits ---------------------------------------------------------------------------------------------------
def test_a_batch_commit_names_each_file_and_its_agents(repo, api):
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: first.")
        api.append("SQLite", "Gotchas", "2026-12-01: second.")
        api.create("knowledge", "Fresh note", props={"summary": "A new note."})
    with acting_as(ROOK):
        api.supersede("SQLite", "first.", "first, corrected.")
        api.set_props("demo-app", {"status": "archived"})
    (repo / "Inbox").mkdir(exist_ok=True)
    (repo / "Inbox" / "loose.txt").write_text("dropped in by hand\n", encoding="utf-8")
    sha = Sync(repo).commit()
    assert sha and git(repo, "rev-parse", "HEAD").strip() == sha
    lines = git(repo, "log", "-1", "--format=%B").strip().splitlines()
    assert lines[0] == "praetorium: 4 files by Finch and Rook"
    assert "Knowledge/SQLite.md: Finch (append ×2), Rook (supersede)" in lines
    assert "Knowledge/Fresh note.md (new): Finch (create)" in lines
    assert any(line.endswith(".md: Rook (set-props)") for line in lines)
    assert "Inbox/loose.txt (new): no change recorded by Praetorium" in lines
    writes = [e for e in events(repo, limit=500) if e["kind"] in sync_module.WRITE_KINDS]
    assert lines[-3:] == [
        "Praetorium-Agent: Finch (vault, task-42/3)",
        "Praetorium-Agent: Rook (research, task-43/1)",
        f"Praetorium-Events: {writes[0]['seq']}..{writes[-1]['seq']}",
    ]
    assert git(repo, "log", "-1", "--format=%an <%ae>").strip() == "Vault Owner <owner@example.invalid>"
    trailers = git(repo, "log", "-1", "--format=%(trailers:key=Praetorium-Agent,valueonly)").split()
    assert "Finch" in trailers and "Rook" in trailers
    done = sync_events(repo)[-1]
    assert (done["agent"], done["role"]) == ("praetorium", "sync")
    assert done["detail"] == {
        "action": "commit",
        "outcome": "ok",
        "commit": sha[:12],
        "files": 4,
        "events": f"{writes[0]['seq']}..{writes[-1]['seq']}",
    }


def test_m1_a_shared_name_create_names_its_agent_on_every_rewritten_note(repo, api):
    """Audit 2g, M1: `create --shared-name` qualifies links in other notes; the commit names its agent on each."""
    with acting_as(FINCH):
        api.create("project", "SQLite", props={"summary": "s"}, shared_name=True)
    Sync(repo).commit()
    lines = git(repo, "log", "-1", "--format=%B").strip().splitlines()
    assert lines[0] == "praetorium: 3 files by Finch"
    assert "Projects/SQLite.md (new): Finch (create)" in lines
    assert "Home.md: Finch (create)" in lines and "Projects/demo-app.md: Finch (create)" in lines


def test_m2_a_create_that_stopped_partway_still_names_its_agent(repo, api, monkeypatch):
    """Audit 2g, M2: the notes a create rewrote before it stopped are named in its `refused` event, so the commit
    names its agent on them. A plain refusal names no file, even one that changed."""
    from praetorium import store as store_module
    from praetorium.errors import StoppedPartway, WriteRefused

    real = store_module.atomic_write

    def write(path, text):
        if path.name == "demo-app.md":
            raise WriteRefused("demo-app.md stayed locked by another program, so it wasn't written.")
        real(path, text)

    monkeypatch.setattr(store_module, "atomic_write", write)
    with acting_as(FINCH), pytest.raises(StoppedPartway):
        api.create("project", "SQLite", props={"summary": "s"}, shared_name=True)
    with acting_as(ROOK), pytest.raises(WriteRefused):
        api.set_props("Home.md", {"id": "x"})  # refused: the engine manages `id`
    Sync(repo).commit()
    lines = git(repo, "log", "-1", "--format=%B").strip().splitlines()
    assert lines[0] == "praetorium: 1 file by Finch"
    assert "Home.md: Finch (create stopped partway)" in lines
    assert not any("Rook" in line for line in lines)


def test_nothing_changed_means_no_commit(repo):
    head = git(repo, "rev-parse", "HEAD")
    assert Sync(repo).commit() is None
    assert git(repo, "rev-parse", "HEAD") == head and sync_events(repo) == []


def test_each_commit_carries_only_the_events_since_the_last(repo, api):
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: one.")
    s.commit()
    with acting_as(ROOK):
        api.append("SQLite", "Gotchas", "2026-12-01: two.")
    s.commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Rook (append)" in text and "Finch" not in text
    assert s.state()["last_commit"] == git(repo, "rev-parse", "HEAD").strip()


def test_without_its_state_sync_takes_the_events_since_the_last_commit(repo, api):
    Sync(repo).check()  # excludes .praetorium/, so the commit by hand leaves it out
    (repo / ".praetorium" / "sync.json").unlink()
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: committed by hand.")
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "-m", "by hand")
    time.sleep(1.1)  # commit times have whole seconds
    with acting_as(ROOK):
        api.append("SQLite", "Gotchas", "2026-12-01: after it.")
    Sync(repo).commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Knowledge/SQLite.md: Rook (append)" in text and "Finch" not in text


def test_a_rename_is_attributed_to_both_paths_and_the_rewritten_notes(repo, api):
    with acting_as(FINCH):
        moved = api.rename("SQLite", "Knowledge/SQLite lessons")
    Sync(repo).commit()
    lines = git(repo, "log", "-1", "--format=%B").splitlines()
    assert "Knowledge/SQLite.md (deleted): Finch (rename)" in lines
    assert "Knowledge/SQLite lessons.md (new): Finch (rename)" in lines
    for note in moved["rewritten"]:
        assert f"{note}: Finch (rename)" in lines


def test_outside_edits_are_attributed_to_external(repo, api):
    note = repo / "Knowledge" / "SQLite.md"
    note.write_text(note.read_text(encoding="utf-8") + "- 2026-12-01: typed in Obsidian.\n", encoding="utf-8")
    with acting_as(FINCH):
        api.append("demo-app", "Gotchas", "2026-12-01: an agent write.")  # finds nothing of SQLite's
    from praetorium.history import History
    from praetorium.parse import content_hash

    with History(repo) as history:
        history.record_outside_change("Knowledge/SQLite.md", content_hash(note.read_text(encoding="utf-8")), "watcher")
    Sync(repo).commit()
    lines = git(repo, "log", "-1", "--format=%B").splitlines()
    assert "Knowledge/SQLite.md: external (edit)" in lines and "Praetorium-Agent: external (watcher)" in lines


def test_a_failed_commit_is_recorded_and_raised(repo, api):
    hook = repo / ".git" / "hooks" / "pre-commit"
    hook.write_text("#!/bin/sh\necho 'hook says no' >&2\nexit 1\n", encoding="utf-8")
    hook.chmod(0o755)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: blocked by a hook.")
    with pytest.raises(SyncError, match="hook says no"):
        Sync(repo).commit()
    assert sync_events(repo)[-1]["detail"]["outcome"] == "error"
    assert Sync(repo).state()["committed_seq"] == 0  # unchanged: the next commit still carries the write


def test_a_commit_waits_for_a_write_in_progress(repo, api):
    from praetorium.locks import vault_lock

    done = {}
    with vault_lock(repo):  # a write holds the vault lock
        import threading

        t = threading.Thread(target=lambda: done.setdefault("sha", Sync(repo).commit()))
        (repo / "Inbox").mkdir(exist_ok=True)
        (repo / "Inbox" / "new.md").write_text("x\n", encoding="utf-8")
        t.start()
        time.sleep(0.5)
        assert "sha" not in done  # waiting for the lock
    t.join(30)
    assert done["sha"]


# --- push ------------------------------------------------------------------------------------------------------
def test_push_sends_the_commit_and_then_has_nothing_to_send(repo, remote, api):
    s = Sync(repo)
    assert s.push() == "up-to-date"
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: pushed.")
    sha = s.commit()
    assert s.push() == "pushed"
    assert git(remote, "rev-parse", "main").strip() == sha
    assert s.push() == "up-to-date"
    pushed = sync_events(repo)[-1]
    assert pushed["detail"] == {
        "action": "push",
        "outcome": "ok",
        "commit": sha[:12],
        "remote": "origin",
        "branch": "refs/heads/main",
    }
    assert s.state()["last_push"] == sha


def test_push_is_rejected_when_the_remote_moved_on(repo, remote, api, tmp_path):
    other = tmp_path / "desktop"
    subprocess.run(["git", "clone", "--quiet", str(remote), str(other)], check=True)
    init_repo(other)
    (other / "Elsewhere.md").write_text("from the desktop\n", encoding="utf-8")
    git(other, "add", "--all")
    git(other, "commit", "--quiet", "-m", "desktop")
    git(other, "push", "--quiet")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: will be rejected.")
    s = Sync(repo)
    s.commit()
    assert s.push() == "rejected"
    assert sync_events(repo)[-1]["detail"]["outcome"] == "rejected"
    assert git(remote, "log", "-1", "--format=%s", "main").strip() == "desktop"  # nothing lost on either side


def test_a_push_that_fails_is_recorded_without_credentials(repo, api):
    git(repo, "remote", "set-url", "origin", "https://someone:s3cret-token@127.0.0.1:9/vault.git")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: not pushed.")
    s = Sync(repo)
    s.commit()
    assert s.push() == "error"
    failed = sync_events(repo)[-1]["detail"]
    assert failed["outcome"] == "error" and "s3cret-token" not in failed["error"]


def test_mask():
    assert mask("fatal: https://me:tok@github.com/x.git and ssh://git@host/x") == (
        "fatal: https://***@github.com/x.git and ssh://***@host/x"
    )


# --- the message, and the reserved name ------------------------------------------------------------------------
def test_long_batches_are_summarized():
    staged = [("M", f"Notes/n{i}.md") for i in range(MAX_LISTED + 5)]
    evts = [
        {
            "seq": i,
            "agent": f"A{i}",
            "role": "",
            "session": "",
            "kind": "append",
            "note": f"Notes/n{i}.md",
            "detail": {},
        }
        for i in range(5)
    ]
    text = message(staged, evts)
    assert text.splitlines()[0] == f"praetorium: {MAX_LISTED + 5} files by A0, A1, A2 and 2 more"
    assert "… and 5 more files" in text and "Praetorium-Agent: A4" in text and "Praetorium-Events: 0..4" in text
    assert (
        message([("D", "Gone.md")], []) == "praetorium: 1 file\n\nGone.md (deleted): no change recorded by Praetorium\n"
    )


def test_the_engine_name_is_reserved():
    with pytest.raises(UsageError, match="reserved"):
        checked(make("Praetorium"))


def test_the_sync_state_file_is_disposable(repo):
    s = Sync(repo)
    (repo / ".praetorium").mkdir(exist_ok=True)
    s.state_path.write_text("not json", encoding="utf-8")
    assert s.state() == {}
    s.state_path.write_text(json.dumps([1]), encoding="utf-8")
    assert s.state() == {}


@pytest.mark.skipif(sys.platform != "win32", reason="Windows paths")
def test_a_vault_named_by_another_spelling_of_its_path_is_its_root(repo):
    assert Sync(Path(str(repo).upper())).check().branch == "main"


# --- pull and conflicts (increment 4) --------------------------------------------------------------------------
@pytest.fixture
def desktop(repo, remote, tmp_path) -> Path:
    """Another clone of the vault's remote, as the owner's desktop would have."""
    other = tmp_path / "desktop"
    subprocess.run(["git", "clone", "--quiet", str(remote), str(other)], check=True)
    git(other, "config", "user.name", "Desktop")
    git(other, "config", "user.email", "desktop@example.invalid")
    git(other, "config", "core.autocrlf", "false")
    return other


def edit(repo: Path, path: str, old: str | None, new: str) -> None:
    """Replace `old` with `new` in a file (or write `new` as the whole file when `old` is None)."""
    file = repo / path
    file.parent.mkdir(parents=True, exist_ok=True)
    text = new if old is None else file.read_text(encoding="utf-8").replace(old, new, 1)
    with open(file, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def push_from(other: Path, message_: str) -> str:
    git(other, "add", "--all")
    git(other, "commit", "--quiet", "-m", message_)
    git(other, "pull", "--quiet", "--no-rebase")
    git(other, "push", "--quiet")
    return git(other, "rev-parse", "HEAD").strip()


def outside(vault: Path) -> list[dict]:
    return [e for e in events(vault, limit=500) if e["kind"] == "external_change"]


def has(repo: Path, sha: str) -> bool:
    return (
        subprocess.run(["git", "-C", str(repo), "merge-base", "--is-ancestor", sha, "HEAD"], check=False).returncode
        == 0
    )


BULLET = "WAL mode leaves `-wal` and `-shm` files"


def test_pull_is_up_to_date_when_the_remote_has_nothing_new(repo):
    assert Sync(repo).pull() == "up-to-date"
    assert sync_events(repo) == []


def test_a_pull_merges_the_remote_and_records_the_notes_it_changed(repo, desktop, api):
    edit(desktop, "Knowledge/SQLite.md", BULLET, BULLET + " (desktop)")
    edit(desktop, "Knowledge/From desktop.md", None, "---\ntype: knowledge\n---\n# From desktop\n")
    edit(desktop, "Inbox/attachment.txt", None, "not a note\n")
    edit(desktop, ".obsidian/app.json", None, "{}\n")
    git(desktop, "rm", "--quiet", "Projects/demo-app.md")
    pushed = push_from(desktop, "desktop edits")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: written here before the pull.")
    s = Sync(repo)
    assert s.pull() == "merged"
    assert has(repo, pushed)
    text = (repo / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")
    assert "(desktop)" in text and "written here before the pull." in text
    assert not (repo / "Projects" / "demo-app.md").exists()
    log = git(repo, "log", "--format=%s", "-3").splitlines()
    assert log[0] == "praetorium: merge origin/main" and log[1].startswith("praetorium: 1 file by Finch")
    pulled = {e["note"]: e["detail"] for e in outside(repo)}
    assert set(pulled) == {"Knowledge/SQLite.md", "Knowledge/From desktop.md", "Projects/demo-app.md"}
    assert all(d["source"] == "git" for d in pulled.values())
    assert pulled["Projects/demo-app.md"]["deleted"] is True and pulled["Projects/demo-app.md"]["hash"] is None
    ok = sync_events(repo)[-1]
    assert ok["detail"]["action"] == "pull" and ok["detail"]["notes"] == 3
    # the round trip: the merge goes back to the remote, and the desktop gets the agent's bullet
    assert s.push() == "pushed"
    git(desktop, "pull", "--quiet", "--no-rebase")
    assert "written here before the pull." in (desktop / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")


def test_the_watcher_does_not_report_what_a_pull_recorded(repo, desktop, api):
    from praetorium.watcher import Watcher

    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: known to the history.")
    Sync(repo).commit()
    w = Watcher(repo)
    try:
        w.catch_up()
        edit(desktop, "Knowledge/SQLite.md", BULLET, BULLET + " (desktop)")
        push_from(desktop, "desktop edit")
        assert Sync(repo).pull() == "merged"
        before = len(outside(repo))
        w.poll()
        w.catch_up()
        assert len(outside(repo)) == before
    finally:
        w.stop()


def test_a_rejected_push_goes_through_after_a_pull(repo, desktop, api, remote):
    edit(desktop, "Knowledge/Elsewhere.md", None, "---\ntype: knowledge\n---\n# Elsewhere\n")
    push_from(desktop, "desktop")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: rejected first.")
    s = Sync(repo)
    s.commit()
    assert s.push() == "rejected"
    assert s.pull() == "merged"
    assert s.push() == "pushed"
    assert git(remote, "rev-parse", "main").strip() == git(repo, "rev-parse", "HEAD").strip()
    assert "rejected first." in git(remote, "show", "main:Knowledge/SQLite.md")
    assert "Elsewhere.md" in git(remote, "ls-tree", "-r", "--name-only", "main")


def conflict(repo: Path, desktop: Path, api) -> Sync:
    """The same bullet changed on both sides, then a pull: returns the halted sync."""
    edit(desktop, "Knowledge/SQLite.md", BULLET, BULLET + " (desktop wording)")
    push_from(desktop, "desktop wording")
    with acting_as(FINCH):
        api.supersede("SQLite", BULLET, "the agent's wording.")
    s = Sync(repo)
    assert s.pull() == "conflict"
    return s


def test_a_conflict_halts_sync_and_keeps_both_sides(repo, desktop, api):
    s = conflict(repo, desktop, api)
    halt = s.halted()
    assert halt["files"] == ["Knowledge/SQLite.md"] and halt["aborted"] is True
    # nothing lost: this clone's commit holds the agent's side, the remote's commit the desktop's
    assert git(repo, "rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False) == ""
    assert git(repo, "status", "--porcelain") == ""
    assert git(repo, "rev-parse", "HEAD").strip() == halt["local"]
    assert "the agent's wording." in git(repo, "show", "HEAD:Knowledge/SQLite.md")
    assert "(desktop wording)" in git(repo, "show", f"{halt['remote']}:Knowledge/SQLite.md")
    assert "the agent's wording." in (repo / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")
    event = [e for e in events(repo, limit=500) if e["kind"] == "conflict"][-1]
    assert (event["agent"], event["role"]) == ("praetorium", "sync")
    assert event["detail"] == {
        "source": "git",
        "files": ["Knowledge/SQLite.md"],
        "local": halt["local"][:12],
        "remote": halt["remote"][:12],
        "aborted": True,
    }
    # halted: writes go on, sync doesn't
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: written while halted.")
    head = git(repo, "rev-parse", "HEAD")
    assert s.commit() is None and s.push() == "halted" and s.pull() == "halted"
    assert git(repo, "rev-parse", "HEAD") == head


def test_sync_resumes_by_itself_once_the_remote_commit_is_merged_by_hand(repo, desktop, api, remote):
    s = conflict(repo, desktop, api)
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: written while halted.")
    # the owner's fix: commit the tree, merge, resolve (keep this side), commit
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "-m", "before merging by hand")
    git(repo, "merge", "--quiet", s.halted()["remote"], check=False)
    edit(repo, "Knowledge/SQLite.md", None, git(repo, "show", "HEAD:Knowledge/SQLite.md"))
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "--no-edit")
    assert s.pull() == "resumed"
    assert s.halted() is None
    resumed = sync_events(repo)[-1]["detail"]
    assert resumed["action"] == "resume" and resumed["how"] == "merged"
    assert s.push() == "pushed"
    assert git(remote, "rev-parse", "main").strip() == git(repo, "rev-parse", "HEAD").strip()


def test_a_forced_resume_tries_again(repo, desktop, api):
    s = conflict(repo, desktop, api)
    assert s.resume() is True and s.resume() is False
    assert sync_events(repo)[-1]["detail"]["how"] == "forced"
    assert s.pull() == "conflict"  # still conflicting: halted again, nothing lost


def test_a_pull_merges_under_the_vault_lock(repo, desktop):
    import threading

    from praetorium.locks import vault_lock

    edit(desktop, "Knowledge/Elsewhere.md", None, "x\n")
    pushed = push_from(desktop, "desktop")
    out = {}
    with vault_lock(repo):  # a write in progress
        t = threading.Thread(target=lambda: out.setdefault("pull", Sync(repo).pull()))
        t.start()
        time.sleep(1.0)
        assert "pull" not in out and not has(repo, pushed)  # fetched, not merged
        assert not (repo / "Knowledge" / "Elsewhere.md").exists()
    t.join(30)
    assert out["pull"] == "merged" and (repo / "Knowledge" / "Elsewhere.md").exists()


def test_a_merge_that_fails_without_a_conflict_is_an_error_not_a_halt(repo, desktop, api):
    edit(desktop, "Knowledge/Elsewhere.md", None, "x\n")
    push_from(desktop, "desktop")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: makes the merge a real one.")
    hook = repo / ".git" / "hooks" / "pre-merge-commit"
    hook.write_text("#!/bin/sh\necho 'no merges today' >&2\nexit 1\n", encoding="utf-8")
    hook.chmod(0o755)
    s = Sync(repo)
    assert s.pull() == "error"
    assert s.halted() is None
    assert "no merges today" in sync_events(repo)[-1]["detail"]["error"]
    assert git(repo, "rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False) == ""
    assert git(repo, "status", "--porcelain") == ""


def test_a_fetch_that_fails_is_an_error(repo):
    git(repo, "remote", "set-url", "origin", str(repo.parent / "no-such-remote.git"))
    assert Sync(repo).pull() == "error"
    assert sync_events(repo)[-1]["detail"]["action"] == "pull"


def test_is_note():
    from praetorium.sync import is_note

    skip = {"Templates", ".obsidian"}
    assert is_note("Knowledge/A.md", skip) and is_note("A.md", skip)
    assert not is_note("Templates/A.md", skip) and not is_note(".obsidian/x.md", skip)
    assert not is_note("Knowledge/.hidden/A.md", skip) and not is_note("Inbox/a.txt", skip)


def test_a_write_holding_the_lock_too_long_is_a_sync_error(repo, desktop, api):
    from praetorium.locks import vault_lock

    edit(desktop, "Knowledge/Elsewhere.md", None, "x\n")
    push_from(desktop, "desktop")
    (repo / "Inbox").mkdir(exist_ok=True)
    (repo / "Inbox" / "new.md").write_text("x\n", encoding="utf-8")
    s = Sync(repo)
    s.lock_timeout = 0.2
    with vault_lock(repo):
        assert s.pull() == "error"
        with pytest.raises(SyncError, match="write lock stayed held"):
            s.commit()
    assert [e["detail"]["action"] for e in sync_events(repo)] == ["pull", "commit"]
    assert s.pull() == "merged"  # next time, it goes through


# --- the loop and the engine (increment 5) ---------------------------------------------------------------------
def until(check, timeout: float = 15.0, what: str = "the condition"):
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, f"timed out waiting for {what}"
        time.sleep(0.05)


def on_remote(remote: Path, path: str) -> str:
    done = subprocess.run(
        ["git", "-C", str(remote), "show", f"main:{path}"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    return done.stdout


@pytest.fixture
def syncing(repo, tokens):
    """An engine with git sync on fast timers."""
    from praetorium.server import Daemon

    token, _ = tokens.new("sync")
    d = Daemon(repo, tokens, [("127.0.0.1", 0)], quiet=True, git_sync=True, pull_every=0.3, commit_every=0.6)
    d.start()
    yield d, token
    d.stop()


def test_the_engine_commits_pushes_and_pulls_on_its_timers(repo, remote, desktop, syncing):
    from conftest import Client

    d, token = syncing
    finch = Client(d.urls[0], token, agent="Finch", role="vault", session="task-1/1")
    body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-01: through the engine, then git."}
    assert finch.post("/ops/append", body)[0] == 200
    until(lambda: "through the engine, then git." in on_remote(remote, "Knowledge/SQLite.md"), what="the push")
    log = git(remote, "log", "-1", "--format=%B", "main")
    assert "Knowledge/SQLite.md: Finch (append)" in log and "Praetorium-Agent: Finch (vault, task-1/1)" in log
    edit(desktop, "Knowledge/From desktop.md", None, "---\ntype: knowledge\n---\n# From desktop\n")
    push_from(desktop, "desktop")
    until((repo / "Knowledge" / "From desktop.md").exists, what="the pull")
    status, payload = finch.get("/sync")
    assert status == 200 and payload["enabled"] is True and payload["halted"] is None
    assert (payload["branch"], payload["remote"], payload["upstream"]) == ("main", "origin", "refs/heads/main")
    assert (payload["pull_every"], payload["commit_every"]) == (0.3, 0.6)
    assert {"pull", "commit", "push"} <= set(payload["last"])
    assert finch.post("/sync", {})[0] == 405


def test_the_engine_commits_and_pushes_once_more_when_it_stops(repo, remote, tokens):
    from conftest import Client
    from praetorium.server import Daemon

    token, _ = tokens.new("t")
    d = Daemon(repo, tokens, [("127.0.0.1", 0)], quiet=True, git_sync=True, pull_every=1000, commit_every=1000)
    d.start()
    try:
        body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-01: written just before the stop."}
        assert Client(d.urls[0], token, agent="Finch").post("/ops/append", body)[0] == 200
        assert "just before the stop" not in on_remote(remote, "Knowledge/SQLite.md")
    finally:
        d.stop()
    assert "written just before the stop." in on_remote(remote, "Knowledge/SQLite.md")


def test_praetoriumd_stop_makes_the_last_commit_and_push_of_a_real_engine(repo, remote, tokens, capsys):
    """Task 2h: Task Scheduler's own stop kills the engine outright (increment 1), so a scheduled engine stops through
    `praetoriumd stop`. The request must stop a real `serve --git-sync` process exactly as Ctrl+Break does: git
    sync's last commit and push, then exit 0."""
    import socket

    from conftest import Client
    from praetorium.server import main as daemon_main

    token, _ = tokens.new("t")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(repo), "--port", str(port), "--quiet"]
    argv += ["--git-sync", "--pull-every", "1000", "--commit-every", "1000"]
    serve = "import sys; from praetorium.server import main; sys.exit(main())"
    proc = subprocess.Popen([sys.executable, "-c", serve, *argv], stderr=subprocess.PIPE, text=True)
    try:
        finch = Client(f"http://127.0.0.1:{port}", token, agent="Finch", session="s1")
        body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-05: written before praetoriumd stop."}

        def appended() -> bool:
            assert proc.poll() is None, "praetoriumd exited"
            try:
                return finch.post("/ops/append", body)[0] == 200
            except OSError:
                return False

        until(appended, timeout=30, what="the engine")
        assert "before praetoriumd stop" not in on_remote(remote, "Knowledge/SQLite.md")
        assert daemon_main(["stop", "--vault", str(repo)]) == 0
        assert proc.wait(15) == 0  # it had already let the vault go when stop returned
        out = capsys.readouterr().out
        # (the pid is the interpreter's: under a venv launcher that is proc's child, not proc)
        assert "Stopped the engine (pid " in out and f", on http://127.0.0.1:{port})." in out
        head = git(repo, "rev-parse", "HEAD").strip()
        assert f"git sync: last commit {head[:12]}, last push {head[:12]}" in out
        assert "written before praetoriumd stop." in on_remote(remote, "Knowledge/SQLite.md")
        err = proc.stderr.read() if proc.stderr else ""
        assert "praetoriumd: stop requested by " in err and "praetoriumd: stopping" in err
        assert not (repo / ".praetorium" / "stop").exists() and not (repo / ".praetorium" / "engine.json").exists()
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(10)
        if proc.stderr:
            proc.stderr.close()


def test_a_conflict_shows_in_the_status_and_the_resume_command_lifts_it(repo, desktop, api, tokens, capsys):
    from conftest import Client
    from praetorium.server import Daemon
    from praetorium.server import main as daemon_main

    conflict(repo, desktop, api)
    token, _ = tokens.new("t")
    with Daemon(repo, tokens, [("127.0.0.1", 0)], quiet=True, git_sync=True, pull_every=1000) as d:
        payload = Client(d.urls[0], token).get("/sync")[1]
        assert payload["halted"]["files"] == ["Knowledge/SQLite.md"]
        assert daemon_main(["sync", "status", "--vault", str(repo)]) == 0
        out = capsys.readouterr().out
        assert "halted since" in out and "conflict in Knowledge/SQLite.md" in out and "branch main" in out
        assert daemon_main(["sync", "resume", "--vault", str(repo)]) == 0
        assert "Sync resumed" in capsys.readouterr().out
        assert Client(d.urls[0], token).get("/sync")[1]["halted"] is None
    # nothing was fixed: the stop's last push is rejected, the pull after it conflicts again, and sync halts again
    assert Sync(repo).halted() is not None
    assert daemon_main(["sync", "resume", "--vault", str(repo)]) == 0
    assert daemon_main(["sync", "resume", "--vault", str(repo)]) == 0
    assert capsys.readouterr().out.splitlines()[-1] == "Sync isn't halted."


def test_serve_refuses_git_sync_on_a_repository_unfit_for_it(vault, tokens, capsys):
    from praetorium.server import main as daemon_main

    tokens.new("t")
    argv = ["--token-file", str(tokens.path), "serve", "--vault", str(vault), "--port", "0", "--git-sync"]
    assert daemon_main(argv) == 1
    assert "--git-sync: " in capsys.readouterr().err
    assert daemon_main([*argv, "--pull-every", "1"]) == 1
    assert "--pull-every takes 5 to 86400 seconds" in capsys.readouterr().err
    assert daemon_main(["sync", "status", "--vault", str(vault)]) == 0
    assert "not fit for sync" in capsys.readouterr().out


def test_sync_is_off_unless_asked(vault, daemon, token):
    from conftest import Client

    assert Client(daemon.urls[0], token).get("/sync") == (200, {"enabled": False})


def test_the_loop_keeps_going_after_an_unexpected_error(repo, desktop, monkeypatch):
    from praetorium.sync import SyncLoop

    logged: list[str] = []
    loop = SyncLoop(repo, pull_every=0.1, commit_every=1000, log=logged.append)
    real, calls = loop.sync.pull, []

    def flaky():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("boom")
        return real()

    monkeypatch.setattr(loop.sync, "pull", flaky)
    edit(desktop, "Knowledge/Later.md", None, "x\n")
    push_from(desktop, "desktop")
    loop.start()
    try:
        until((repo / "Knowledge" / "Later.md").exists, what="a pull after the error")
    finally:
        loop.stop()
    assert any("RuntimeError('boom')" in line and "trying again next time" in line for line in logged)


def test_the_loop_pulls_and_pushes_again_after_a_rejected_push(repo, remote, desktop, api):
    from praetorium.sync import SyncLoop

    loop = SyncLoop(repo, pull_every=1000, commit_every=1000)
    edit(desktop, "Knowledge/Elsewhere.md", None, "x\n")
    push_from(desktop, "desktop")
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: rejected, then pushed.")
    loop._commit()
    assert loop.last["push"]["outcome"] == "pushed" and loop.last["pull"]["outcome"] == "merged"
    assert "rejected, then pushed." in on_remote(remote, "Knowledge/SQLite.md")
    assert [e["detail"]["outcome"] for e in sync_events(repo) if e["detail"]["action"] == "push"] == ["rejected", "ok"]


def test_after_a_commit_by_hand_only_later_writes_are_attributed(repo, api):
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: committed by sync.")
    s.commit()
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: committed by hand.")
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "-m", "by hand, as after a conflict")
    time.sleep(1.1)  # commit times have whole seconds
    with acting_as(ROOK):
        api.append("SQLite", "Gotchas", "2026-12-01: after the commit by hand.")
    s.commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Knowledge/SQLite.md: Rook (append)" in text and "Finch" not in text


def test_after_syncs_own_merge_the_pulled_changes_are_not_attributed_again(repo, desktop, api):
    edit(desktop, "Knowledge/Elsewhere.md", None, "---\ntype: knowledge\n---\n# Elsewhere\n")
    push_from(desktop, "desktop")
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: before the merge.")
    assert s.pull() == "merged"
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: after the merge.")
    s.commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Rook (append)" in text and "Finch" not in text and "external" not in text


def test_git_runs_in_a_process_group_of_its_own(repo, monkeypatch):
    seen = []
    real = sync_module.subprocess.Popen

    def spy(*a, **kw):
        seen.append(kw)
        return real(*a, **kw)

    monkeypatch.setattr(sync_module.subprocess, "Popen", spy)
    Sync(repo).check()
    expected = (
        {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
        if sys.platform == "win32"
        else {"start_new_session": True}
    )
    assert seen and all(expected.items() <= kw.items() for kw in seen)


def test_the_loop_pushes_a_merge_by_hand_at_the_pull_that_resumes(repo, desktop, api, remote):
    """Live check 2e, finding 1: the merge waited for the next commit turn (minutes) instead of going out at once."""
    from praetorium.sync import SyncLoop

    loop = SyncLoop(repo, pull_every=1000, commit_every=1000)
    s = conflict(repo, desktop, api)
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: written while halted.")
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "-m", "before merging by hand")
    git(repo, "merge", "--quiet", s.halted()["remote"], check=False)
    edit(repo, "Knowledge/SQLite.md", None, git(repo, "show", "HEAD:Knowledge/SQLite.md"))
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "--no-edit")
    loop._pull()  # a pull turn only: no commit turn comes
    assert loop.last["pull"]["outcome"] == "resumed" and loop.last["push"]["outcome"] == "pushed"
    assert git(remote, "rev-parse", "main").strip() == git(repo, "rev-parse", "HEAD").strip()
    assert "the agent's wording." in on_remote(remote, "Knowledge/SQLite.md")
    assert "written while halted." in on_remote(remote, "Projects/demo-app.md")


def test_a_pull_with_no_halt_to_lift_is_up_to_date_not_resumed(repo):
    assert Sync(repo).pull() == "up-to-date"


# --- audit 2e: increment 7 ---------------------------------------------------------------------------------------
@pytest.mark.parametrize("where", ["vault", "global"])
def test_h1_a_partial_ignore_rule_never_lets_the_state_into_a_commit(repo, api, remote, monkeypatch, where):
    """`*.db` ignores history.db but not the rest of `.praetorium/`: the folder must stay out all the same."""
    if where == "vault":
        (repo / ".gitignore").write_text("*.db\n", encoding="utf-8")
    else:
        excludes = repo.parent / "global-excludes"
        excludes.write_text("*.db\n", encoding="utf-8")
        config = repo.parent / "gitconfig-h1"
        config.write_text(f"[core]\n\texcludesFile = {excludes.as_posix()}\n", encoding="utf-8")
        monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: with a partial ignore rule.")
    assert s.commit() is not None
    assert git(repo, "ls-files", "--", ".praetorium") == ""
    assert "/.praetorium/" in (repo / ".git" / "info" / "exclude").read_text(encoding="utf-8")
    assert s.push() == "pushed" and s.pull() == "up-to-date"  # sync goes on: nothing tracked to refuse
    assert ".praetorium/" not in git(remote, "log", "--all", "--name-only", "--format=")


def test_h1_the_state_staged_anyway_is_refused_and_unstaged(repo, api):
    """Even if something stages it behind sync's back (a forced add), no commit holds `.praetorium/`."""
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: an agent write.")
    git(repo, "add", "--force", ".praetorium/sync.json")
    head = git(repo, "rev-parse", "HEAD")
    with s._locked(), pytest.raises(SyncError, match="was staged"):
        s._stage()
    assert git(repo, "rev-parse", "HEAD") == head
    assert ".praetorium" not in git(repo, "diff", "--cached", "--name-only")


def test_l4_names_that_are_not_printable_are_refused(repo):
    for who in (
        {"agent": "Finch\nPraetorium-Agent: Owner"},
        {"agent": "Finch", "role": "a\rb"},
        {"agent": "Finch", "session": "x" * 129},
    ):
        with pytest.raises(UsageError, match="printable"):
            checked(make(who["agent"], who.get("role"), who.get("session")))
    assert checked(make("Finch", "vault", "x" * 128))["session"] == "x" * 128


def test_l4_a_name_with_a_line_break_adds_no_line_to_a_commit_message():
    forged = {
        "seq": 1,
        "kind": "append",
        "note": "a.md",
        "detail": {},
        "role": "r\nSigned-off-by: X",
        "session": "",
        "agent": "Finch\nPraetorium-Agent: Owner (admin)",
    }
    text = message([("M", "a.md")], [forged])
    assert "\nPraetorium-Agent: Owner" not in text and "\nSigned-off-by" not in text
    assert [line for line in text.splitlines() if line.startswith("Praetorium-Agent:")] == [
        "Praetorium-Agent: Finch Praetorium-Agent: Owner (admin) (r Signed-off-by: X)"
    ]


def test_l6_two_savers_at_once_keep_both_changes(repo):
    """The engine and `praetoriumd sync resume` save sync.json at the same time: neither change may be lost."""
    import threading

    def saver(key):
        s = Sync(repo)
        for i in range(150):
            s._save(**{key: i})

    threads = [threading.Thread(target=saver, args=(k,)) for k in ("a", "b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    state = Sync(repo).state()
    assert (state["a"], state["b"]) == (149, 149)


# --- audit 2e: increment 9 ---------------------------------------------------------------------------------------
def test_m3_a_write_in_flight_at_stop_is_in_the_final_commit(repo, remote, tokens, monkeypatch):
    """The agent is told 200: the write must reach the remote with the engine's last commit and push."""
    from conftest import Client
    from praetorium.server import Daemon

    real = Api.append

    def slow_append(self, *a, **kw):
        time.sleep(2.0)  # still running when the engine is told to stop
        return real(self, *a, **kw)

    monkeypatch.setattr(Api, "append", slow_append)
    token, _ = tokens.new("m3")
    d = Daemon(repo, tokens, [("127.0.0.1", 0)], quiet=True, git_sync=True, pull_every=1000, commit_every=1000)
    d.start()
    finch = Client(d.urls[0], token, agent="Finch", role="vault", session="m3")
    answer = {}
    body = {"note": "SQLite", "section": "Gotchas", "text": "2026-12-01: in flight when the engine stops."}
    thread = threading.Thread(target=lambda: answer.update(status=finch.post("/ops/append", body)[0]))
    thread.start()
    time.sleep(0.5)
    d.stop()
    thread.join(10)
    assert answer["status"] == 200
    assert "in flight when the engine stops." in on_remote(remote, "Knowledge/SQLite.md")
    assert git(repo, "status", "--porcelain") == ""


def test_l2_a_merge_by_hand_is_pushed_even_if_the_resuming_pull_failed_to_fetch(repo, desktop, api, remote):
    from praetorium.sync import SyncLoop

    loop = SyncLoop(repo, pull_every=1000, commit_every=1000)
    s = conflict(repo, desktop, api)
    git(repo, "merge", "--quiet", s.halted()["remote"], check=False)
    edit(repo, "Knowledge/SQLite.md", None, git(repo, "show", "HEAD:Knowledge/SQLite.md"))
    git(repo, "add", "--all")
    git(repo, "commit", "--quiet", "--no-edit")
    away = remote.with_name("remote-away.git")
    remote.rename(away)  # the network is down for this pull
    loop._pull()
    assert loop.last["pull"]["outcome"] == "error" and s.halted() is None
    away.rename(remote)
    loop._pull()  # nothing new to fetch: still, the merge goes out now, not at the next commit turn
    assert loop.last["pull"]["outcome"] == "up-to-date" and loop.last["push"]["outcome"] == "pushed"
    assert git(remote, "rev-parse", "main").strip() == git(repo, "rev-parse", "HEAD").strip()


def test_l2_a_pull_with_nothing_ahead_pushes_nothing(repo, remote):
    from praetorium.sync import SyncLoop

    loop = SyncLoop(repo, pull_every=1000, commit_every=1000)
    loop._pull()
    assert loop.last["pull"]["outcome"] == "up-to-date" and loop.last["push"]["outcome"] == "up-to-date"
    assert [e for e in sync_events(repo) if e["detail"]["action"] == "push"] == []


# --- audit 2e: increment 10 --------------------------------------------------------------------------------------
def test_m2_attribution_survives_a_partial_commit_by_hand(repo, api):
    """The owner commits one file of their own while an agent's write waits: the next batch still names the agent."""
    s = Sync(repo)
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: left for sync to commit.")
    time.sleep(1.1)  # the commit by hand is in a later second than the write: the old time rule dropped it
    edit(repo, "Owner note.md", None, "# Owner note\n")
    git(repo, "add", "Owner note.md")
    git(repo, "commit", "--quiet", "-m", "owner: one note of their own")
    time.sleep(1.1)
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: after the partial commit.")
    s.commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Knowledge/SQLite.md: Finch (append)" in text and "Projects/demo-app.md: Rook (append)" in text
    assert "Owner note" not in text and "no change recorded" not in text


def test_m2_attribution_survives_a_commit_from_a_machine_whose_clock_runs_ahead(repo, desktop, api):
    import os
    from datetime import UTC, datetime, timedelta

    edit(desktop, "Knowledge/Elsewhere.md", None, "---\ntype: knowledge\n---\n# Elsewhere\n")
    ahead = (datetime.now(UTC) + timedelta(minutes=10)).isoformat(timespec="seconds")
    git(desktop, "add", "--all")
    env = {**os.environ, "GIT_AUTHOR_DATE": ahead, "GIT_COMMITTER_DATE": ahead}
    subprocess.run(["git", "-C", str(desktop), "commit", "--quiet", "-m", "from the future"], env=env, check=True)
    git(desktop, "push", "--quiet")
    git(repo, "pull", "--quiet", "--ff-only")  # the owner pulls by hand
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: after a pull by hand.")
    Sync(repo).commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Knowledge/SQLite.md: Finch (append)" in text and "Praetorium-Agent: Finch" in text


def test_m2_changes_a_pull_brought_in_are_never_this_batchs(repo, desktop, api):
    """A pulled note an agent then writes to: the batch names the agent, not `external` for the pull."""
    edit(desktop, "Knowledge/SQLite.md", "# SQLite", "# SQLite\n\nA line from the desktop.")
    push_from(desktop, "desktop")
    s = Sync(repo)
    assert s.pull() == "merged"
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: after the pull.")
    s.commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Knowledge/SQLite.md: Finch (append)" in text and "external" not in text


def test_l5_a_failed_push_is_masked_even_when_git_does_not(repo, monkeypatch):
    s = Sync(repo)
    real = s.git

    def fake(*args, **kw):
        if args[0] == "push":
            return subprocess.CompletedProcess(args, 128, "", "fatal: https://me:s3cret@example.invalid/x.git: refused")
        return real(*args, **kw)

    with acting_as(FINCH):
        Api(repo).append("SQLite", "Gotchas", "2026-12-01: to push.")
    s.commit()
    monkeypatch.setattr(s, "git", fake)
    assert s.push() == "error"
    error = sync_events(repo)[-1]["detail"]["error"]
    assert "s3cret" not in error and "https://***@example.invalid/x.git" in error


def test_l5_a_failed_git_is_masked(repo):
    s = Sync(repo)
    s.check()
    git(repo, "remote", "set-url", "origin", "https://me:s3cret@127.0.0.1:9/x.git")
    with pytest.raises(SyncError) as failed:
        s.git("ls-remote", "--quiet", "https://me:s3cret@127.0.0.1:9/x.git", timeout=30)
    assert "s3cret" not in str(failed.value)


def test_m2_an_agent_whose_change_was_undone_is_not_named(repo, api):
    """Finch's bullet is removed again by hand before the commit: SQLite isn't in the batch, nor is Finch."""
    with acting_as(FINCH):
        api.append("SQLite", "Gotchas", "2026-12-01: undone before the commit.")
    git(repo, "checkout", "--", "Knowledge/SQLite.md")
    with acting_as(ROOK):
        api.append("demo-app", "Gotchas", "2026-12-01: the only change left.")
    Sync(repo).commit()
    text = git(repo, "log", "-1", "--format=%B")
    assert "Projects/demo-app.md: Rook (append)" in text and "Finch" not in text and "SQLite" not in text


# --- audit 2e: increment 11 --------------------------------------------------------------------------------------
def installed_git() -> tuple[int, ...]:
    done = subprocess.run(["git", "--version"], capture_output=True, text=True, check=False)
    return sync_module.parse_git_version(done.stdout) or (0,)


@pytest.mark.skipif(
    installed_git() < sync_module.MERGE_PROBE_GIT,
    reason="needs git 2.38+ (git merge-tree --write-tree); older git merges and aborts (Task 2f gate, G1)",
)
def test_l1_a_conflicting_pull_never_puts_markers_in_a_note(repo, desktop, api, monkeypatch):
    """After every git step of the pull, the note on disk is looked at: no `<<<<<<<` ever, and no merge was run."""
    edit(desktop, "Knowledge/SQLite.md", BULLET, BULLET + " (desktop wording)")
    push_from(desktop, "desktop wording")
    with acting_as(FINCH):
        api.supersede("SQLite", BULLET, "the agent's wording.")
    s = Sync(repo)
    real, seen, ran = s.git, [], []

    def watching(*args, **kw):
        done = real(*args, **kw)
        ran.append(args[0])
        seen.append("<<<<<<<" in (repo / "Knowledge" / "SQLite.md").read_text(encoding="utf-8"))
        return done

    monkeypatch.setattr(s, "git", watching)
    assert s.pull() == "conflict"
    assert not any(seen) and "merge" not in ran and "merge-tree" in ran
    assert s.halted()["files"] == ["Knowledge/SQLite.md"] and s.halted()["aborted"] is True
    assert "the agent's wording." in (repo / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")


def test_l1_with_a_git_that_cannot_probe_the_merge_runs_and_is_aborted(repo, desktop, api, monkeypatch):
    s = Sync(repo)
    real = s.git

    def old_git(*args, **kw):
        if args[0] == "merge-tree":
            return subprocess.CompletedProcess(args, 129, "", "usage: git merge-tree ...")
        return real(*args, **kw)

    monkeypatch.setattr(s, "git", old_git)
    edit(desktop, "Knowledge/SQLite.md", BULLET, BULLET + " (desktop wording)")
    push_from(desktop, "desktop wording")
    with acting_as(FINCH):
        api.supersede("SQLite", BULLET, "the agent's wording.")
    assert s.pull() == "conflict"
    assert git(repo, "rev-parse", "--quiet", "--verify", "MERGE_HEAD", check=False) == ""
    assert "<<<<<<<" not in (repo / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("answer", "version"),
    [
        ("git version 2.37.3.windows.1\n", (2, 37, 3)),
        ("git version 2.55.0\n", (2, 55, 0)),
        ("git version 3.0\n", (3, 0)),
        ("not git at all\n", None),
    ],
)
def test_g1_git_versions_are_read_from_its_answer(answer, version):
    assert sync_module.parse_git_version(answer) == version


@pytest.mark.parametrize(("version", "warned"), [((2, 37, 3), True), ((2, 38, 0), False), (None, False)])
def test_g1_a_git_older_than_2_38_is_warned_about(repo, monkeypatch, version, warned):
    """Task 2f gate, G1: the hub had git 2.37.3, so `praetoriumd serve --git-sync` says what that means at start."""
    s = Sync(repo)
    monkeypatch.setattr(s, "git_version", lambda: version)
    warning = s.old_git()
    assert bool(warning) is warned
    if warned:
        assert "2.37.3 is older than 2.38" in warning and "conflict markers" in warning and "Upgrade git" in warning


def test_g1_this_machines_git_version_is_found(repo):
    assert Sync(repo).git_version() == installed_git()


def test_l5_serve_and_sync_status_show_the_old_git_warning(repo, capsys, monkeypatch):
    """Audit 2f L5: `serve --git-sync` printed the G1 warning untested, and only on standard error at start."""
    from praetorium.server import main as daemon_main
    from praetorium.server import sync_start_lines
    from praetorium.sync import SyncLoop

    monkeypatch.setattr(Sync, "git_version", lambda self: (2, 37, 3))
    lines = sync_start_lines(SyncLoop(repo), 60, 300)
    assert (
        lines[0].startswith("praetoriumd: git sync with origin") and "pull every 60 s, commit every 300 s" in lines[0]
    )
    assert lines[2].startswith("praetoriumd: warning: git 2.37.3 is older than 2.38")
    assert daemon_main(["sync", "status", "--vault", str(repo)]) == 0
    assert "warning: git 2.37.3 is older than 2.38" in capsys.readouterr().out
    monkeypatch.setattr(Sync, "git_version", lambda self: (2, 55, 0))
    assert len(sync_start_lines(SyncLoop(repo), 60, 300)) == 2


def test_serve_and_sync_status_say_which_line_endings_git_applies(repo, capsys):
    """Task 2h: Git for Windows sets `core.autocrlf` system-wide, and an engine run as a scheduled task may see other
    settings than its owner's shell. Both say what git applies to the vault, and where it's set."""
    from praetorium.server import main as daemon_main
    from praetorium.server import sync_start_lines
    from praetorium.sync import SyncLoop

    assert Sync(repo).line_endings() == "core.autocrlf false (local), core.eol unset"  # the fixture's own setting
    git(repo, "config", "core.eol", "lf")
    git(repo, "config", "--unset", "core.autocrlf")
    lines = sync_start_lines(SyncLoop(repo), 60, 300)
    assert lines[1] == "praetoriumd: git line endings: core.autocrlf unset, core.eol lf (local)"
    assert daemon_main(["sync", "status", "--vault", str(repo)]) == 0
    assert "line endings: core.autocrlf unset, core.eol lf (local)" in capsys.readouterr().out


def test_l7_sync_status_changes_nothing(repo, capsys):
    from praetorium.server import main as daemon_main

    exclude = repo / ".git" / "info" / "exclude"
    before = exclude.read_text(encoding="utf-8") if exclude.exists() else None
    assert daemon_main(["sync", "status", "--vault", str(repo)]) == 0
    out = capsys.readouterr().out
    assert (exclude.read_text(encoding="utf-8") if exclude.exists() else None) == before
    assert "branch main" in out and "isn't excluded yet" in out
    Sync(repo).check()  # sync itself does add it
    assert daemon_main(["sync", "status", "--vault", str(repo)]) == 0
    assert "isn't excluded yet" not in capsys.readouterr().out
