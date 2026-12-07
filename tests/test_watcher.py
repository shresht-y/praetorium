"""The engine's file watcher (watcher.py), Task 2d increment 5."""

import threading
import time

from conftest import Client, events
from praetorium.api import Api
from praetorium.errors import LockTimeout
from praetorium.history import History
from praetorium.server import Daemon
from praetorium.watcher import Watcher


def external(vault) -> list[dict]:
    return [e for e in events(vault, limit=500) if e["kind"] == "external_change"]


def edit(path, old: str, new: str) -> None:
    """Change a file the way an editor would: rewrite it in place."""
    text = path.read_text(encoding="utf-8")
    assert old in text
    path.write_text(text.replace(old, new), encoding="utf-8", newline="")


def wait_for(condition, timeout: float = 5.0, explain=lambda: "") -> None:
    """Poll until `condition()`; on timeout, fail with what `explain()` says about the state (for rare CI flakes)."""
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, f"timed out after {timeout} s. {explain()}"
        time.sleep(0.05)


def test_poll_records_edits_new_notes_and_deletions(vault):
    w = Watcher(vault)
    try:
        assert w.poll() == []
        edit(vault / "Home.md", "# ", "# Edited ")
        assert w.poll() == ["Home.md"]
        (vault / "Knowledge" / "New.md").write_text("---\ntype: knowledge\n---\n# New\n", encoding="utf-8")
        assert w.poll() == ["Knowledge/New.md"]
        assert w.poll() == []  # each change once
        ev = external(vault)
        assert [e["note"] for e in ev] == ["Home.md", "Knowledge/New.md"]
        assert ev[0]["agent"] == "external" and ev[0]["detail"]["source"] == "watcher" and ev[0]["detail"]["hash"]
        with Api(vault) as api:  # a note Praetorium has written: its deletion is reported
            api.append("SQLite", "Gotchas", "2026-11-25: soon gone.")
        w.poll()
        (vault / "Knowledge" / "SQLite.md").unlink()
        assert w.poll() == ["Knowledge/SQLite.md"]
        assert external(vault)[-1]["detail"] == {"hash": None, "source": "watcher", "deleted": True}
    finally:
        w.stop()


def start_check(vault) -> list[str]:
    """What a starting engine reports: the watcher's check for edits made while it was down."""
    w = Watcher(vault)
    try:
        return sorted(w.catch_up())
    finally:
        w.stop()


def test_outside_changes_are_reported_once_across_restarts(vault):
    """An outside change is recorded as an event, not a stored version. The start-up check used to compare files
    with their last stored version only, so every restart reported again each outside edit or deletion of a note
    Praetorium had written (found in the Task 2d live check). It now compares with whichever is newer."""
    with Api(vault) as api:  # stored versions for both notes
        api.append("SQLite", "Gotchas", "2026-11-25: written by an agent.")
        api.set_props("demo-app", {"owner": "Finch"})
    w = Watcher(vault)
    try:
        assert w.poll() == []
        edit(vault / "Knowledge" / "SQLite.md", "written by an agent", "edited by the owner")
        (vault / "Projects" / "demo-app.md").unlink()
        (vault / "Knowledge" / "New.md").write_text("---\ntype: knowledge\n---\n# New\n", encoding="utf-8")
        assert sorted(w.poll()) == ["Knowledge/New.md", "Knowledge/SQLite.md", "Projects/demo-app.md"]
    finally:
        w.stop()
    assert start_check(vault) == []  # the engine restarts: nothing new to report
    assert start_check(vault) == []
    # edited while the engine was down, including a note known only from an outside change: reported once
    edit(vault / "Knowledge" / "New.md", "# New", "# New, edited while down")
    edit(vault / "Knowledge" / "SQLite.md", "edited by the owner", "edited while down")
    assert start_check(vault) == ["Knowledge/New.md", "Knowledge/SQLite.md"]
    assert start_check(vault) == []
    # an outside change older than the last stored version doesn't count: going back to it is a change
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-11-25: the agent again.")
    edit(vault / "Knowledge" / "SQLite.md", "\n- 2026-11-25: the agent again.", "")
    assert start_check(vault) == ["Knowledge/SQLite.md"]
    assert len(external(vault)) == 6


def test_a_note_praetorium_never_stored_is_reported_when_it_goes(vault):
    """Found in the Obsidian part of the Task 2d live check: a new note is created as Untitled.md and renamed a
    second later, and a note known only from outside changes can be renamed away. Deletions were judged against
    stored versions only, so the log showed these notes appearing but never going."""
    w = Watcher(vault)
    try:
        assert w.poll() == []
        (vault / "Untitled.md").write_text("", encoding="utf-8")
        assert w.poll() == ["Untitled.md"]
        (vault / "Untitled.md").rename(vault / "Owner test.md")
        assert sorted(w.poll()) == ["Owner test.md", "Untitled.md"]
        (vault / "Knowledge" / "Old trick.md").unlink()  # in the vault from the start, never written or changed
        assert w.poll() == ["Knowledge/Old trick.md"]
        assert w.poll() == []
        gone = {e["note"]: e["detail"] for e in external(vault) if e["detail"]["hash"] is None}
        deleted = {"hash": None, "source": "watcher", "deleted": True}
        assert gone == {"Untitled.md": deleted, "Knowledge/Old trick.md": deleted}
    finally:
        w.stop()
    assert start_check(vault) == []


def test_going_back_to_the_stored_version_after_an_outside_edit_is_a_change(vault):
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-12-01: stored.")
    path = vault / "Knowledge" / "SQLite.md"
    stored = path.read_bytes()
    w = Watcher(vault)
    try:
        assert w.poll() == []
        edit(path, "stored.", "edited outside.")
        assert w.poll() == ["Knowledge/SQLite.md"]
        path.write_bytes(stored)
        assert w.poll() == ["Knowledge/SQLite.md"]
        assert w.poll() == []
    finally:
        w.stop()
    path.write_bytes(stored.replace(b"stored.", b"edited while down."))
    assert start_check(vault) == ["Knowledge/SQLite.md"]
    path.write_bytes(stored)
    assert start_check(vault) == ["Knowledge/SQLite.md"]
    assert start_check(vault) == []


def test_engine_renames_of_notes_it_never_stored_are_not_external(vault):
    """A rename moves the note's stored versions to the new path, so the old path is known only from the rename
    event, which is recorded under the vault lock like any write."""
    w = Watcher(vault)
    try:
        assert w.poll() == []
        (vault / "Knowledge" / "Outside.md").write_text("---\ntype: knowledge\n---\n# Outside\n", encoding="utf-8")
        assert w.poll() == ["Knowledge/Outside.md"]
        with Api(vault) as api:
            api.rename("Old trick", "Knowledge/Older trick")  # never stored
            api.rename("Outside", "Knowledge/Inside")  # known only from an outside change
        assert w.poll() == []
    finally:
        w.stop()
    assert [e["note"] for e in external(vault)] == ["Knowledge/Outside.md"]
    assert start_check(vault) == []


def test_outside_edits_are_reported_even_when_another_reader_refreshed_the_index_first(vault):
    """Audit H1: the index database is shared, so a write elsewhere or a direct-mode command could refresh it
    before the watcher's poll, and the watcher's own refresh then found nothing to report."""
    w = Watcher(vault)
    try:
        assert w.poll() == []
        edit(vault / "Home.md", "# ", "# Edited ")
        with Api(vault) as api:  # an engine worker writes to another note before the watcher polls
            api.append("SQLite", "Gotchas", "2026-12-01: elsewhere.")
        assert w.poll() == ["Home.md"]
        edit(vault / "Projects" / "demo-app.md", "# ", "# Edited ")
        with Api(vault) as api:  # a direct-mode reader opens (and so refreshes) the index
            api.search("anything")
        assert w.poll() == ["Projects/demo-app.md"]
        assert w.poll() == []
    finally:
        w.stop()
    assert [e["note"] for e in external(vault)] == ["Home.md", "Projects/demo-app.md"]


def test_an_outside_edit_overwritten_by_a_write_before_the_watcher_looks_is_reported_first(vault):
    """Audit M1: an agent's write re-reads the file under the lock and stores the outside text as an unattributed
    baseline; the outside edit must be reported, before the write."""
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-12-01: stored.")
    w = Watcher(vault)
    try:
        assert w.poll() == []
        edit(vault / "Knowledge" / "SQLite.md", "stored.", "edited by the owner.")
        with Api(vault) as api:
            api.append("SQLite", "Gotchas", "2026-12-01: the agent again.")
        assert w.poll() == []  # already reported by the write
    finally:
        w.stop()
    kinds = [e["kind"] for e in events(vault) if e["note"] == "Knowledge/SQLite.md"]
    assert kinds[-2:] == ["external_change", "append"]  # the owner's edit, then the write that kept it
    ext = external(vault)
    assert [e["note"] for e in ext] == ["Knowledge/SQLite.md"] and ext[0]["detail"]["source"] == "write"
    assert start_check(vault) == []


def test_a_rename_reports_outside_edits_to_the_notes_it_rewrites_first(vault):
    """Audit M1, through a rename: it rewrites the moved note and every note linking to it, and must report an
    outside edit to any of them before writing over it."""
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-12-01: stored.")
    w = Watcher(vault)
    try:
        assert w.poll() == []
        edit(vault / "Home.md", "# ", "# Edited ")  # known to Praetorium from this outside change
        assert w.poll() == ["Home.md"]
        edit(vault / "Home.md", "# Edited ", "# Edited again ")  # neither edit seen yet by the watcher
        edit(vault / "Knowledge" / "SQLite.md", "stored.", "edited by the owner.")
        with Api(vault) as api:
            api.rename("SQLite", "Knowledge/SQLite notes")  # moves SQLite, rewrites the link in Home
        assert w.poll() == []
    finally:
        w.stop()
    tail = [(e["kind"], e["note"], e["detail"].get("source")) for e in events(vault)][-3:]
    assert sorted(tail[:2]) == [
        ("external_change", "Home.md", "write"),
        ("external_change", "Knowledge/SQLite.md", "write"),
    ]
    assert tail[2] == ("rename", "Knowledge/SQLite notes.md", None)
    assert start_check(vault) == []


def test_l7_the_watcher_rereads_a_changed_schema(vault):
    """A schema change can skip or unskip folders; the watcher reopens its index with it, and notes entering or
    leaving the index that way aren't reported as outside changes."""
    w = Watcher(vault)
    try:
        assert w.poll() == []
        (vault / ".praetorium").mkdir(exist_ok=True)
        (vault / ".praetorium" / "schema.toml").write_text(
            '[vault]\nskip_dirs = ["Templates", ".obsidian", ".praetorium", ".git", ".trash", "Projects"]\n'
            'active_statuses = ["active"]\ndrafts_folder = "Inbox/drafts"\n',
            encoding="utf-8",
        )
        edit(vault / "Home.md", "# ", "# Edited ")
        assert w.poll() == ["Home.md"]  # Projects/ left the index without being reported as deleted
        assert "Projects/demo-app.md" not in w.index.meta
        assert w.poll() == []
    finally:
        w.stop()


def test_the_watcher_keeps_going_after_an_error(vault, monkeypatch):
    """Audit M2: a vault-lock timeout (or any unexpected error) used to end the watcher thread for good."""
    from praetorium import watcher as watcher_module
    from praetorium.errors import LockTimeout

    real_lock, failures = watcher_module.vault_lock, []

    def flaky_lock(*args, **kwargs):
        if not failures:
            failures.append(1)
            raise LockTimeout("held elsewhere")
        return real_lock(*args, **kwargs)

    monkeypatch.setattr(watcher_module, "vault_lock", flaky_lock)
    logged: list[str] = []
    w = Watcher(vault, interval=0.05, log=logged.append)
    w.start()
    try:
        wait_for(lambda: w._seen is not None)
        edit(vault / "Home.md", "# ", "# Edited ")
        wait_for(lambda: external(vault))
        assert failures and any("held elsewhere" in line for line in logged)
    finally:
        w.stop()
    assert [e["note"] for e in external(vault)] == ["Home.md"]


def test_outside_changes_outlive_the_event_prune(vault):
    """Audit L5: the start-up check reads outside changes and renames from the event log, which is pruned after
    30 days; the newest of each per note must survive, or the change is reported again."""
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-12-01: stored.")
    edit(vault / "Knowledge" / "SQLite.md", "stored.", "edited outside.")
    assert start_check(vault) == ["Knowledge/SQLite.md"]
    edit(vault / "Knowledge" / "SQLite.md", "edited outside.", "edited outside again.")
    assert start_check(vault) == ["Knowledge/SQLite.md"]
    with History(vault) as history:
        history.db.execute("UPDATE versions SET ts = '2019-12-01T00:00:00.000Z'")  # all of it long ago, in order
        history.db.execute("UPDATE events SET ts = '2020-01-01T00:00:00.000Z'")
        history.prune()
        left = history.db.execute("SELECT kind FROM events").fetchall()
    assert left == [("external_change",)]  # only the newest outside change of the note is kept
    assert start_check(vault) == []


def test_a_version_and_an_outside_change_in_the_same_millisecond_both_count(vault, monkeypatch):
    monkeypatch.setattr("praetorium.history.now_iso", lambda: "2026-11-30T00:00:00.000Z")
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-11-30: same moment.")
    with History(vault) as history:
        stored = history.last_hash("Knowledge/SQLite.md")
        history.record_event("external_change", "Knowledge/SQLite.md", None, {"hash": "abc", "source": "watcher"})
        assert history.known_contents()["Knowledge/SQLite.md"] == {stored, "abc"}


def test_writes_through_praetorium_are_not_external(vault):
    """Direct-mode and engine writes store their version under the vault lock, so the watcher never blames them on
    an outside editor, even when it polls in the middle of one."""
    w = Watcher(vault)
    stop = threading.Event()
    flagged: list[str] = []

    polled: list[int] = []

    def keep_polling() -> None:
        while not stop.is_set():
            try:
                flagged.extend(w.poll())
                polled.append(1)
            # on Windows a read can meet a note mid-swap (issue #15), and on a slow machine the vault lock can stay
            # busy past its timeout while the writes go on (CI, Phase 2's PR); the engine's loop retries both
            except (OSError, LockTimeout):
                time.sleep(0.01)

    poller = threading.Thread(target=keep_polling)
    poller.start()
    try:
        with Api(vault) as api:
            for n in range(25):
                api.append("SQLite", "Gotchas", f"2026-11-25: write {n}.")
            api.set_props("demo-app", {"owner": "Finch"})
            api.rename("demo-app", "Projects/Web app")
        stop.set()
        poller.join()
        assert w.poll() == []  # with no writer running, a poll succeeds: retrying can't hide one that always fails
    finally:
        stop.set()
        poller.join()
        w.stop()
    assert polled, "no poll succeeded while the notes were written"
    assert flagged == [] and external(vault) == []


def test_daemon_reports_outside_edits_and_serves_them(vault, tokens):
    tokens.new("t")
    token, _ = tokens.new("c")
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, watch_interval=0.1) as d:
        client = Client(d.urls[0], token, agent="Finch", session="s1")
        assert client.post("/ops/append", {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: ok."})[0] == 200
        before = client.get("/notes/SQLite")[1]["hash"]
        note = vault / "Knowledge" / "SQLite.md"
        edit(note, "WAL mode leaves", "WAL mode (edited in Obsidian) leaves")

        def explain() -> str:  # failed once in a full local run (Task 3a, increment 8); say what the watcher saw
            seen = (d.engine.watcher._seen or {}).get("Knowledge/SQLite.md")
            return (
                f"edit on disk: {'edited in Obsidian' in note.read_text(encoding='utf-8')}; "
                f"watcher baseline: {seen}; last events: "
                f"{[(e['seq'], e['kind'], e['note']) for e in events(vault, limit=8)]}"
            )

        wait_for(lambda: external(vault), explain=explain)
        assert external(vault)[0]["note"] == "Knowledge/SQLite.md"
        _, body = client.get("/search?q=Obsidian")  # readers see the edit
        assert body["results"] and "edited in Obsidian" in body["results"][0]["text"]
        stale = {"note": "SQLite", "section": "Gotchas", "text": "2026-11-25: after.", "if_match": before}
        status, refusal = client.post("/ops/append", stale)
        assert status == 409 and "changed since you read it" in refusal["message"]
        assert client.post("/ops/append", {**stale, "if_match": client.get("/notes/SQLite")[1]["hash"]})[0] == 200
        assert len(external(vault)) == 1  # the engine's own write after the edit isn't external


def test_edits_made_while_the_engine_was_down_are_reported_at_start(vault, tokens):
    tokens.new("t")
    with Api(vault) as api:
        api.append("SQLite", "Gotchas", "2026-11-25: before the outage.")
    edit(vault / "Knowledge" / "SQLite.md", "before the outage", "during the outage")
    with Daemon(vault, tokens, [("127.0.0.1", 0)], quiet=True, watch_interval=0.1):
        wait_for(lambda: external(vault))
    assert [e["note"] for e in external(vault)] == ["Knowledge/SQLite.md"]


def test_a_write_and_an_outside_edit_while_the_watcher_starts_are_both_judged(vault, monkeypatch):
    """At start, the watcher read what the history knew, then looked at the files and took that look as its
    baseline. A note the history had no record of yet, written through Praetorium and then edited outside in
    between, went into the baseline unjudged, and the edit was never reported (CI flake in
    `test_daemon_reports_outside_edits_and_serves_them`, Task 3a). The baseline must never be newer than what was
    judged."""
    w = Watcher(vault)
    real = History.known_contents
    landed = []

    def known_then_activity(self, paths=None):
        result = real(self, paths)
        if not landed:  # once, while catch_up runs: the engine's first write, then an editor's
            landed.append(True)
            with Api(vault) as api:
                api.append("SQLite", "Gotchas", "2026-11-25: through Praetorium.")
            edit(vault / "Knowledge" / "SQLite.md", "WAL mode leaves", "WAL mode (edited in Obsidian) leaves")
        return result

    monkeypatch.setattr(History, "known_contents", known_then_activity)
    try:
        w.catch_up()
        monkeypatch.setattr(History, "known_contents", real)
        assert landed
        w.poll()
        assert [e["note"] for e in external(vault)] == ["Knowledge/SQLite.md"]  # the edit, once; not the write
    finally:
        w.stop()
