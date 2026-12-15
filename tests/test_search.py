from praetorium.index import open_index
from praetorium.query import parse_query
from praetorium.schema import load_schema
from praetorium.search import search


class _Ix:
    def __init__(self, vault):
        self.ix = open_index(vault, load_schema(vault))

    def search(self, query, **kw):
        return search(self.ix, query, **kw)


def index(vault):
    return _Ix(vault)


def test_query_parsing():
    from praetorium.query import Filter, Not, Term

    q = parse_query('busy "busy timeout" -wal type:knowledge -path:Old [aliases:FTS5] [related] tag:#database')
    assert q.soft == [Term("busy"), Term("busy timeout", True)]
    assert q.hard == [
        Not(Term("wal")),
        Filter("type", "knowledge"),
        Not(Filter("path", "Old")),
        Filter("prop", "FTS5", "aliases"),
        Filter("prop", "", "related"),
        Filter("tag", "#database"),
    ]
    assert parse_query("what is the lock").soft == [Term("lock")]  # stopwords dropped


def test_bullet_search_finds_the_right_bullet(vault):
    hits = index(vault).search(parse_query("database is locked parallel writers"))
    assert hits[0].note.path == "Knowledge/SQLite.md" and "busy timeout is 0" in hits[0].text
    assert hits[0].section == "Gotchas" and hits[0].line == 18


def test_inactive_notes_and_templates_are_excluded(vault):
    paths = {h.note.path for h in index(vault).search(parse_query("vacuum busy timeout trick"), limit=20)}
    assert "Knowledge/Old trick.md" not in paths
    assert not any(p.startswith("Templates/") for p in paths)
    every = index(vault).search(parse_query("vacuum trick"), include_all=True)
    assert every[0].note.path == "Knowledge/Old trick.md"
    assert index(vault).search(parse_query("vacuum trick status:superseded"))[0].note.path == "Knowledge/Old trick.md"


def test_superseded_bullets_are_skipped_unless_all(vault):
    texts = [h.text for h in index(vault).search(parse_query("storage SQLite backup"), limit=20)]
    assert not any("**Superseded" in t for t in texts)
    texts = [h.text for h in index(vault).search(parse_query("storage SQLite backup"), limit=20, include_all=True)]
    assert any("**Superseded" in t for t in texts)


def test_filters(vault):
    ix = index(vault)
    assert {h.note.path for h in ix.search(parse_query("sqlite type:project"), limit=20)} == {"Projects/demo-app.md"}
    assert all(h.note.path != "Projects/demo-app.md" for h in ix.search(parse_query("sqlite -path:Projects")))
    assert {h.note.path for h in ix.search(parse_query("sqlite [aliases:fts5]"), limit=20)} == {"Knowledge/SQLite.md"}


def test_filters_only_lists_notes_newest_first(vault):
    hits = index(vault).search(parse_query("tag:knowledge"))
    assert [h.note.path for h in hits] == ["Knowledge/SQLite.md"] and hits[0].unit == "note"


def test_exclusion(vault):
    texts = [h.text for h in index(vault).search(parse_query("SQLite -WAL"), limit=20)]
    assert texts and not any("WAL" in t for t in texts)


def test_budget_keeps_at_least_one(vault):
    ix = index(vault)
    assert len(ix.search(parse_query("sqlite"), budget=1)) == 1
    hits = ix.search(parse_query("sqlite"), limit=20, budget=60)
    assert sum(h.tokens for h in hits[1:]) <= 60


def test_section_and_note_units(vault):
    ix = index(vault)
    sec = ix.search(parse_query("bm25 negative scores"), unit="section")[0]
    assert sec.section == "Reference" and sec.text.startswith("## Reference")
    note = ix.search(parse_query("demo web app"), unit="note")[0]
    assert note.note.path == "Projects/demo-app.md" and note.text.startswith("Demo web app")


def test_equal_scores_come_in_path_order_whatever_order_the_files_were_indexed(vault):
    """Two results with the same score came out in the order the files were indexed, which follows the file system:
    the same vault ranked them differently on Linux and Windows. They come in path order (found on CI, 2026-12-15)."""
    note = "---\ntype: knowledge\nstatus: active\n---\n# {title}\n\n## Gotchas\n- 2026-11-01: quokka marmalade tie.\n"
    ix = index(vault)
    (vault / "Knowledge" / "Zeta.md").write_text(note.format(title="Zeta"), encoding="utf-8", newline="\n")
    ix.ix.refresh()  # indexed first, so FTS5 alone would list it first
    (vault / "Knowledge" / "Alpha.md").write_text(note.format(title="Alpha"), encoding="utf-8", newline="\n")
    ix.ix.refresh()
    hits = ix.search(parse_query("quokka marmalade tie"))
    assert [h.note.path for h in hits] == ["Knowledge/Alpha.md", "Knowledge/Zeta.md"]
    assert hits[0].score == hits[1].score
    ix.ix.close()
