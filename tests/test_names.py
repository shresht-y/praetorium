"""Task 2g: a rename or a new note never takes a name another note already has, unless the caller asks."""

import json
import os

import pytest

from conftest import events, read
from praetorium import store as store_module
from praetorium.client import _error as client_error
from praetorium.errors import LeaseHeld, StoppedPartway, WriteRefused
from praetorium.history import History
from praetorium.index import VaultIndex, open_index
from praetorium.leases import scope_for
from praetorium.links import Resolver
from praetorium.names import SharedName
from praetorium.schema import load_schema
from praetorium.store import Store

WREN = {"agent": "Wren", "role": "vault", "session": "task-2"}

TODAY = "2026-12-04"


@pytest.fixture
def store(vault, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    index = open_index(vault, load_schema(vault))
    yield Store(vault, index.schema, index)
    index.close()


def texts(vault):
    return {p.relative_to(vault).as_posix(): read(p) for p in vault.rglob("*.md")}


def changes(exc: SharedName) -> set[tuple[str, int, str, str]]:
    return {(ln.note, ln.line, ln.target, ln.change) for ln in exc.links}


def refused(vault, op: str) -> dict:
    last = events(vault)[-1]
    assert (last["kind"], last["detail"]["op"]) == ("refused", op)
    return last


# --- Resolver.ambiguous ----------------------------------------------------------------------------------------
@pytest.mark.parametrize(
    "files, target, expected",
    [
        (["A/Notes.md", "B/Notes.md"], "Notes", True),
        (["A/Notes.md", "B/Notes.md"], "notes.md", True),  # case and the extension don't matter
        (["A/Notes.md", "B/Notes.md"], "A/Notes", False),  # a path from the vault root
        (["A/Notes.md", "B/Notes.md"], "/A/Notes", False),
        (["A/Notes.md", "B/Notes.md"], "./Notes", False),  # relative to the source: a path, not a name
        (["Notes.md", "A/Notes.md"], "Notes", False),  # the root note's path is its name
        (["A/B/N.md", "C/B/N.md"], "B/N", True),  # a partial path two notes end with
        (["A/B/N.md", "C/D/N.md"], "B/N", False),
        (["A/Notes.md"], "Notes", False),
        (["A/Notes.md", "B/Notes.md"], "Other", False),  # unresolved
        (["A/Notes.md", "B/Notes.md"], "", False),
    ],
)
def test_a_target_is_ambiguous_when_several_files_end_with_it(files, target, expected):
    assert Resolver(files).ambiguous(target) is expected


# --- refusals ----------------------------------------------------------------------------------------------------
def test_create_refuses_a_name_another_note_has(vault, store):
    before = texts(vault)
    with pytest.raises(SharedName) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY)
    exc = caught.value
    assert exc.notes == ["Knowledge/SQLite.md"] and exc.path == "Projects/SQLite.md"
    # a new Projects/SQLite.md would take over both [[SQLite]] links: the shorter path, and next to demo-app
    assert changes(exc) == {("Home.md", 11, "SQLite", "captured"), ("Projects/demo-app.md", 19, "SQLite", "captured")}
    message = str(exc)
    assert "Projects/SQLite.md would share its name with Knowledge/SQLite.md" in message
    assert "2 links to it would reach the new note instead: Home.md (1), Projects/demo-app.md (1)" in message
    assert "Pick another name, or rerun with --shared-name" in message
    assert texts(vault) == before
    assert refused(vault, "create")["detail"]["reason"] == message
    assert exc.to_json()["links"][0] == {
        "note": "Home.md",
        "line": 11,
        "target": "SQLite",
        "dest": "Knowledge/SQLite.md",
        "change": "captured",
    }


def test_a_name_that_differs_only_by_case_is_the_same_name(vault, store):
    with pytest.raises(SharedName, match=r"Projects/sqlite\.md would share its name with Knowledge/SQLite\.md"):
        store.create("project", "sqlite", props={"summary": "s"}, today=TODAY)
    assert not (vault / "Projects" / "sqlite.md").exists()


def test_draft_refuses_a_name_another_note_has(vault, store):
    before = texts(vault)
    with pytest.raises(SharedName) as caught:
        store.create("knowledge", "SQLite", draft=True, body="# SQLite\n", today=TODAY)
    # Knowledge/SQLite.md keeps the links (the shorter path), but only through the tie-break
    assert changes(caught.value) == {
        ("Home.md", 11, "SQLite", "ambiguous"),
        ("Projects/demo-app.md", 19, "SQLite", "ambiguous"),
    }
    assert "2 links to it would depend on Obsidian's tie-break" in str(caught.value)
    assert texts(vault) == before
    refused(vault, "draft")


def test_rename_refuses_a_name_another_note_has(vault, store):
    before = texts(vault)
    with pytest.raises(SharedName) as caught:
        store.rename("Old trick", "Projects/SQLite")
    assert caught.value.notes == ["Knowledge/SQLite.md"]
    assert {(n, change) for n, _, _, change in changes(caught.value)} == {
        ("Home.md", "captured"),
        ("Projects/demo-app.md", "captured"),
    }
    assert texts(vault) == before
    refused(vault, "rename")


def test_a_shared_name_is_refused_even_when_no_link_would_change(vault, store):
    # nothing links to Knowledge/Old trick.md
    with pytest.raises(SharedName) as caught:
        store.create("knowledge", "Old trick", draft=True, body="# Old trick\n", today=TODAY)
    assert caught.value.links == []
    assert "No link would change today, but any [[Old trick]] written later would be ambiguous" in str(caught.value)
    assert not (vault / "Inbox").exists()


def test_g1_a_name_a_root_note_has_says_which_note_short_links_keep_reaching(vault, store):
    """A note at the vault root is reached by its path from anywhere: [[Home]] can't become ambiguous; links to the
    other note need its full path (2g live check, G1)."""
    with pytest.raises(SharedName) as caught:
        store.rename("Old trick", "Knowledge/Home")  # [[Home|the catalog]] in SQLite's frontmatter stays as it is
    message = str(caught.value)
    assert caught.value.links == [] and "ambiguous" not in message.split("Pick another name", maxsplit=1)[0]
    assert (
        "No link would change today: [[Home]] keeps reaching Home.md, at the vault root, and a link to "
        "Knowledge/Home.md will need its full path." in message
    )
    with pytest.raises(
        SharedName,
        match=r"\[\[Old trick\]\] will reach Old trick\.md, at the vault root, and a link "
        r"to Knowledge/Old trick\.md will need its full path",
    ):
        store.create("moc", "Old trick", props={"summary": "s"}, today=TODAY)


def test_g3_the_refusal_names_the_flag_and_the_tools_argument(store):
    with pytest.raises(SharedName) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY)
    assert "rerun with --shared-name (the tools' `shared_name`)" in str(caught.value)


def test_several_notes_with_the_name_are_all_named(vault, store):
    (vault / "Archive").mkdir()
    (vault / "Archive" / "SQLite.md").write_text("# old\n", encoding="utf-8")
    store.index.refresh()
    with pytest.raises(SharedName) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY)
    assert caught.value.notes == ["Archive/SQLite.md", "Knowledge/SQLite.md"]
    assert "would share its name with Archive/SQLite.md, Knowledge/SQLite.md" in str(caught.value)


# --- what isn't a shared name ------------------------------------------------------------------------------------
def test_a_note_in_a_skipped_folder_does_not_count(vault, store):
    assert (vault / "Templates" / "Knowledge.md").exists()  # never indexed
    result = store.create("project", "Knowledge", props={"summary": "s"}, today=TODAY)
    assert result.path == "Projects/Knowledge.md"


def test_an_attachment_with_the_name_does_not_count(vault, store):
    (vault / "Projects" / "diagram.png").write_bytes(b"\x89PNG")
    store.index.refresh()
    assert store.create("knowledge", "diagram", props={"summary": "s"}, today=TODAY).path == "Knowledge/diagram.md"


def test_renaming_a_note_to_its_own_name_in_another_case_is_allowed(vault, store):
    result = store.rename("Old trick", "Knowledge/old trick")
    assert result.new == "Knowledge/old trick.md"


def test_unshared_renames_and_creates_are_unchanged(vault, store):
    assert store.create("knowledge", "Fresh", props={"summary": "s"}, today=TODAY).path == "Knowledge/Fresh.md"
    assert store.rename("Fresh", "Knowledge/Fresher").new == "Knowledge/Fresher.md"


# --- with --shared-name ------------------------------------------------------------------------------------------
REF = (
    '---\nrelated: ["[[Notes]]"]\n---\n'
    "- [[Notes]], [[Notes#Part|alias]], ![[Notes]], [x](Notes.md#Part) and [[notes.md]]\n"
    "| [[Notes\\|in a table]] |\n"
    "- already full: [[Archive/Notes]], relative: [r](./Archive/Notes.md), another name: [[Index]]\n"
)
REF_QUALIFIED = (
    '---\nrelated: ["[[Archive/Notes]]"]\n---\n'
    "- [[Archive/Notes]], [[Archive/Notes#Part|alias]], ![[Archive/Notes]], [x](Archive/Notes.md#Part) and "
    "[[Archive/Notes.md]]\n"
    "| [[Archive/Notes\\|in a table]] |\n"
    "- already full: [[Archive/Notes]], relative: [r](./Archive/Notes.md), another name: [[Index]]\n"
)


@pytest.fixture
def shared(vault, store):
    """Archive/Notes.md, linked from Ref.md in every form; two notes already called Index, which no write here
    should touch."""
    for path, text in {
        "Archive/Notes.md": "# archived notes\n\n## Part\n",
        "Ref.md": REF,
        "A/Index.md": "# a\n",
        "B/Index.md": "# b\n",
    }.items():
        (vault / path).parent.mkdir(parents=True, exist_ok=True)
        (vault / path).write_text(text, encoding="utf-8", newline="")
    store.index.refresh()
    return store


def reached(store, moved: tuple[str, str] | None = None) -> dict[tuple[str, int], str | None]:
    """Where every link goes: (note, nth link in it) -> destination, a moved note's old path read as its new one."""
    store.index.refresh()
    old, new = moved or ("", "")
    out: dict[tuple[str, int], str | None] = {}
    seen: dict[str, int] = {}
    for link in store.index.all_links():
        src = new if link.src == old else link.src
        seen[src] = seen.get(src, -1) + 1
        out[(src, seen[src])] = new if link.dest == old else link.dest
    return out


def last_event(vault, kind: str) -> dict:
    last = events(vault)[-1]
    assert last["kind"] == kind
    return last["detail"]


def test_rename_with_the_flag_qualifies_links_as_obsidian_does(vault, shared):
    before = reached(shared, ("Knowledge/SQLite.md", "Knowledge/Notes.md"))
    result = shared.rename("SQLite", "Knowledge/Notes", shared_name=True)
    assert read(vault / "Ref.md") == REF_QUALIFIED  # heading, alias, embed mark, `.md` and `\|` kept
    assert "- [[Knowledge/Notes]]: lessons about SQLite." in read(vault / "Home.md")  # links to the moved note too
    assert "- [[Knowledge/Notes]]" in read(vault / "Projects" / "demo-app.md")
    assert reached(shared) == before  # every link reaches the same note as before
    assert set(result.rewritten) == {"Home.md", "Projects/demo-app.md", "Ref.md"}
    detail = last_event(vault, "rename")
    assert detail["shared_name"] is True and detail["links"] == result.links == 9


def test_create_with_the_flag_qualifies_the_links_it_would_capture(vault, store):
    before = reached(store)
    result = store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)
    assert result.path == "Projects/SQLite.md" and (vault / result.path).exists()
    assert "- [[Knowledge/SQLite]]: lessons about SQLite." in read(vault / "Home.md")
    assert "- [[Knowledge/SQLite]]" in read(vault / "Projects" / "demo-app.md")
    after = reached(store)
    assert {key: after[key] for key in before} == before
    detail = last_event(vault, "create")
    assert detail["shared_name"] is True and detail["links"] == 2
    assert detail["rewritten"] == ["Home.md", "Projects/demo-app.md"]
    with History(vault) as history:
        assert [v.op for v in history.versions("Home.md")][:2] == ["create", "baseline"]


def test_draft_with_the_flag_qualifies_the_links_it_would_make_ambiguous(vault, shared):
    before = reached(shared)
    result = shared.create("knowledge", "Notes", draft=True, body="# Notes\n", today=TODAY, shared_name=True)
    assert result.path == "Inbox/drafts/Notes.md"
    assert read(vault / "Ref.md") == REF_QUALIFIED
    after = reached(shared)
    assert {key: after[key] for key in before} == before
    detail = last_event(vault, "draft")
    assert detail["shared_name"] is True and detail["review"] is False and detail["rewritten"] == ["Ref.md"]


def test_a_create_the_schema_refuses_rewrites_nothing(vault, store):
    before = texts(vault)
    with pytest.raises(WriteRefused, match="belongs in"):
        store.create("knowledge", "SQLite", props={"summary": "s"}, folder="Projects", shared_name=True)
    assert texts(vault) == before


def test_a_create_waits_for_no_one_else_holding_a_note_it_would_rewrite(vault, store):
    store.leases.acquire(scope_for(store.index.note("Home.md")), who=WREN)
    before = texts(vault)
    with pytest.raises(LeaseHeld) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)
    assert texts(vault) == before
    assert refused(vault, "create")["detail"]["cause"] == "lease"
    # G2 (2g live check): create takes no --wait, so its refusal doesn't suggest one
    assert "Home.md is being edited by Wren" in str(caught.value) and "--wait" not in str(caught.value)
    assert str(caught.value).endswith("Try again once it is free.") and caught.value.holders


def test_g2_other_writes_still_suggest_wait(vault, store):
    store.leases.acquire(scope_for(store.index.note("Home.md")), who=WREN)
    with pytest.raises(LeaseHeld, match="Retry with --wait SECONDS"):  # set-props takes --wait: the hint stays
        store.set_props("Home", {"tags": ["x"]})


def test_the_flag_changes_nothing_for_a_name_no_other_note_has(vault, shared):
    before = texts(vault)
    result = shared.create("knowledge", "Fresh", props={"summary": "s"}, today=TODAY, shared_name=True)
    assert texts(vault) == {**before, result.path: read(vault / result.path)}
    assert "shared_name" not in last_event(vault, "create")
    shared.rename("Fresh", "Knowledge/Fresher", shared_name=True)
    assert "shared_name" not in last_event(vault, "rename")


# --- audit 2g: partial failures and the schema -----------------------------------------------------------------
REAL_WRITE = store_module.atomic_write


def held_open(monkeypatch, name: str) -> None:
    """Every write to a file called `name` fails, as when another program holds it open."""

    def write(path, text):
        if path.name == name:
            raise WriteRefused(f"{name} stayed locked by another program, so it wasn't written.")
        REAL_WRITE(path, text)

    monkeypatch.setattr(store_module, "atomic_write", write)


def ops(vault, path: str) -> list[str]:
    with History(vault) as history:
        return [v.op for v in history.versions(path)]


def test_m2_a_shared_name_create_that_fails_partway_says_what_it_rewrote(vault, store, monkeypatch):
    before, reach = texts(vault), reached(store)
    held_open(monkeypatch, "demo-app.md")
    with pytest.raises(StoppedPartway) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)
    message = str(caught.value)
    assert message.startswith("The create stopped partway: demo-app.md stayed locked by another program")
    assert "qualified the links in 1 of 2 notes: Home.md. Those links still reach the same notes" in message
    assert "Projects/SQLite.md wasn't written, so running it again is safe" in message
    after = texts(vault)
    assert {p for p in after if after[p] != before.get(p)} == {"Home.md"}  # and no new note
    assert reached(store) == reach
    assert ops(vault, "Home.md")[0] == "create" and "create" not in ops(vault, "Projects/demo-app.md")
    detail = refused(vault, "create")["detail"]
    assert detail["rewritten"] == ["Home.md"] and detail["reason"] == message
    # running it again finishes the job
    monkeypatch.setattr(store_module, "atomic_write", REAL_WRITE)
    result = store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)
    assert result.rewritten == ["Projects/demo-app.md"]
    now = reached(store)
    assert {key: now[key] for key in reach} == reach


def test_m2_a_rename_that_fails_partway_says_what_it_rewrote(vault, shared, monkeypatch):
    reach = reached(shared)
    held_open(monkeypatch, "demo-app.md")
    with pytest.raises(WriteRefused) as caught:
        shared.rename("SQLite", "Knowledge/Notes", shared_name=True)
    message = str(caught.value)
    assert message.startswith("The rename stopped partway: demo-app.md stayed locked by another program")
    assert (
        "Knowledge/SQLite.md is now Knowledge/Notes.md, and the links in 1 of 3 notes were rewritten: Home.md. "
        "The links in Projects/demo-app.md, Ref.md weren't: rename it back with "
        '`prae rename "Knowledge/Notes.md" "Knowledge/SQLite.md"`'
    ) in message
    assert ops(vault, "Home.md")[0] == "rename" and "rename" not in ops(vault, "Projects/demo-app.md")
    done, stop = events(vault)[-2:]
    assert done["kind"] == "rename" and done["detail"]["rewritten"] == ["Home.md"]
    assert done["detail"]["stopped_partway"] is True
    assert (stop["kind"], stop["detail"]["op"], stop["detail"]["reason"]) == ("refused", "rename", message)
    # the advice works: renamed back, every link reaches the note it reached before
    monkeypatch.setattr(store_module, "atomic_write", REAL_WRITE)
    shared.rename("Knowledge/Notes.md", "Knowledge/SQLite.md")
    assert reached(shared) == reach


# --- issue #14: an outside edit after the index's refresh is kept, not written over -------------------------------
OUTSIDE = "- 2026-12-06: edited in Obsidian while the write was planned.\n"


def edit_after_planning(monkeypatch, name: str, path, times: int = 1) -> None:
    """Make `store.<name>` (a planner) append a line to `path` once it has planned, the first `times` calls: an
    outside editor saving the note between the index's refresh and the write."""
    real = getattr(store_module, name)
    calls = []

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        calls.append(1)
        if len(calls) <= times:
            with open(path, "a", encoding="utf-8", newline="") as f:
                f.write(OUTSIDE.replace("planned.", f"planned ({len(calls)})."))
        return plan

    monkeypatch.setattr(store_module, name, planner)


def outside_changes(vault, path: str) -> list[dict]:
    return [e for e in events(vault, limit=500) if e["kind"] == "external_change" and e["note"] == path]


@pytest.mark.parametrize("op", ["rename", "create"])
def test_issue14_an_outside_edit_made_while_links_are_planned_is_kept_and_recorded(vault, store, monkeypatch, op):
    demo = vault / "Projects" / "demo-app.md"
    store.append("demo-app", "Decisions", "2026-12-06: written through Praetorium.")  # so its history knows it
    edit_after_planning(monkeypatch, "plan_rename" if op == "rename" else "plan_new_note", demo)
    if op == "rename":
        store.rename("SQLite", "Knowledge/Notes")
        link = "- [[Notes]]\n"
    else:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)
        link = "- [[Knowledge/SQLite]]\n"
    text = read(demo)
    assert "edited in Obsidian while the write was planned (1)." in text  # the edit is kept
    assert link in text  # and the link is rewritten all the same
    recorded = outside_changes(vault, "Projects/demo-app.md")
    assert len(recorded) == 1 and recorded[0]["detail"]["source"] == "write"  # before the write's own version
    with History(vault) as history:
        latest = history.versions("Projects/demo-app.md")[0]
        assert latest.op == op and history.text(latest.hash) == text  # the version holds what is on disk


def test_issue14_an_outside_edit_to_the_note_being_renamed_moves_with_it(vault, store, monkeypatch):
    store.append("SQLite", "Reference", "2026-12-06: written through Praetorium.")
    edit_after_planning(monkeypatch, "plan_rename", vault / "Knowledge" / "SQLite.md")
    store.rename("SQLite", "Knowledge/Notes")
    assert "edited in Obsidian while the write was planned (1)." in read(vault / "Knowledge" / "Notes.md")
    assert len(outside_changes(vault, "Knowledge/SQLite.md")) == 1


def test_issue14_a_note_that_keeps_changing_while_links_are_planned_is_refused(vault, store, monkeypatch):
    demo = vault / "Projects" / "demo-app.md"
    edit_after_planning(monkeypatch, "plan_rename", demo, times=store_module.PLAN_TRIES)
    with pytest.raises(WriteRefused) as caught:
        store.rename("SQLite", "Knowledge/Notes")
    message = str(caught.value)
    assert message == (
        "Projects/demo-app.md kept changing on disk while the rename was planned. Nothing was written; try again."
    )
    assert (vault / "Knowledge" / "SQLite.md").exists() and not (vault / "Knowledge" / "Notes.md").exists()
    assert "- [[SQLite]]\n" in read(demo)
    assert refused(vault, "rename")["detail"]["reason"] == message


# --- the Phase 2 gate audit (docs/reviews/2026-12-06-phase-2-gate-audit.md) ---------------------------------------
def outside_edit(path, line: str = OUTSIDE) -> None:
    with open(path, "a", encoding="utf-8", newline="") as f:
        f.write(line)


def rename_or_create(store, op: str) -> None:
    if op == "rename":
        store.rename("SQLite", "Knowledge/Notes")
    else:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)


def nothing_done(vault, op: str) -> None:
    """The rename or create left no trace in the vault: nothing moved, nothing created, every link as it was."""
    assert (vault / "Knowledge" / "SQLite.md").exists() and not (vault / "Knowledge" / "Notes.md").exists()
    assert not (vault / "Projects" / "SQLite.md").exists()
    assert "- [[SQLite]]: lessons about SQLite.\n" in read(vault / "Home.md")
    assert "- [[SQLite]]\n" in read(vault / "Projects" / "demo-app.md")
    assert refused(vault, op)


@pytest.mark.parametrize("op", ["rename", "create"])
def test_m1_an_edit_after_the_plan_was_checked_refuses_the_write_before_anything_is_written(
    vault, store, monkeypatch, op
):
    demo = vault / "Projects" / "demo-app.md"
    real = store.leases.admit  # runs after the plan's check, before the first write

    def admit(*args, **kwargs):
        outside_edit(demo)
        return real(*args, **kwargs)

    monkeypatch.setattr(store.leases, "admit", admit)
    with pytest.raises(WriteRefused) as caught:
        rename_or_create(store, op)
    assert str(caught.value) == (
        f"Projects/demo-app.md changed on disk while the {op} was being written. Nothing was written; try again."
    )
    assert OUTSIDE in read(demo)
    nothing_done(vault, op)


@pytest.mark.parametrize("op", ["rename", "create"])
def test_m1_an_edit_after_other_notes_were_rewritten_stops_the_write_partway_and_is_kept(vault, store, monkeypatch, op):
    demo = vault / "Projects" / "demo-app.md"
    store.append("demo-app", "Decisions", "2026-12-06: written through Praetorium.")  # so its history knows it

    def write(path, text):
        REAL_WRITE(path, text)
        if path.name == "Home.md":  # rewritten first; demo-app.md is next
            outside_edit(demo)

    monkeypatch.setattr(store_module, "atomic_write", write)
    with pytest.raises(WriteRefused) as caught:
        rename_or_create(store, op)
    message = str(caught.value)
    assert message.startswith(
        f"The {op} stopped partway: Projects/demo-app.md changed on disk just before it was rewritten, so it was "
        "left as it is."
    )
    text = read(demo)
    assert OUTSIDE in text and "- [[SQLite]]\n" in text  # kept, links untouched
    assert len(outside_changes(vault, "Projects/demo-app.md")) == 1


def test_m1_an_edit_to_the_note_being_renamed_after_the_check_moves_it_back_unchanged(vault, store, monkeypatch):
    note = vault / "Knowledge" / "SQLite.md"
    # a link to itself, which the move rewrites, so the moved note is written as well as moved
    note.write_text(read(note) + "\nSee [[SQLite#Reference]].\n", encoding="utf-8", newline="")
    store.index.refresh()
    real = store.leases.moved

    def moved(old, new):  # runs after the check, just before the move
        if old == "Knowledge/SQLite.md":
            outside_edit(note)
        return real(old, new)

    monkeypatch.setattr(store.leases, "moved", moved)
    with pytest.raises(WriteRefused, match=r"^Knowledge/SQLite\.md changed on disk while the rename was being"):
        store.rename("SQLite", "Knowledge/Notes")
    assert OUTSIDE in read(note) and "See [[SQLite#Reference]]." in read(note)
    assert not (vault / "Knowledge" / "Notes.md").exists()


def test_m2_an_edit_the_watcher_indexed_while_the_rename_was_planned_is_kept(vault, store, monkeypatch):
    note = vault / "Knowledge" / "SQLite.md"
    store.append("SQLite", "Reference", "2026-12-06: written through Praetorium.")
    watcher = open_index(vault, load_schema(vault))  # another connection to the same index: the engine's watcher
    real, calls = store_module.plan_rename, []

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        calls.append(1)
        if len(calls) == 1:
            outside_edit(note)
            watcher.refresh()
        return plan

    monkeypatch.setattr(store_module, "plan_rename", planner)
    try:
        store.rename("SQLite", "Knowledge/Notes")
    finally:
        watcher.close()
    assert OUTSIDE in read(vault / "Knowledge" / "Notes.md")
    assert len(calls) == 2  # planned again on the edited text


def test_m2_the_note_being_renamed_is_written_from_the_text_its_plan_was_checked_against(vault, store, monkeypatch):
    note = vault / "Knowledge" / "SQLite.md"
    note.write_text(read(note) + "\nSee [[SQLite#Reference]].\n", encoding="utf-8", newline="")  # rewritten on moving
    store.index.refresh()
    real, reads = store_module.read_text, []

    def read_text(path):
        if path.name == "SQLite.md":
            reads.append(1)
            if len(reads) == 2:  # the plan's check was the first read: an edit lands before the next one
                outside_edit(note)
        return real(path)

    monkeypatch.setattr(store_module, "read_text", read_text)
    with pytest.raises(WriteRefused, match=r"^Knowledge/SQLite\.md changed on disk while the rename was being written"):
        store.rename("SQLite", "Knowledge/Notes")
    assert OUTSIDE in read(note)


def test_m3_a_plan_reads_link_positions_and_text_from_one_snapshot(vault, store, monkeypatch):
    demo = vault / "Projects" / "demo-app.md"
    watcher = open_index(vault, load_schema(vault))
    real_note, done = VaultIndex.note, []

    def note(self, path):
        if path == "Projects/demo-app.md" and self is store.index and not done:
            done.append(1)  # between reading the links and reading the text: a line above them, indexed elsewhere
            text = read(demo).replace("# demo-app\n", "# demo-app\n\nA line added in Obsidian.\n", 1)
            demo.write_text(text, encoding="utf-8", newline="")
            watcher.refresh()
        return real_note(self, path)

    monkeypatch.setattr(VaultIndex, "note", note)
    try:
        result = store.rename("SQLite", "Knowledge/Notes")
    finally:
        watcher.close()
    text = read(demo)
    assert "A line added in Obsidian." in text and "- [[Notes]]\n" in text and "[[SQLite]]" not in text
    assert "Projects/demo-app.md" in result.rewritten


def test_l1_a_note_that_cannot_be_read_for_a_moment_is_planned_again(vault, store, monkeypatch):
    real, refusals = store_module.read_text, []

    def read_text(path):
        if path.name == "demo-app.md" and len(refusals) < 1:
            refusals.append(1)
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(store_module, "read_text", read_text)
    store.rename("SQLite", "Knowledge/Notes")
    assert refusals and "- [[Notes]]\n" in read(vault / "Projects" / "demo-app.md")


def test_l1_a_note_that_stays_unreadable_is_refused_with_an_event(vault, store, monkeypatch):
    real = store_module.read_text

    def read_text(path):
        if path.name == "demo-app.md":
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(store_module, "read_text", read_text)
    with pytest.raises(WriteRefused, match=r"^Projects/demo-app\.md kept changing on disk while the rename"):
        store.rename("SQLite", "Knowledge/Notes")
    nothing_done(vault, "rename")


def test_l2_an_edit_that_keeps_the_size_and_time_is_still_seen(vault, store, monkeypatch):
    demo = vault / "Projects" / "demo-app.md"
    stamp = demo.stat()
    real, calls = store_module.plan_rename, []

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        calls.append(1)
        if len(calls) == 1:  # same length, same modification time: only a forced re-read finds it
            demo.write_text(
                read(demo).replace("concurrent writers", "concurrent readers"), encoding="utf-8", newline=""
            )
            os.utime(demo, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        return plan

    monkeypatch.setattr(store_module, "plan_rename", planner)
    store.rename("SQLite", "Knowledge/Notes")
    text = read(demo)
    assert "concurrent readers" in text and "- [[Notes]]\n" in text


def test_l2_a_rewritten_note_deleted_while_planned_drops_out(vault, store, monkeypatch):
    real, calls = store_module.plan_rename, []

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        calls.append(1)
        if len(calls) == 1:
            (vault / "Projects" / "demo-app.md").unlink()
        return plan

    monkeypatch.setattr(store_module, "plan_rename", planner)
    result = store.rename("SQLite", "Knowledge/Notes")
    assert result.rewritten == ["Home.md"] and not (vault / "Projects" / "demo-app.md").exists()


def test_l2_the_note_being_renamed_deleted_while_planned_is_refused(vault, store, monkeypatch):
    real = store_module.plan_rename

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        (vault / "Knowledge" / "SQLite.md").unlink(missing_ok=True)
        return plan

    monkeypatch.setattr(store_module, "plan_rename", planner)
    with pytest.raises(LookupError, match=r"No note at 'Knowledge/SQLite\.md'"):
        store.rename("SQLite", "Knowledge/Notes")
    assert not (vault / "Knowledge" / "Notes.md").exists()
    assert "- [[SQLite]]\n" in read(vault / "Projects" / "demo-app.md")
    assert refused(vault, "rename")


def test_l2_a_replan_that_adds_a_note_checks_its_lease(vault, store, monkeypatch):
    trick = vault / "Knowledge" / "Old trick.md"
    store.leases.acquire(scope_for(store.index.note("Knowledge/Old trick.md")), who=WREN)
    real, calls = store_module.plan_rename, []

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        calls.append(1)
        if len(calls) == 1:  # one edit makes the plan stale, another gives a note it skipped a link to rewrite
            outside_edit(vault / "Projects" / "demo-app.md")
            outside_edit(trick, "\n- See [[SQLite]].\n")
        return plan

    monkeypatch.setattr(store_module, "plan_rename", planner)
    with pytest.raises(LeaseHeld, match=r"Old trick\.md is being edited by Wren"):
        store.rename("SQLite", "Knowledge/Notes")
    assert (vault / "Knowledge" / "SQLite.md").exists() and "See [[SQLite]]." in read(trick)


def test_l2_a_replan_that_drops_a_note_leaves_it_alone(vault, store, monkeypatch):
    demo = vault / "Projects" / "demo-app.md"
    real, calls = store_module.plan_rename, []

    def planner(*args, **kwargs):
        plan = real(*args, **kwargs)
        calls.append(1)
        if len(calls) == 1:  # the only link to the note goes
            demo.write_text(
                read(demo).replace("- [[SQLite]]\n", "- nothing linked here\n"), encoding="utf-8", newline=""
            )
        return plan

    monkeypatch.setattr(store_module, "plan_rename", planner)
    result = store.rename("SQLite", "Knowledge/Notes")
    assert result.rewritten == ["Home.md"] and "- nothing linked here\n" in read(demo)


@pytest.mark.parametrize("op", ["create", "rename"])
def test_l1_a_link_rewrite_that_would_break_a_schema_rule_writes_nothing(vault, store, op):
    # a summary at the limit, holding a link that would be qualified: [[SQLite]] -> [[Knowledge/SQLite]]
    limit = store.schema.summary_max_chars
    summary = "See [[SQLite]]. " + "x" * (limit - len("See [[SQLite]]. "))
    tips = f"---\ntype: knowledge\nstatus: active\nsummary: {summary}\n---\n# Tips\n\n- [[SQLite]] tips.\n"
    (vault / "Knowledge" / "Tips.md").write_text(tips, encoding="utf-8", newline="")
    store.index.refresh()
    before = texts(vault)
    with pytest.raises(WriteRefused) as caught:
        if op == "create":
            store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)
        else:
            store.rename("demo-app", "Projects/SQLite", shared_name=True)
    message = str(caught.value)
    assert message.startswith("Rewriting the links in Knowledge/Tips.md would break a schema rule there: ")
    assert f"The summary has {limit + 10} characters; the limit is {limit}." in message
    assert "Nothing was written." in message
    assert texts(vault) == before
    assert refused(vault, op)["detail"]["reason"] == message


def test_l1_a_bullet_that_already_breaks_a_rule_still_has_its_link_qualified(vault, store):
    # `- [[SQLite]]` in demo-app has no date: it broke a rule before, and breaks it no more often once qualified
    assert "\n- [[SQLite]]\n" in read(vault / "Projects" / "demo-app.md")
    store.rename("demo-app", "Projects/SQLite", shared_name=True)  # the moved note's own link
    assert "\n- [[Knowledge/SQLite]]\n" in read(vault / "Projects" / "SQLite.md")
    store.rename("Projects/SQLite", "Projects/demo-app")
    store.create("project", "SQLite", props={"summary": "s"}, today=TODAY, shared_name=True)  # another note's
    assert "\n- [[Knowledge/SQLite]]\n" in read(vault / "Projects" / "demo-app.md")


# --- the refusal as JSON, and back -------------------------------------------------------------------------------
def test_the_refusal_survives_a_round_trip_through_json(vault, store):
    with pytest.raises(SharedName) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY)
    again = SharedName.from_json(json.loads(json.dumps(caught.value.to_json())))
    assert (again.path, again.notes, again.links, str(again)) == (
        caught.value.path,
        caught.value.notes,
        caught.value.links,
        str(caught.value),
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"message": "m", "shared_with": ["A.md"]},  # no path
        {"message": "m", "path": "B/A.md", "shared_with": ["A.md"], "links": [{"note": "x"}]},
        {
            "message": "m",
            "path": "B/A.md",
            "shared_with": ["A.md"],
            "links": [{"note": "x", "line": "two", "target": "", "dest": "", "change": ""}],
        },
    ],
)
def test_a_malformed_shared_name_answer_is_still_a_plain_refusal(payload):
    exc = client_error(409, {"error": "refused", **payload})
    assert type(exc) is WriteRefused and str(exc) == "m"


# --- audit 2g: notes that already share a name (L2) --------------------------------------------------------------
@pytest.fixture
def archived(vault, store):
    """A second SQLite note, shorter-pathed, so the fixture's [[SQLite]] links already reach it by the tie-break."""
    (vault / "Archive").mkdir()
    (vault / "Archive" / "SQLite.md").write_text("# old sqlite\n", encoding="utf-8", newline="")
    store.index.refresh()
    return store


def test_l2_a_case_only_rename_of_a_note_that_already_shares_its_name_is_allowed(vault, archived):
    before, reach = texts(vault), reached(archived, ("Knowledge/SQLite.md", "Knowledge/sqlite.md"))
    result = archived.rename("Knowledge/SQLite.md", "Knowledge/sqlite")
    assert result.new == "Knowledge/sqlite.md" and result.rewritten == [] and result.shared_with == []
    after = texts(vault)
    assert {p for p in after if after[p] != before.get(p)} == {"Knowledge/sqlite.md"}  # no link qualified unasked
    assert reached(archived) == reach
    assert "shared_name" not in last_event(vault, "rename")


def test_l2_a_move_of_a_note_that_already_shares_its_name_says_it_keeps_it_shared(vault, archived):
    before = texts(vault)
    # into Projects/, next to demo-app: its [[SQLite]] (reaching Archive/SQLite.md now) would reach the moved note
    with pytest.raises(SharedName) as caught:
        archived.rename("Knowledge/SQLite.md", "Projects/SQLite")
    exc = caught.value
    assert exc.moved_from == "Knowledge/SQLite.md" and exc.notes == ["Archive/SQLite.md"]
    assert changes(exc) == {("Projects/demo-app.md", 19, "SQLite", "captured")}  # only what the move changes
    assert str(exc).startswith(
        "Knowledge/SQLite.md already shares its name with Archive/SQLite.md, and Projects/SQLite.md keeps it shared. "
        "1 link would reach the moved note instead: Projects/demo-app.md (1). Pick another name, or rerun with "
        "--shared-name"
    )
    assert SharedName.from_json(exc.to_json()).to_json() == exc.to_json()
    # the other one, deeper, by no linking note: its own links follow it and nothing else would change
    with pytest.raises(SharedName) as caught:
        archived.rename("Archive/SQLite.md", "Deep/Down/SQLite")
    assert str(caught.value).startswith("Archive/SQLite.md already shares its name with Knowledge/SQLite.md")
    assert caught.value.links == [] and "No link would change which note it reaches, but" in str(caught.value)
    assert texts(vault) == before
    # with the flag, the move tidies the clash up: every link to a note called SQLite names one note
    reach = reached(archived, ("Archive/SQLite.md", "Deep/Down/SQLite.md"))
    archived.rename("Archive/SQLite.md", "Deep/Down/SQLite", shared_name=True)
    assert "- [[Deep/Down/SQLite]]" in read(vault / "Projects" / "demo-app.md")
    assert reached(archived) == reach


# --- audit 2g: the new note's own links (L3) --------------------------------------------------------------------
def test_l3_a_shared_name_create_qualifies_links_in_its_own_text(vault, store):
    body = "# SQLite\n\n- 2026-12-04: see [[SQLite]] for the gotchas, and [[SQLite#WAL|its WAL notes]].\n"
    result = store.create("project", "SQLite", props={"summary": "s"}, body=body, today=TODAY, shared_name=True)
    text = read(vault / result.path)
    assert "see [[Knowledge/SQLite]] for the gotchas, and [[Knowledge/SQLite#WAL|its WAL notes]]." in text
    assert result.own_links == 2 and last_event(vault, "create")["own_links"] == 2
    # without the clash there is nothing to qualify
    fresh = store.create("project", "Fresh", props={"summary": "s"}, body=body, today=TODAY, shared_name=True)
    assert "see [[SQLite]] for" in read(vault / fresh.path) and fresh.own_links == 0


# --- audit 2g: a long refusal (L4) ------------------------------------------------------------------------------
def test_l4_the_refusal_names_ten_notes_at_most(vault, store):
    (vault / "Many").mkdir()
    for n in range(12):
        (vault / "Many" / f"n{n:02}.md").write_text("- [[SQLite]]\n", encoding="utf-8", newline="")
    store.index.refresh()
    with pytest.raises(SharedName) as caught:
        store.create("project", "SQLite", props={"summary": "s"}, today=TODAY)
    message = str(caught.value)
    assert "14 links to it" in message and "Many/n08.md (1) and 4 more notes (--json lists them all)." in message
    assert "Many/n09.md" not in message and len({ln.note for ln in caught.value.links}) == 14


# --- audit 2g: leases in rename --shared-name (L5) ----------------------------------------------------------------
def test_l5_a_lease_on_a_note_a_rename_only_qualifies_refuses_it(vault, shared):
    # Ref.md links only to Archive/Notes.md, which doesn't move; the rename still rewrites those links
    shared.leases.acquire(scope_for(shared.index.note("Ref.md")), who=WREN)
    before = texts(vault)
    with pytest.raises(LeaseHeld, match=r"Ref\.md is being edited by Wren"):
        shared.rename("SQLite", "Knowledge/Notes", shared_name=True)
    assert texts(vault) == before


def test_l5_a_rename_that_waits_queues_for_the_notes_it_only_qualifies(vault, shared, monkeypatch):
    shared.leases.acquire(scope_for(shared.index.note("Ref.md")), who=WREN)
    asked: list[list[str]] = []
    real = shared.leases.reserve

    def reserve(scopes, **kwargs):
        asked.append(sorted(s.path for s in scopes))
        return real(scopes, **kwargs)

    monkeypatch.setattr(shared.leases, "reserve", reserve)
    with pytest.raises(LeaseHeld):
        shared.rename("SQLite", "Knowledge/Notes", shared_name=True, wait=0.2)
    assert asked == [["Home.md", "Knowledge/SQLite.md", "Projects/demo-app.md", "Ref.md"]]


# --- audit 2g: the link planner over generated vaults (L5) --------------------------------------------------------
FOLDERS = ["", "A", "B", "A/Deep", "Projects", "Knowledge"]
NAMES = ["Notes", "Index", "SQLite", "Other"]


def link_to(rng, dest: str, src: str) -> str:
    full = dest.removesuffix(".md")
    name = full.rsplit("/", 1)[-1]
    tail = "/".join(full.split("/")[-2:])
    forms = [
        f"[[{name}]]",
        f"[[{full}]]",
        f"[[{name}#Part|alias]]",
        f"![[{name}]]",
        f"[[{tail}]]",
        f"[[{name}^b1]]",
        f"[m]({full.replace(' ', '%20')}.md)",
    ]
    if dest.rsplit("/", 1)[0:1] == src.rsplit("/", 1)[0:1] and "/" in dest and "/" in src:
        forms.append(f"[r](./{name}.md)")
    return rng.choice(forms)


@pytest.mark.parametrize("seed", range(40))
def test_l5_shared_name_writes_keep_every_link_on_its_note(vault, tmp_path, monkeypatch, seed):
    """Generated vaults (fixed seeds): every link reaches the same note after a shared-name rename or create, and
    no link to a note with the shared name is left ambiguous."""
    import random

    rng = random.Random(seed)
    root = tmp_path / "gen"
    paths: set[str] = set()
    while len(paths) < 8:
        folder = rng.choice(FOLDERS)
        paths.add(f"{folder}/{rng.choice(NAMES)}.md".lstrip("/"))
    notes = sorted(paths)
    for path in notes:
        links = " ".join(link_to(rng, rng.choice(notes), path) for _ in range(rng.randint(1, 4)))
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(f"# t\n\n## Part\n\n- {links}\n", encoding="utf-8", newline="")
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    index = open_index(root, load_schema(root))
    gen = Store(root, index.schema, index)
    try:
        if rng.random() < 0.5:
            old = rng.choice(notes)
            free = [f"{f}/{n}.md".lstrip("/") for f in FOLDERS for n in NAMES]
            new = rng.choice([p for p in free if p not in notes])
            before = reached(gen, (old, new))
            gen.rename(old, new, shared_name=True)
        else:
            new = rng.choice([p for p in (f"Projects/{n}.md" for n in NAMES) if p not in notes] or ["Projects/New.md"])
            before = reached(gen)
            gen.create("project", new[len("Projects/") : -3], props={"summary": "s"}, shared_name=True)
        after = reached(gen)
        assert {key: after[key] for key in before} == before
        files = gen.index.file_paths()
        resolver = Resolver(files)
        name = new.rsplit("/", 1)[-1].lower()
        for link in gen.index.all_links():
            if link.dest and link.dest.rsplit("/", 1)[-1].lower() == name and link.src != new:
                assert not resolver.ambiguous(link.target), (link.src, link.target)
    finally:
        index.close()
