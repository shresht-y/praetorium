import os
import sqlite3
import time
from contextlib import closing

import pytest

from praetorium.index import LAYOUT, VaultIndex, open_index
from praetorium.schema import load_schema
from praetorium.vault import AmbiguousNote, NoteNotFound


def ix(vault, **kw):
    return open_index(vault, load_schema(vault), **kw)


def touch(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    later = time.time() + 2  # make the change visible even on coarse file-time clocks
    os.utime(path, (later, later))


def test_index_persists_and_refreshes_incrementally(vault):
    first = ix(vault)
    assert first.db_path.endswith("index.db")  # not the in-memory fallback
    assert set(first.meta) == {"Home.md", "Knowledge/SQLite.md", "Knowledge/Old trick.md", "Projects/demo-app.md"}
    first.close()
    again = ix(vault)
    assert again.refresh() == []  # nothing changed on disk
    touch(
        vault / "Knowledge" / "SQLite.md",
        (vault / "Knowledge" / "SQLite.md").read_text(encoding="utf-8")
        + "- 2026-11-25: brand new gotcha about zebrafish.\n",
    )
    assert again.refresh() == ["Knowledge/SQLite.md"]
    rows = again.db.execute("SELECT path FROM bullet WHERE bullet MATCH 'zebrafish'").fetchall()
    assert rows == [("Knowledge/SQLite.md",)]
    (vault / "Knowledge" / "Old trick.md").unlink()
    assert again.refresh() == ["Knowledge/Old trick.md"] and "Knowledge/Old trick.md" not in again.meta


def test_links_resolve_and_relink_when_files_appear(vault):
    index = ix(vault)
    assert [(ln.target, ln.dest) for ln in index.outlinks("Home.md")] == [
        ("demo-app", "Projects/demo-app.md"),
        ("SQLite", "Knowledge/SQLite.md"),
    ]
    touch(vault / "Knowledge" / "New.md", "# New\n[[Later]] and [[SQLite]]\n")
    index.refresh()
    assert [ln.dest for ln in index.outlinks("Knowledge/New.md")] == [None, "Knowledge/SQLite.md"]
    touch(vault / "Later.md", "# Later\n")
    index.refresh()
    assert [ln.dest for ln in index.outlinks("Knowledge/New.md")] == ["Later.md", "Knowledge/SQLite.md"]


def test_backlinks_include_frontmatter_links(vault):
    index = ix(vault)
    back = {(ln.src, ln.kind) for ln in index.backlinks("Projects/demo-app.md")}
    assert back == {("Home.md", "wiki"), ("Knowledge/SQLite.md", "fm"), ("Knowledge/SQLite.md", "wiki")}


def test_unlinked_mentions(vault):
    touch(
        vault / "Knowledge" / "Mentions.md",
        "# Mentions\n- 2026-11-25: the demo-app runs on Postgres now.\n- 2026-11-25: see [[demo-app]] for more.\n",
    )
    index = ix(vault)
    mentions = index.unlinked_mentions("Projects/demo-app.md")
    # Home's "a demo web app" names the alias "demo" outside its link; Mentions' second bullet is a real link
    assert [(p, line) for p, line, _ in mentions] == [("Home.md", 10), ("Knowledge/Mentions.md", 2)]


def test_neighbors_hops_and_direction(vault):
    index = ix(vault)
    one = {n["path"]: n for n in index.neighbors("Projects/demo-app.md")}
    assert one["Knowledge/SQLite.md"]["direction"] == "both" and one["Home.md"]["direction"] == "in"
    only_out = index.neighbors("Projects/demo-app.md", outbound=True, inbound=False)
    assert [n["path"] for n in only_out] == ["Knowledge/SQLite.md"]
    two = index.neighbors("Knowledge/Old trick.md", hops=2)
    assert two == []  # no links either way
    touch(vault / "A.md", "[[B]] [[Nowhere]]\n")
    touch(vault / "B.md", "[[C]]\n")
    touch(vault / "C.md", "end\n")
    index.refresh()
    hops = [(n["path"], n["hops"]) for n in index.neighbors("A.md", hops=2, inbound=False)]
    assert hops == [("B.md", 1), (None, 1), ("C.md", 2)]


def test_resolve_by_id_path_title_alias(vault):
    touch(vault / "Knowledge" / "Ided.md", "---\nid: n-7f3a\n---\n# x\n")
    index = ix(vault)
    assert index.resolve("n-7f3a") == "Knowledge/Ided.md"
    assert index.resolve("FTS5") == "Knowledge/SQLite.md"
    assert index.resolve("knowledge/sqlite.md") == "Knowledge/SQLite.md"
    with pytest.raises(NoteNotFound):
        index.resolve("nope")
    touch(vault / "Projects" / "SQLite.md", "# other\n")
    index.refresh()
    with pytest.raises(AmbiguousNote):
        index.resolve("SQLite")


def test_two_processes_sharing_an_index_see_each_others_changes(vault):
    a, b = ix(vault), ix(vault)
    assert a.db_path == b.db_path != ":memory:"
    touch(vault / "Shared.md", "# shared\n")
    assert a.refresh() == ["Shared.md"]
    assert b.refresh() == []  # a already indexed the file...
    assert "Shared.md" in b.meta  # ...and b reloaded its records from the newer generation


def test_old_layout_or_damaged_index_is_rebuilt(vault):
    index = ix(vault)
    index.db.execute("UPDATE meta SET value = 'old' WHERE key = 'layout'")
    index.close()
    rebuilt = ix(vault)
    assert len(rebuilt.meta) == 4
    rebuilt.close()
    db_file = vault / ".praetorium" / "index.db"
    for suffix in ("-wal", "-shm"):
        (vault / ".praetorium" / f"index.db{suffix}").unlink(missing_ok=True)
    db_file.write_bytes(b"not a database at all" * 100)
    again = ix(vault)
    assert len(again.meta) == 4
    again.close()
    with closing(sqlite3.connect(db_file)) as db:
        assert db.execute("SELECT value FROM meta WHERE key='layout'").fetchall() == [(LAYOUT,)]


def test_parse_cache_follows_content(vault):
    index = ix(vault)
    assert "brand" not in index.note("Home.md").text
    touch(vault / "Home.md", "# Home\nbrand new\n")
    index.refresh()
    assert "brand new" in index.note("Home.md").text


def test_memory_index(vault):
    index = VaultIndex(vault, load_schema(vault), ":memory:")
    index.refresh()
    assert index.stats()["notes"] == 4 and not (vault / ".praetorium" / "index.db").exists()
