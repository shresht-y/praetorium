"""Phase 2b write operations: set-props, create, draft, write (replace a section), rename, history and review."""

import re

import pytest

from conftest import events, read
from praetorium.errors import WriteRefused
from praetorium.history import History
from praetorium.index import open_index
from praetorium.leases import scope_for
from praetorium.query import parse_query
from praetorium.schema import load_schema
from praetorium.search import search
from praetorium.store import REVIEW_POLICY, Store

TODAY = "2026-11-25"


@pytest.fixture
def store(vault, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    monkeypatch.setenv("PRAETORIUM_SESSION", "task-1")
    index = open_index(vault, load_schema(vault))
    yield Store(vault, index.schema, index)
    index.close()


def lease(store, ref, heading=None):
    """A lease's token on a note or one of its sections, as `prae lease` gives it."""
    return store.leases.acquire(scope_for(store.index.note(store.index.resolve(ref)), heading)).token


def versions(vault, path):
    with History(vault) as h:
        return h.versions(path)


# --- set-props -------------------------------------------------------------------------------------------------
def test_set_props_edits_only_its_lines_and_bumps_updated(vault, store):
    before = read(vault / "Knowledge" / "SQLite.md")
    result = store.set_props("SQLite", {"status": "archived", "owner": "Finch"}, today=TODAY)
    after = read(vault / "Knowledge" / "SQLite.md")
    expected = before.replace("status: active", "status: archived").replace("updated: 2026-11-01", f"updated: {TODAY}")
    expected = expected.replace("  - all\n---", "  - all\nowner: Finch\n---")
    assert after == expected and result.line == 3


def test_set_props_refuses_engine_keys_and_schema_breaks(vault, store):
    with pytest.raises(WriteRefused, match="engine manages"):
        store.set_props("SQLite", {"id": "x"})
    with pytest.raises(WriteRefused, match="limit is 200"):
        store.set_props("SQLite", {"summary": "x" * 201})
    with pytest.raises(WriteRefused, match="belongs in Projects"):
        store.set_props("SQLite", {"type": "project"})
    assert events(vault)[-1]["kind"] == "refused"


def test_live_check_set_props_refuses_a_value_over_several_lines_and_writes_nothing(vault, store):
    # the live check found real summaries quoted over several lines: rewriting only the first line corrupted the note
    path = vault / "Knowledge" / "SQLite.md"
    one_line = "summary: SQLite lessons: WAL mode, busy timeouts, FTS5 ranking and Windows file locking.\n"
    two_lines = 'summary: "SQLite lessons: WAL mode, busy timeouts,\n  FTS5 ranking and Windows file locking."\n'
    path.write_bytes(read(path).replace(one_line, two_lines).encode())
    before = path.read_bytes()
    with pytest.raises(WriteRefused, match="'summary' is written over several lines"):
        store.set_props("SQLite", {"summary": "SQLite lessons."}, today=TODAY)
    assert path.read_bytes() == before and events(vault)[-1]["kind"] == "refused"
    store.set_props("SQLite", {"status": "archived"}, today=TODAY)  # the note's other keys can still be set
    assert two_lines in read(path) and "status: archived" in read(path)


def test_existing_violations_do_not_block_other_writes(vault, store):
    path = vault / "Knowledge" / "Legacy.md"
    path.write_text(
        "---\ntype: knowledge\nstatus: active\n---\n## Gotchas\n- an undated legacy bullet\n", encoding="utf-8"
    )
    store.append("Legacy", "Gotchas", "2026-11-25: a proper bullet.", today=TODAY)  # the old bullet is tolerated
    with pytest.raises(WriteRefused, match="date or task ID"):
        store.write_section(
            "Legacy",
            "Gotchas",
            "- another undated one\n",
            store.index.meta["Knowledge/Legacy.md"].hash,
            lease=lease(store, "Legacy", "Gotchas"),
        )


# --- create and draft ------------------------------------------------------------------------------------------
def test_create_from_fixed_headings(vault, store):
    (vault / "Templates" / "Knowledge.md").unlink()
    result = store.create("knowledge", "Windows locks", props={"summary": "File locking on Windows."}, today=TODAY)
    assert result.path == "Knowledge/Windows locks.md"
    note = store.index.note(result.path)
    assert note.id and note.id.startswith("n-")
    assert (note.prop("type"), note.prop("status"), note.prop("created")) == ("knowledge", "active", TODAY)
    assert [s.heading for s in note.sections if s.level] == ["Windows locks", "Gotchas", "How-to", "Reference"]
    assert versions(vault, result.path)[0].op == "create" and versions(vault, result.path)[0].review


def test_create_uses_the_template_and_fills_variables(vault, store):
    (vault / "Templates" / "Knowledge.md").write_text(
        "---\ntype: knowledge\nstatus: active\nsummary: Template.\ntags: [knowledge]\n---\n# {{title}}\n\n## Gotchas\n",
        encoding="utf-8",
        newline="\n",
    )
    store.create("knowledge", "Tmpl", props={"summary": "Real summary."}, today=TODAY)
    text = read(vault / "Knowledge" / "Tmpl.md")
    assert "summary: Real summary.\ntags: [knowledge]\n" in text and "\n# Tmpl\n\n## Gotchas\n" in text
    assert "Template." not in text


# The vault's own templates (Task 2f gate, G7): Obsidian's {{date:FORMAT}}, and placeholders throughout the body.
OBSIDIAN_TEMPLATE = """---
type: knowledge
status: active
summary: <one sentence naming the tool>
tags: [knowledge]
created: {{date:YYYY-MM-DD}}
updated: {{date:YYYY-MM-DD}}
checked: {{date:D/M/YY}}
---
# {{title}}

<One line: what this topic covers and where it applies.>

## Gotchas
- {{date:YYYY-MM-DD}}: <named subject>: <symptom> → <cause> → <fix>. <Source>

## How-to
<!-- yours: "- YYYY-MM-DD: <procedure>" -->

## Reference
- {{date:YYYY-MM-DD}}: <numbers, versions>
"""


def test_g7_a_template_gives_its_frontmatter_and_headings_never_its_placeholders(vault, store):
    (vault / "Templates" / "Knowledge.md").write_text(OBSIDIAN_TEMPLATE, encoding="utf-8", newline="\n")
    result = store.create("knowledge", "hcom", props={"summary": "hcom, the agents' messaging."}, today=TODAY)
    text = read(vault / result.path)
    assert "checked: 25/11/26\n" in text and "{{" not in text and "<" not in text
    assert text.split("---\n", 2)[2] == "# hcom\n\n## Gotchas\n\n## How-to\n\n## Reference\n"
    assert "summary: hcom, the agents' messaging.\n" in text and "created: 2026-11-25\n" in text


def test_g8_bullets_in_a_new_notes_body_get_block_ids(vault, store):
    body = "# hcom\n\n## Gotchas\n- 2026-11-25: one.\n- 2026-11-25: two. ^b-keep\n"
    for draft in (False, True):
        result = store.create("knowledge", f"hcom {draft}", props={"summary": "s"}, body=body, draft=draft)
        bullets = [line for line in read(vault / result.path).splitlines() if line.startswith("- ")]
        assert re.fullmatch(r"- 2026-11-25: one\. \^b-[0-9a-f]{4}", bullets[0])
        assert bullets[1:] == ["- 2026-11-25: two. ^b-keep"]  # its own ID kept


def test_l5_write_ids_land_in_the_section_when_updated_is_added(vault, store):
    """Audit 2f L5: the G8 write test used a note that had `updated`. Without it, `write` inserts that line and every
    line moves down one. The section written here is the note's last, so no blank line before a next heading can
    hide an off-by-one: one line early misses the last new bullet, one line late misses the first."""
    path = vault / "Knowledge" / "NoUpd.md"
    path.write_text(
        "---\ntype: knowledge\nstatus: active\nsummary: s\n---\n# NoUpd\n\n"
        "## Reference\n- 2026-11-02: earlier section, no ID.\n\n## Gotchas\n- 2026-11-01: old.\n",
        encoding="utf-8",
        newline="\n",
    )
    store.index.refresh()
    h = store.index.meta["Knowledge/NoUpd.md"].hash
    token = lease(store, "NoUpd", "Gotchas")
    store.write_section("NoUpd", "Gotchas", "- 2026-11-25: a.\n- 2026-11-25: b.", h, today=TODAY, lease=token)
    text = read(path)
    assert f"updated: {TODAY}\n" in text
    gotchas = text.split("## Gotchas\n")[1].splitlines()
    assert len(gotchas) == 2
    assert all(re.fullmatch(r"- 2026-11-25: [ab]\. \^b-[0-9a-f]{4}", line) for line in gotchas)
    assert "## Reference\n- 2026-11-02: earlier section, no ID.\n\n" in text


@pytest.mark.parametrize("fmt", ["MMMM D, YYYY", "Do MMM", "[Day] D", "YYYY-MM-DDTHH:mm", "dddd"])
def test_l2_a_date_format_it_cannot_fill_is_refused_not_mangled(vault, store, fmt):
    """Audit 2f L2: moment.js formats came out wrong without a word ('MMMM D, YYYY' -> '0303 5, 2026')."""
    template = "---\ntype: knowledge\nstatus: active\nsummary: s\n---\n# {{title}}\n\n## On {{date:" + fmt + "}}\n"
    (vault / "Templates" / "Knowledge.md").write_text(template, encoding="utf-8", newline="\n")
    with pytest.raises(WriteRefused, match="can't fill"):
        store.create("knowledge", "Dated", props={"summary": "s"}, today=TODAY)
    assert not (vault / "Knowledge" / "Dated.md").exists()


def test_l2_a_title_is_never_read_as_a_template(vault, store):
    (vault / "Templates" / "Knowledge.md").write_text(OBSIDIAN_TEMPLATE, encoding="utf-8", newline="\n")
    result = store.create("knowledge", "Year {{date}}", props={"summary": "s"}, today=TODAY)
    assert "\n# Year {{date}}\n" in read(vault / result.path)


def test_l3_a_block_id_stays_unique_in_the_note(vault, store):
    """Audit 2f L3: `write` and `create` kept an ID the note already had, which `append` refuses."""
    with pytest.raises(WriteRefused, match=r"two blocks ending in \^b-bm25"):
        store.create(
            "knowledge",
            "Twice",
            props={"summary": "s"},
            body="## Gotchas\n- 2026-11-25: a. ^b-bm25\n- 2026-11-25: b. ^b-bm25\n",
        )
    path = vault / "Knowledge" / "SQLite.md"
    before = read(path)
    h = store.index.meta["Knowledge/SQLite.md"].hash
    token = lease(store, "SQLite", "Gotchas")
    with pytest.raises(WriteRefused, match=r"two blocks ending in \^b-bm25"):
        store.write_section("SQLite", "Gotchas", "- 2026-11-25: copied. ^b-bm25", h, today=TODAY, lease=token)
    assert read(path) == before


def test_l3_append_doesnt_count_a_block_id_as_a_word(vault, store):
    limit = store.schema.max_words
    bullet = "2026-11-25: " + " ".join(["word"] * (limit - 1))  # the date is one word: exactly at the limit
    store.append("SQLite", "Gotchas", bullet + " ^b-own1", today=TODAY)
    assert bullet + " ^b-own1" in read(vault / "Knowledge" / "SQLite.md")


@pytest.mark.parametrize(
    "kwargs, message",
    [
        ({"note_type": "nope", "title": "X", "props": {"summary": "s"}}, "Unknown type"),
        ({"note_type": "knowledge", "title": "a/b", "props": {"summary": "s"}}, "can't be empty"),
        ({"note_type": "knowledge", "title": "No summary"}, "needs a summary"),
        ({"note_type": "knowledge", "title": "SQLite", "props": {"summary": "s"}}, "already exists"),
        ({"note_type": "digest", "title": "D", "props": {"summary": "s"}}, "Pass --folder"),
        (
            {"note_type": "knowledge", "title": "Elsewhere", "props": {"summary": "s"}, "folder": "Projects"},
            "belongs in",
        ),
    ],
)
def test_create_refusals(store, kwargs, message):
    with pytest.raises(WriteRefused, match=message):
        store.create(**kwargs)


def test_create_with_a_folder_pattern(vault, store):
    result = store.create("digest", "Storage", props={"summary": "s"}, folder="Projects/demo-app", today=TODAY)
    assert result.path == "Projects/demo-app/Storage.md"


def test_draft_goes_to_drafts_without_review(vault, store):
    result = store.create("knowledge", "Half an idea", draft=True, body="# Half an idea\n", today=TODAY)
    assert result.path == "Inbox/drafts/Half an idea.md"
    note = store.index.note(result.path)
    assert note.prop("status") == "draft" and not REVIEW_POLICY["draft"]
    assert events(vault)[-1]["detail"]["review"] is False


# --- write (replace a section) ---------------------------------------------------------------------------------
def test_write_replaces_a_section_and_keeps_the_rest(vault, store):
    path = vault / "Projects" / "demo-app.md"
    before = read(path)
    h = store.index.meta["Projects/demo-app.md"].hash
    token = lease(store, "demo-app", "Summary")
    store.write_section("demo-app", "Summary", "A rewritten summary.\nTwo lines.", h, today=TODAY, lease=token)
    after = read(path)
    assert "## Summary\nA rewritten summary.\nTwo lines.\n\n## Decisions\n" in after
    assert after.split("## Decisions")[1] == before.split("## Decisions")[1]


def test_g8_bullets_a_write_adds_get_block_ids_and_the_rest_of_the_note_is_left_alone(vault, store):
    """Task 2f gate, G8: only `append` gave a bullet an ID. A write's new bullets get one each; one that has an ID
    keeps it; bullets outside the section are left as they are (demo-app's Decisions have none)."""
    path = vault / "Projects" / "demo-app.md"
    before = read(path)
    h = store.index.meta["Projects/demo-app.md"].hash
    token = lease(store, "demo-app", "Summary")
    body = "A summary.\n- 2026-11-25: first new bullet.\n- 2026-11-25: second, with its ID. ^b-keep\n  - a child item"
    store.write_section("demo-app", "Summary", body, h, today=TODAY, lease=token)
    after = read(path)
    summary = after.split("## Summary\n")[1].split("## Decisions")[0]
    lines = summary.splitlines()
    assert lines[0] == "A summary."
    assert re.fullmatch(r"- 2026-11-25: first new bullet\. \^b-[0-9a-f]{4}", lines[1])
    assert lines[2] == "- 2026-11-25: second, with its ID. ^b-keep"
    assert lines[3] == "  - a child item"  # children aren't blocks: no ID, as in the migration
    assert lines[1].rsplit("^", 1)[1] != "b-keep"
    assert after.split("## Decisions")[1] == before.split("## Decisions")[1]


def test_write_needs_the_current_hash_and_subsections_only(vault, store):
    with pytest.raises(WriteRefused, match="needs --if-match"):
        store.write_section("demo-app", "Summary", "x", None)
    with pytest.raises(WriteRefused, match="changed since you read it"):
        store.write_section("demo-app", "Summary", "x", "000000000000")
    h = store.index.meta["Projects/demo-app.md"].hash
    token = lease(store, "demo-app")  # a lease on the whole note covers every section
    with pytest.raises(WriteRefused, match="only hold subsections"):
        store.write_section("demo-app", "Summary", "## Not a subsection\n", h, lease=token)
    store.write_section("demo-app", "Summary", "### A subsection\n- 2026-11-25: fine.\n", h, today=TODAY, lease=token)


# --- rename ----------------------------------------------------------------------------------------------------
def test_rename_rewrites_every_kind_of_link(vault, store):
    (vault / "Knowledge" / "Links.md").write_text(
        '---\nrelated: ["[[demo-app]]"]\n---\n'
        "- 2026-11-25: [[demo-app#Decisions|why]], ![[demo-app]], [x](Projects/demo-app.md#Summary), "
        "[[Projects/demo-app]] and | [[demo-app\\|in a table]] |\n",
        encoding="utf-8",
    )
    store.index.refresh()
    result = store.rename("demo-app", "Projects/Web app")
    assert (result.old, result.new) == ("Projects/demo-app.md", "Projects/Web app.md")
    assert not (vault / "Projects" / "demo-app.md").exists() and (vault / "Projects" / "Web app.md").exists()
    text = read(vault / "Knowledge" / "Links.md")
    assert 'related: ["[[Web app]]"]' in text
    assert "[[Web app#Decisions|why]], ![[Web app]], [x](Projects/Web%20app.md#Summary)" in text
    assert "[[Web app]] and | [[Web app\\|in a table]] |" in text
    assert "[[Web app]]" in read(vault / "Home.md")
    assert "[[demo-app]]" not in read(vault / "Knowledge" / "SQLite.md")
    store.index.refresh()
    assert store.index.unresolved() == []
    assert set(result.rewritten) == {"Home.md", "Knowledge/Links.md", "Knowledge/SQLite.md"}


def test_rename_keeps_links_that_the_new_name_would_capture(vault, store):
    (vault / "Archive").mkdir()
    (vault / "Archive" / "Notes.md").write_text("# archived notes\n", encoding="utf-8")
    (vault / "Ref.md").write_text("- see [[Notes]]\n", encoding="utf-8")
    store.index.refresh()
    # renaming SQLite to Knowledge/Notes would make [[Notes]] ambiguous: refused unless asked (Task 2g); when
    # asked, it must keep pointing at Archive/Notes
    with pytest.raises(WriteRefused, match=r"share its name with Archive/Notes\.md"):
        store.rename("SQLite", "Knowledge/Notes")
    store.rename("SQLite", "Knowledge/Notes", shared_name=True)
    store.index.refresh()
    assert [ln.dest for ln in store.index.outlinks("Ref.md")] == ["Archive/Notes.md"]


def test_rename_fixes_relative_links_inside_the_moved_note(vault, store):
    (vault / "Projects" / "Deep.md").write_text("[up](../Home.md) and [[demo-app]]\n", encoding="utf-8")
    store.index.refresh()
    store.rename("Deep", "Knowledge/Sub/Deep")
    store.index.refresh()
    assert [ln.dest for ln in store.index.outlinks("Knowledge/Sub/Deep.md")] == ["Home.md", "Projects/demo-app.md"]


def test_rename_history_follows_the_note(vault, store):
    store.append("demo-app", "Decisions", "2026-11-25: before the move.", today=TODAY)
    store.rename("demo-app", "Projects/Web app")
    ops = [v.op for v in versions(vault, "Projects/Web app.md")]
    assert ops[:2] == ["rename", "append"] and "baseline" in ops


@pytest.mark.parametrize(
    "new, message",
    [
        ("Knowledge/SQLite", "already exists"),
        ("../out", "plain vault path"),
        ("Templates/X", "doesn't index"),
        ("Projects/demo-app", "already at that path"),
        ("Knowledge/Moved", "belongs in Projects"),
    ],
)
def test_rename_refusals(vault, store, new, message):
    with pytest.raises(WriteRefused, match=message):
        store.rename("demo-app", new)
    assert (vault / "Projects" / "demo-app.md").exists()


# --- history, review policy, agent: ----------------------------------------------------------------------------
def test_versions_keep_a_baseline_and_full_texts(vault, store):
    original = read(vault / "Knowledge" / "SQLite.md")
    store.append("SQLite", "Gotchas", "2026-11-25: first.", today=TODAY)
    store.append("SQLite", "Gotchas", "2026-11-25: second.", today=TODAY)
    rows = versions(vault, "Knowledge/SQLite.md")
    assert [v.op for v in rows] == ["append", "append", "baseline"]
    assert rows[0].parent == rows[1].hash and rows[1].parent == rows[2].hash
    with History(vault) as h:
        assert h.text(rows[2].hash) == original
        assert h.text(rows[0].hash) == read(vault / "Knowledge" / "SQLite.md")


def test_external_edits_get_a_baseline_before_the_next_write(vault, store):
    store.append("SQLite", "Gotchas", "2026-11-25: one.", today=TODAY)
    path = vault / "Knowledge" / "SQLite.md"
    path.write_text(read(path) + "- 2026-11-25: edited in Obsidian.\n", encoding="utf-8")
    store.append("SQLite", "Gotchas", "2026-11-25: two.", today=TODAY)
    assert [v.op for v in versions(vault, "Knowledge/SQLite.md")] == ["append", "baseline", "append", "baseline"]


def test_review_policy_is_recorded(vault, store):
    assert REVIEW_POLICY == {
        "append": False,
        "supersede": False,
        "set-props": False,
        "write": True,
        "create": True,
        "draft": False,
        "rename": True,
        "migration": False,  # the approved dry run is the review
    }
    store.set_props("SQLite", {"owner": "x"}, today=TODAY)
    assert versions(vault, "Knowledge/SQLite.md")[0].review is False
    assert events(vault)[-1]["detail"]["review"] is False


def test_agent_filter_uses_the_event_log(vault, store, monkeypatch):
    monkeypatch.setenv("PRAETORIUM_AGENT", "Finch")
    store.append("demo-app", "Decisions", "2026-11-25: Finch was here.", today=TODAY)
    monkeypatch.setenv("PRAETORIUM_AGENT", "Robin")
    hits = search(store.index, parse_query("agent:finch"))
    assert [h.note.path for h in hits] == ["Projects/demo-app.md"]
    assert search(store.index, parse_query("agent:nobody")) == []
