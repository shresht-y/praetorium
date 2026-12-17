import re

import pytest

from praetorium.index import open_index
from praetorium.query import And, Filter, Not, Or, QueryError, Regex, Scope, Term, parse_query
from praetorium.schema import load_schema
from praetorium.search import search


def find(vault, q, **kw):
    return search(open_index(vault, load_schema(vault)), parse_query(q), **kw)


def test_and_binds_tighter_than_or_as_in_obsidian():
    q = parse_query("meeting work OR meetup personal")
    assert q.soft == [] and q.hard == [
        Or([And([Term("meeting"), Term("work")]), And([Term("meetup"), Term("personal")])])
    ]
    q = parse_query("sqlite (wal OR journal)")
    assert q.soft == [Term("sqlite")] and q.hard == [Or([Term("wal"), Term("journal")])]


def test_parentheses_negation_regex_and_scopes():
    q = parse_query('-(type:project OR tag:moc) /busy_\\w+/ line:(pragma timeout) section:"Gotchas" path:"Old trick"')
    assert q.hard[0] == Not(Or([Filter("type", "project"), Filter("tag", "moc")]))
    assert isinstance(q.hard[1], Regex) and q.hard[1].pattern.pattern == r"busy_\w+"
    assert q.hard[2] == Scope("line", And([Term("pragma"), Term("timeout")]))
    assert q.hard[3] == Scope("section", And([Term("gotchas", True)]))
    assert q.hard[4] == Filter("path", "Old trick")


def test_hyphenated_tokens_become_phrases():
    assert parse_query("busy-timeout").soft == [Term("busy timeout", True)]


@pytest.mark.parametrize(
    "q, message",
    [
        ("(sqlite", "Missing ')'"),
        ("sqlite)", "Unexpected ')'"),
        ("OR sqlite", "OR needs a term"),
        ("sqlite OR", "OR needs a term"),
        ("/(/", "Bad regular expression"),
        ('"open', "closing quote"),
        ("()", "Empty parentheses"),
    ],
)
def test_errors(q, message):
    with pytest.raises(QueryError, match=re.escape(message)):
        parse_query(q)


def test_or_group_is_strict(vault):
    texts = [h.text for h in find(vault, "sqlite (pragma OR checkpoint)", limit=20)]
    assert texts and all("PRAGMA" in t for t in texts)
    assert len(texts) == 2


def test_negated_group(vault):
    paths = {h.note.path for h in find(vault, "sqlite -(type:project OR type:moc)", limit=20)}
    assert paths == {"Knowledge/SQLite.md"}


def test_regex_without_words_scans(vault):
    hits = find(vault, r"/busy_timeout = \d+/")
    assert [(h.note.path, h.line) for h in hits] == [("Knowledge/SQLite.md", 18)]


def test_line_and_section_scopes(vault):
    hits = find(vault, "sqlite line:(fix checkpoint)", limit=20)
    assert [h.line for h in hits] == [19]  # the WAL bullet, whose nested line has both words
    hits = find(vault, "storage section:(decisions)", limit=20)
    assert {h.note.path for h in hits} == {"Projects/demo-app.md"} and all(h.section == "Decisions" for h in hits)


def test_scope_words_are_substrings(vault):
    assert find(vault, "line:(wal_check)")[0].line == 19


def test_repo_and_nested_tags(vault):
    (vault / "Projects" / "demo-app").mkdir()
    (vault / "Projects" / "demo-app" / "Digest.md").write_text(
        "---\ntype: digest\nstatus: active\ntags: [area/storage]\n---\n# Digest\n- 2026-11-25: storage notes.\n",
        encoding="utf-8",
    )
    paths = {h.note.path for h in find(vault, "repo:demo-app", limit=20)}
    assert paths == {"Projects/demo-app.md", "Projects/demo-app/Digest.md"}
    assert [h.note.path for h in find(vault, "tag:area")] == ["Projects/demo-app/Digest.md"]


def test_inline_tags_are_searchable(vault):
    (vault / "Knowledge" / "Tagged.md").write_text("# Tagged\nBody with #windows tag.\n", encoding="utf-8")
    assert [h.note.path for h in find(vault, "tag:windows")] == ["Knowledge/Tagged.md"]


def test_ranking_counts_terms_inside_groups(vault):
    best = find(vault, "database (locked OR busy)")[0]
    assert best.line == 18


# --- regressions from the Phase 2a audit -----------------------------------------------------------------------
def test_m4_top_level_or_is_strict_like_obsidian(vault):
    texts = [h.text for h in find(vault, "wal checkpoint OR busy timeout", limit=20)]
    assert texts and all(("WAL" in t and "checkpoint" in t) or ("busy" in t and "timeout" in t) for t in texts)


def test_m5_a_single_word_in_parentheses_must_match(vault):
    assert find(vault, "sqlite (zebrafish)") == []
    assert find(vault, "sqlite (checkpoint)")[0].line == 19


def test_m6_scopes_match_raw_substrings():
    q = parse_query('line:("busy_timeout = 5000") line:(busy-timeout) line:(the)')
    assert [s.node for s in q.hard] == [
        And([Term("busy_timeout = 5000", True)]),
        And([Term("busy-timeout")]),
        And([Term("the")]),
    ]


def test_m6_scope_phrase_with_punctuation_finds_its_line(vault):
    assert [h.line for h in find(vault, 'line:("busy_timeout = 5000")')] == [18]


def test_l1_excluding_a_word_looks_at_the_unit_not_the_note_title(vault):
    texts = [h.text for h in find(vault, "wal -sqlite", limit=20)]
    assert any("WAL mode" in t for t in texts)


def test_l2_a_leading_slash_without_a_closing_one_is_a_word():
    assert parse_query("/etc/hosts").soft == [Term("etc hosts", True)]


def test_l3_note_filters_inside_scopes_fail_at_parse_time():
    with pytest.raises(QueryError, match="can't go inside"):
        parse_query("line:(path:x)")


# --- where a query error is (Task 3f: the search screen underlines it) -----------------------------------------
@pytest.mark.parametrize(
    ("query", "underlined"),
    [
        ("wal )", ")"),
        ("wal OR", "OR"),
        ("OR wal", "OR"),
        ("the OR wal", "OR"),  # only a stopword on one side
        ("wal OR the", "OR"),
        ("wal ()", "()"),
        ("wal ( )", "( )"),
        ("wal (busy", "("),
        ('wal "busy timeout', '"busy timeout'),
        ("wal [aliases", "[aliases"),
        ("wal line: x", "line:"),
        ("wal type:", "type:"),
        ("line:(busy type:x)", "type:x"),
        ("line:(busy [p:v])", "[p:v]"),
        ("wal /a(/", "/a(/"),
    ],
)
def test_every_query_error_says_where_it_is(query, underlined):
    with pytest.raises(QueryError) as caught:
        parse_query(query)
    err = caught.value
    assert err.position is not None
    assert query[err.position - 1 : err.position - 1 + err.length] == underlined
