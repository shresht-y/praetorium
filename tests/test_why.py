"""Why each search result matched (Task 3f): `search.why`, `Api.search(explain=True)` and `/search?why=1`."""

from pathlib import Path

import pytest

from praetorium.api import Api
from praetorium.index import open_index
from praetorium.query import parse_query
from praetorium.schema import load_schema
from praetorium.search import MATCH_FIELDS, recall, search, why

WEBHOOK = """---
type: pattern
status: active
summary: Record the delivery ID before applying side effects.
aliases: [ErrDuplicateEvent, Duplicate delivery]
---
# Webhook processing

## Idempotency
- Record the delivery ID before applying side effects; repeated deliveries reuse the same key.
- Keep the lock short with `pg_advisory_xact_lock` held for one transaction.
- Reach for an advisory lock before a table lock.

## Worker
The worker claims a job like this:

```sql
SELECT pg_try_advisory_lock(42);
```
"""


@pytest.fixture
def ix(vault: Path):
    (vault / "Patterns").mkdir()
    (vault / "Patterns" / "Webhook processing.md").write_text(WEBHOOK, encoding="utf-8", newline="\n")
    index = open_index(vault, load_schema(vault))
    yield index
    index.close()


def explain(ix, q: str, **kw) -> list[tuple[str, list[dict]]]:
    query = parse_query(q)
    hits = search(ix, query, limit=20, **kw)
    return [(h.text, m) for h, m in zip(hits, why(ix, query, hits), strict=True)]


def first(ix, q: str, path: str = "Patterns/Webhook processing.md", **kw) -> list[dict]:
    query = parse_query(q)
    hits = [h for h in search(ix, query, limit=50, **kw) if h.note.path == path]
    assert hits, f"no hit in {path} for {q!r}"
    return why(ix, query, hits[:1])[0]


def fields(match: list[dict]) -> list[str]:
    return [m["field"] for m in match]


def test_an_alias_equal_to_the_query_is_an_exact_alias_match_and_not_also_an_alias_match(ix):
    match = first(ix, "ErrDuplicateEvent", unit="note")
    assert match[0] == {"field": "exact_alias", "words": ["ErrDuplicateEvent"]}
    assert "alias" not in fields(match)


def test_an_alias_equal_to_all_the_plain_words_together_is_exact(ix):
    match = first(ix, "duplicate delivery", unit="note")
    assert match[0] == {"field": "exact_alias", "words": ["Duplicate delivery"]}


def test_a_word_of_an_alias_is_an_alias_match(ix):
    match = first(ix, "duplicate", unit="note")
    assert {"field": "alias", "words": ["duplicate"]} in match
    assert "exact_alias" not in fields(match)


def test_title_and_heading_give_a_bullet_its_context(ix):
    match = first(ix, "webhook idempotency record")
    assert match == [
        {"field": "title", "words": ["webhook"]},
        {"field": "heading", "words": ["idempotency"]},
        {"field": "body", "words": ["record"]},
    ]


def test_a_notes_summary_is_its_own_field(ix):
    match = first(ix, '"side effects"', unit="note")
    assert {"field": "summary", "words": ["side effects"]} in match
    assert "heading" not in fields(match)


def test_a_word_only_in_inline_code_is_a_code_match(ix):
    match = first(ix, "pg_advisory_xact_lock")
    assert match == [{"field": "code", "words": ["pg_advisory_xact_lock"]}]


def test_a_word_only_in_a_fenced_block_is_a_code_match(ix):
    match = first(ix, "pg_try_advisory_lock", unit="section")
    assert match == [{"field": "code", "words": ["pg_try_advisory_lock"]}]


def test_a_word_in_prose_as_well_as_code_is_a_body_match(ix):
    match = first(ix, "advisory", unit="section")
    assert match == [{"field": "body", "words": ["advisory"]}]


def test_a_stemmed_match_counts_as_body(ix):
    match = first(ix, "deliveries repeating")  # "repeating" matches "repeated" only by its stem
    assert {"field": "body", "words": ["deliveries", "repeating"]} in match


def test_fields_come_strongest_first(ix):
    for _, match in explain(ix, "webhook duplicate delivery idempotency advisory lock"):
        order = [MATCH_FIELDS.index(f) for f in fields(match)]
        assert order == sorted(order)


def test_regexes_and_scopes_are_named(ix):
    match = first(ix, "advisory /advisory lock/ line:(table lock)")
    assert match[-2:] == [{"field": "regex", "words": ["/advisory lock/"]}, {"field": "scope", "words": ["line:"]}]


def test_a_regex_alone_matches_by_regex(ix):
    assert first(ix, r"/pg_\w+_xact_lock/") == [{"field": "regex", "words": [r"/pg_\w+_xact_lock/"]}]


def test_a_note_listed_by_its_filters_matched_by_filter(ix):
    match = first(ix, "type:pattern [aliases:ErrDuplicateEvent]")
    assert match == [{"field": "filter", "words": ["type:pattern", "[aliases:ErrDuplicateEvent]"]}]


def test_excluded_words_are_never_a_reason(ix):
    match = first(ix, "advisory -table")
    assert all("table" not in m["words"] for m in match)


def test_either_side_of_an_or_can_be_the_reason(ix):
    match = first(ix, "advisory OR nonexistentword")  # a strict OR: the word must be in the bullet itself
    assert match == [{"field": "body", "words": ["advisory"]}]


def test_recall_hits_are_explained_by_the_recall_query(ix):
    from praetorium.search import recall_query

    message = "repeated deliveries reuse the same key when we record the delivery ID"
    rule = ix.schema.recall
    hits = recall(ix, message, rule)
    assert hits and hits[0].note.path == "Patterns/Webhook processing.md"
    query = recall_query(message, rule)
    assert query is not None
    assert "body" in fields(why(ix, query, hits)[0])
    assert recall_query("please fix the file", rule) is None


# --- review findings (docs/reviews/2026-12-13-phase-3f-audit.md) ----------------------------------------------------
def test_m2_an_exact_alias_leaves_the_other_words_that_matched_aliases_listed(ix):
    # "ErrDuplicateEvent" is an exact alias; "delivery" matched the other alias and counted in the ranking
    match = first(ix, "ErrDuplicateEvent delivery", unit="note")
    assert match[:2] == [
        {"field": "exact_alias", "words": ["ErrDuplicateEvent"]},
        {"field": "alias", "words": ["delivery"]},
    ]


def test_m2_a_word_an_exact_alias_holds_isnt_listed_again_as_alias(ix):
    match = first(ix, "duplicate delivery", unit="note")
    assert match[0] == {"field": "exact_alias", "words": ["Duplicate delivery"]}
    assert "alias" not in fields(match)


def test_m2_a_word_matching_the_exact_alias_only_by_its_stem_isnt_listed_again_as_alias(vault, ix):
    (vault / "Invoices.md").write_text(
        "---\ntype: project\nstatus: active\naliases: [invoices]\n---\n# Invoice tool\n\n- Numbers per day.\n",
        encoding="utf-8",
        newline="\n",
    )
    ix.refresh()
    match = first(ix, "invoice invoices numbers", path="Invoices.md", unit="note")
    assert match[0] == {"field": "exact_alias", "words": ["invoices"]}
    assert "alias" not in fields(match)  # "invoice" found the same alias by its stem: no other alias matched


def test_m2_a_word_the_exact_alias_holds_isnt_listed_as_alias_though_another_alias_has_it_too(vault, ix):
    # the live re-check's case: "atlas" is an exact alias and a word of another alias; only "tiles" is left over
    (vault / "Maps.md").write_text(
        "---\ntype: project\nstatus: active\naliases: [atlas, cloud atlas, map tiles]\n---\n# Maps\n\n- Runs.\n",
        encoding="utf-8",
        newline="\n",
    )
    ix.refresh()
    match = first(ix, "atlas tiles", path="Maps.md", unit="note")
    assert match[:2] == [
        {"field": "exact_alias", "words": ["atlas"]},
        {"field": "alias", "words": ["tiles"]},
    ]


def test_l2_a_regex_on_one_side_of_an_or_is_named_only_for_the_hits_it_matched(ix):
    by_text = dict(explain(ix, "record OR /pg_advisory_xact_lock/"))
    record = next(m for t, m in by_text.items() if t.startswith("- Record the delivery"))
    lock = next(m for t, m in by_text.items() if t.startswith("- Keep the lock short"))
    assert record == [{"field": "body", "words": ["record"]}]
    assert lock == [{"field": "regex", "words": ["/pg_advisory_xact_lock/"]}]


def test_l2_a_scope_is_named_only_for_the_hits_it_holds_for(ix):
    by_text = dict(explain(ix, "record OR line:(table lock)"))
    assert all("scope" not in fields(m) for t, m in by_text.items() if not t.startswith("- Reach for"))
    assert {"field": "scope", "words": ["line:"]} in next(m for t, m in by_text.items() if t.startswith("- Reach for"))


def test_l3_an_alias_holding_a_stop_word_is_exact_when_typed_without_quotes(vault, ix):
    (vault / "Patterns" / "Locks.md").write_text(
        "---\ntype: pattern\nstatus: active\naliases: [The Lock Manager]\n---\n# Locks\n\n- One owner per lock.\n",
        encoding="utf-8",
        newline="\n",
    )
    ix.refresh()
    for q in ("the lock manager", '"the lock manager"', "lock manager"):
        match = first(ix, q, path="Patterns/Locks.md", unit="note")
        assert match[0] == {"field": "exact_alias", "words": ["The Lock Manager"]}, q
        assert "alias" not in fields(match), q


def test_l6_a_write_between_the_search_and_its_explanation_leaves_every_hit_its_reason(vault, ix, monkeypatch):
    import praetorium.api as api_module

    real_why = api_module.why

    def write_then_explain(index, query, hits):  # another worker's write lands between the two reads
        with Api(vault) as other:
            other.append("Webhook processing", "Idempotency", "2026-12-13: A later bullet about retries.")
        return real_why(index, query, hits)

    monkeypatch.setattr(api_module, "why", write_then_explain)
    with Api(vault) as api:
        answer = api.search("webhook idempotency record", explain=True)
    assert answer["results"] and all(r["match"] for r in answer["results"])


# --- through the API and HTTP ----------------------------------------------------------------------------------
def test_explain_adds_match_and_the_plain_answer_is_unchanged(vault, ix):
    with Api(vault) as api:
        plain = api.search("webhook idempotency record")
        explained = api.search("webhook idempotency record", explain=True)
        recalled = api.search("repeated deliveries reuse the same key", recall=True, explain=True)
        none = api.search("nonexistentword", explain=True)
    assert all("match" not in r for r in plain["results"])  # agents' answers don't grow
    assert [{k: v for k, v in r.items() if k != "match"} for r in explained["results"]] == plain["results"]
    assert explained["results"][0]["match"][0] == {"field": "title", "words": ["webhook"]}
    assert recalled["results"] and all("match" in r for r in recalled["results"])
    assert none == {"results": []}


def test_the_search_route_explains_with_why(ix, client):
    status, body = client.get("/search?q=ErrDuplicateEvent&unit=note&why=1")
    assert status == 200
    assert body["results"][0]["match"][0] == {"field": "exact_alias", "words": ["ErrDuplicateEvent"]}
    status, body = client.get("/search?q=ErrDuplicateEvent&unit=note")
    assert "match" not in body["results"][0]


def test_the_search_route_says_where_a_query_error_is_and_prints_and_explains_recall(ix, client):
    from urllib.parse import quote

    status, body = client.get("/search?q=" + quote("wal (busy"))
    assert (status, body["error"], body["position"], body["length"]) == (400, "usage", 5, 1)
    status, body = client.get("/search?q=x&unit=paragraph")
    assert status == 400 and "position" not in body  # not a query error: no place to underline
    status, body = client.get("/search?q=" + quote("webhook idempotency record") + "&printed=1")
    assert status == 200 and body["printed"].startswith("1. Patterns/Webhook processing › Idempotency")
    message = quote("repeated deliveries reuse the same key when we record the delivery ID")
    status, body = client.get(f"/search?q={message}&recall=1&why=1&printed=1")
    assert status == 200 and {"words", "rule", "near_misses", "printed"} <= set(body)
    assert body["results"] and all(r["words"] for r in body["results"])
