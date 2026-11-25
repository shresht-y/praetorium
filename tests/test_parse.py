import pytest

from conftest import FIXTURE, read
from praetorium.parse import parse_note
from praetorium.schema import load_schema
from praetorium.vault import AmbiguousNote, NoteNotFound, load_all, resolve


def sqlite_note():
    return parse_note("Knowledge/SQLite.md", read(FIXTURE / "Knowledge" / "SQLite.md"))


def test_frontmatter_subset():
    note = sqlite_note()
    assert note.prop("type") == "knowledge"
    assert note.prop_list("aliases") == ["sqlite3", "FTS5"]
    assert note.prop_list("related") == ["[[demo-app]]", "[[Home|the catalog]]"]
    assert note.prop_list("applies_to") == ["all"]  # block list
    assert note.lines[note.fm_keys["updated"]].startswith("updated:")


def test_quoted_scalars_and_lists():
    note = parse_note("x.md", "---\na: \"x: y\"\nb: 'it''s'\nc: [\"p, q\", r]\n---\nbody\n")
    assert note.fm == {"a": "x: y", "b": "it's", "c": ["p, q", "r"]}


def test_sections_and_ranges():
    note = sqlite_note()
    headings = [(s.heading, s.level) for s in note.sections]
    assert headings == [("", 0), ("SQLite", 1), ("Gotchas", 2), ("Reference", 2)]
    title = note.section("sqlite")
    assert title.own_end == note.section("Gotchas").start  # own text stops at the first subsection
    assert title.end == len(note.lines)  # but the section covers its subsections


def test_blocks_merge_children_and_skip_fences():
    note = sqlite_note()
    bullets = [b for b in note.blocks if b.kind == "bullet"]
    assert len(bullets) == 3  # the dated line inside the code fence is not a bullet
    wal = bullets[1]
    assert "\n  - Fix:" in wal.text and wal.end - wal.start == 2
    assert bullets[2].block_id == "b-bm25"
    assert any(b.kind == "para" and b.text.startswith("Lessons") for b in note.blocks)


def test_links():
    assert sqlite_note().links == ["demo-app", "Home"]


def test_crlf_is_detected():
    note = parse_note("x.md", "---\r\ntype: moc\r\n---\r\n# T\r\n- a\r\n")
    assert note.newline == "\r\n" and note.prop("type") == "moc"


def test_resolve_by_path_title_alias(vault):
    notes = load_all(vault, load_schema(vault))
    assert resolve(notes, "Knowledge/SQLite.md").path == "Knowledge/SQLite.md"
    assert resolve(notes, "sqlite").path == "Knowledge/SQLite.md"
    assert resolve(notes, "FTS5").path == "Knowledge/SQLite.md"
    assert resolve(notes, "demo").path == "Projects/demo-app.md"
    with pytest.raises(NoteNotFound):
        resolve(notes, "nothing here")
    (vault / "Projects" / "SQLite.md").write_text("# other\n", encoding="utf-8")
    with pytest.raises(AmbiguousNote):
        resolve(load_all(vault, load_schema(vault)), "SQLite")


def test_templates_and_dot_dirs_are_skipped(vault):
    (vault / ".obsidian").mkdir()
    (vault / ".obsidian" / "x.md").write_text("x", encoding="utf-8")
    paths = [n.path for n in load_all(vault, load_schema(vault))]
    assert not any(p.startswith(("Templates/", ".obsidian/")) for p in paths)
    assert "Knowledge/SQLite.md" in paths
