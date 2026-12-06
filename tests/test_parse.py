from conftest import FIXTURE, read
from praetorium.index import open_index
from praetorium.parse import parse_note
from praetorium.schema import load_schema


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


def test_templates_and_dot_dirs_are_skipped(vault):
    (vault / ".obsidian").mkdir()
    (vault / ".obsidian" / "x.md").write_text("x", encoding="utf-8")
    with open_index(vault, load_schema(vault)) as index:
        paths = list(index.meta)
    assert not any(p.startswith(("Templates/", ".obsidian/")) for p in paths)
    assert "Knowledge/SQLite.md" in paths


def test_l8_block_id_on_its_own_line_names_the_block_before():
    note = parse_note("x.md", "# T\n\n| a | b |\n| - | - |\n\n^table-1\n\n- 2026-11-25: other\n")
    block = note.block("table-1")
    assert block is not None and block.text.startswith("| a | b |")
    assert [b.kind for b in note.blocks] == ["para", "bullet"]


def test_m8_bom_without_frontmatter_still_reads_the_heading():
    note = parse_note("x.md", "\ufeff# Title [[Link]]\n")
    assert [s.heading for s in note.sections if s.level] == ["Title [[Link]]"]
    link = note.link_refs[0]
    assert note.lines[0][link.start : link.end] == "[[Link]]"


def test_heading_paths_name_the_section_obsidian_would():
    note = parse_note(
        "n.md",
        "# Title\n## Alpha\n### Notes\nfirst\n## Beta\n### Deep\n#### Notes\nsecond\n## C# tips\nthird\n",
    )
    first, second = (s for s in note.sections if s.heading == "Notes")
    assert note.section("Notes") is first and note.section("Alpha#Notes") is first
    assert note.section("Beta#Notes") is second and note.section("title#beta#notes") is second  # gaps are fine
    assert note.section("Notes#Beta") is None and note.section("Gamma#Notes") is None  # order matters
    assert note.section("C# tips").heading == "C# tips"  # a heading with a # is still found whole
    assert [note.heading_ref(s) for s in (first, second)] == ["Notes", "Title#Beta#Deep#Notes"]
    assert note.section_hash(second) != note.section_hash(first)
