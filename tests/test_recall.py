"""Recall (`search --recall`, `GET /search?recall=1`), Task 2f increment 2: the bullets to attach to a message, or
none. Run on a copy of the eval vault (eval/vault), whose size and shape are a real vault's in small."""

import json
import shutil
from pathlib import Path

import pytest

from conftest import events
from praetorium.api import Api
from praetorium.cli import EXIT_OK, EXIT_USAGE, main
from praetorium.schema import RecallRule
from praetorium.search import message_words, recall

EVAL_VAULT = Path(__file__).parent.parent / "eval" / "vault"


@pytest.fixture
def vault(tmp_path: Path, monkeypatch) -> Path:
    dest = tmp_path / "vault"
    shutil.copytree(EVAL_VAULT, dest)
    for var in ("PRAETORIUM_AGENT", "PRAETORIUM_ROLE", "PRAETORIUM_SESSION", "PRAETORIUM_URL", "PRAETORIUM_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("PRAETORIUM_VAULT", str(dest))
    return dest


def attach(capsys, message: str, *extra: str) -> tuple[int, list[dict], str]:
    code = main(["search", message, "--recall", "--json", *extra])
    out, err = capsys.readouterr()
    return code, (json.loads(out)["results"] if code == EXIT_OK else []), err


def test_a_message_gets_its_bullet_with_its_strength(vault, capsys):
    code, results, _ = attach(capsys, "every docker build reinstalls all the dependencies from scratch, so slow")
    assert code == EXIT_OK and 1 <= len(results) <= 2
    assert results[0]["note"] == "Knowledge/Docker.md" and "Copy the lock file first" in results[0]["text"]
    assert all(r["strength"] >= RecallRule().min_strength for r in results)
    assert events(vault)[-1]["detail"]["recall"] is True


@pytest.mark.parametrize(
    "message",
    [
        "write a haiku about autumn leaves falling in the park",
        "can you please help me with this, thanks",  # stop words only
        "explain the difference between a list and a tuple in python",  # one generic word matches
    ],
)
def test_a_message_nothing_fits_attaches_nothing(vault, capsys, message):
    code, results, _ = attach(capsys, message)
    assert code == EXIT_OK and results == []
    main(["search", message, "--recall"])
    assert capsys.readouterr().out.strip() == "No results."


def test_a_message_is_plain_words_never_query_grammar(vault, capsys):
    # As a query, `-type:knowledge` would exclude the answer and the quotes and parentheses would be grammar.
    message = 'sqlite says "database is locked" (two writers) -type:knowledge OR busy_timeout path:Home'
    code, results, err = attach(capsys, message)
    assert code == EXIT_OK, err
    assert results and results[0]["note"] == "Knowledge/SQLite.md" and "busy_timeout" in results[0]["text"]


def test_catalogs_paragraphs_superseded_bullets_and_archived_notes_are_never_attached(vault, capsys):
    docker = vault / "Knowledge" / "Docker.md"
    docker.write_text(
        docker.read_text(encoding="utf-8") + "\nZebra quartz flamingo kites: a paragraph, not a bullet.\n",
        encoding="utf-8",
    )
    cases = {
        "zebra quartz flamingo kites": "Knowledge/Docker.md",  # a paragraph
        "sqlite database locked errors: retry the write in a loop with a sleep": "Knowledge/Old tricks.md",  # archived
        "cache forecast responses for 30 minutes, 1,000 calls a day on the free plan": None,  # superseded
        "SQLite WAL busy timeouts FTS5 copying databases": "Home.md",  # the catalog's line
    }
    for message, never in cases.items():
        _, results, _ = attach(capsys, message)
        assert all(r["note"] != never for r in results), message
        if never is None:
            assert all("Superseded" not in r["text"] for r in results)
    # plain search does find the paragraph: recall's rule is what leaves it out
    main(["search", "zebra quartz flamingo kites", "--json"])
    assert json.loads(capsys.readouterr().out)["results"][0]["note"] == "Knowledge/Docker.md"


def test_the_vault_schema_tunes_the_rule_and_limit_overrides_it(vault, capsys):
    message = "explain the difference between a list and a tuple in python"
    assert attach(capsys, message)[1] == []
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "schema.toml").write_text(
        "[recall]\nlimit = 3\nmin_words = 1\nmin_strength = 0\nrelative = 0\n", encoding="utf-8"
    )
    assert len(attach(capsys, message)[1]) == 3
    assert len(attach(capsys, message, "--limit", "1")[1]) == 1


@pytest.mark.parametrize(
    ("table", "complaint"),
    [
        ("min_words = 0", "limit and min_words must be at least 1"),
        ("relative = 1.5", "relative from 0 to 1"),
        ('skip_types = ["a b"]', "skip_types must be note type names"),
    ],
)
def test_a_bad_recall_table_is_a_usage_error(vault, capsys, table, complaint):
    (vault / ".praetorium").mkdir(exist_ok=True)
    (vault / ".praetorium" / "schema.toml").write_text(f"[recall]\n{table}\n", encoding="utf-8")
    code, _, err = attach(capsys, "docker build cache dependencies lock file")
    assert code == EXIT_USAGE and complaint in err


@pytest.mark.parametrize("extra", [("--unit", "note"), ("--all",)])
def test_recall_takes_no_unit_or_all(vault, capsys, extra):
    code, _, err = attach(capsys, "docker build cache dependencies", *extra)
    assert code == EXIT_USAGE and "--recall attaches bullets" in err


def test_runners_up_need_a_share_of_the_best_score(vault):
    loose = RecallRule(limit=5, min_words=1, min_strength=0, relative=0)
    with Api(vault) as api:
        everything = recall(api.index, "sqlite database locked windows", loose, limit=5)
        strict = recall(api.index, "sqlite database locked windows", RecallRule(**{**loose.__dict__, "relative": 1}))
    assert len(everything) == 5
    assert [h.score for h in strict] == [everything[0].score] * len(strict) and len(strict) < 5


def test_message_words():
    assert message_words("Can you FIX the update_frontmatter bug? Ctrl+C, ctrl+c and a b c") == [
        "update_frontmatter",
        "bug",
        "ctrl+c",
    ]
    assert message_words("x " * 5000 + "sqlite") == []  # only the first 4,000 characters count


def test_recall_through_the_engine(vault, daemon, client):
    status, body = client.call("GET", "/search?q=sqlite+database+is+locked+under+parallel+writers&recall=1")
    assert status == 200 and body["results"][0]["note"] == "Knowledge/SQLite.md"
    assert "strength" in body["results"][0] and len(body["results"]) <= 2
    status, body = client.call("GET", "/search?q=write+a+haiku+about+autumn+leaves&recall=1")
    assert status == 200 and body == {"results": []}
    assert events(vault)[-1]["detail"]["recall"] is True


# --- the recall inspector (Task 3f): the rule, the message's words and the near misses ------------------------
def eval_messages() -> list[str]:
    import tomllib

    cases = tomllib.loads((Path(__file__).parent.parent / "eval" / "recall.toml").read_text(encoding="utf-8"))
    return [c["q"] for c in cases["case"]]


def test_explaining_recall_never_changes_what_it_attaches(vault):
    from praetorium.index import open_index
    from praetorium.schema import load_schema
    from praetorium.search import MISS_VERDICTS, NEAR_MISSES

    index = open_index(vault, load_schema(vault))
    try:
        rule = index.schema.recall
        seen: set[str] = set()
        for message in eval_messages():
            plain = recall(index, message, rule)
            misses: list = []
            explained = recall(index, message, rule, misses=misses)
            assert [(h.note.path, h.line) for h in explained] == [(h.note.path, h.line) for h in plain]
            assert len(misses) <= NEAR_MISSES
            for hit, verdict in misses:
                assert verdict in MISS_VERDICTS
                seen.add(verdict)
                block = hit.note.blocks[hit.idx]
                if verdict == "paragraph":
                    assert block.kind == "para"
                    continue
                assert block.kind == "bullet"
                if verdict == "few_words":
                    assert len(hit.words) < rule.min_words
                elif verdict == "weak":
                    assert len(hit.words) >= rule.min_words and hit.strength < rule.min_strength
            for hit in explained:
                assert len(hit.words) >= rule.min_words and hit.strength >= rule.min_strength
        assert {"few_words", "weak", "below_best"} <= seen  # the eval's messages show the common reasons
    finally:
        index.close()


def test_a_candidate_past_the_limit_is_over_limit(vault):
    from praetorium.index import open_index
    from praetorium.schema import load_schema

    index = open_index(vault, load_schema(vault))
    try:
        message = "every docker build reinstalls all the dependencies from scratch, so slow"
        misses: list = []
        attached = recall(index, message, index.schema.recall, limit=1, misses=misses)
        assert len(attached) == 1
        assert {v for _, v in misses} & {"over_limit", "below_best"}  # read on past where recall stops
    finally:
        index.close()


def test_the_api_explains_recall_and_agents_answers_stay_the_same(vault):
    from dataclasses import asdict

    from praetorium.schema import load_schema

    with Api(vault) as api:
        message = "every docker build reinstalls all the dependencies from scratch, so slow"
        plain = api.search(message, recall=True)
        explained = api.search(message, recall=True, explain=True)
        empty = api.search("please fix the file", recall=True, explain=True)
    assert set(plain) == {"results", "tokens"} and all("words" not in r for r in plain["results"])
    assert [r["text"] for r in explained["results"]] == [r["text"] for r in plain["results"]]
    assert explained["words"] == message_words(message)
    rule = load_schema(vault).recall
    assert explained["rule"] == {**asdict(rule), "skip_types": list(rule.skip_types)}
    assert all(r["words"] and "match" in r for r in explained["results"])
    assert all({"verdict", "words", "note", "text"} <= set(m) for m in explained["near_misses"])
    assert empty == {"results": [], "words": [], "rule": explained["rule"], "near_misses": []}


# --- review findings (docs/reviews/2026-12-13-phase-3f-audit.md) ----------------------------------------------------
@pytest.fixture
def index(vault):
    from praetorium.index import open_index
    from praetorium.schema import load_schema

    ix = open_index(vault, load_schema(vault))
    yield ix
    ix.close()


def explained(index, message: str, **kw) -> tuple[list, list]:
    misses: list = []
    return recall(index, message, index.schema.recall, misses=misses, **kw), misses


def test_l1_each_candidates_checks_are_the_rule_as_recall_compared_it_unrounded(index):
    rule = index.schema.recall
    for message in eval_messages():
        attached, misses = explained(index, message)
        best = attached[0].score if attached else None
        for hit in attached:
            assert hit.checks == {"words": True, "strength": True, "score": True}
        for hit, verdict in misses:
            # weighed before anything was attached (it ranks above the first one): no best to compare with yet
            first = best is None or (hit.score >= best and hit.checks["score"] is None)
            share = None if first else hit.score >= rule.relative * best
            if verdict == "paragraph":
                assert hit.checks == {"words": None, "strength": None, "score": share}
                continue
            assert hit.checks == {
                "words": len(hit.words) >= rule.min_words,
                "strength": hit.strength >= rule.min_strength,
                "score": share,
            }
            assert {"few_words": not hit.checks["words"], "weak": not hit.checks["strength"]}.get(verdict, True)


def test_l1_the_api_carries_each_candidates_checks_and_agents_never_see_them(vault):
    with Api(vault) as api:
        message = "my script fails with database is locked when two workers write to sqlite at the same time"
        plain = api.search(message, recall=True)
        answer = api.search(message, recall=True, explain=True)
    assert all("checks" not in r for r in plain["results"])
    assert all(r["checks"] == {"words": True, "strength": True, "score": True} for r in answer["results"])
    assert all(set(m["checks"]) == {"words", "strength", "score"} for m in answer["near_misses"])


def test_l7_a_bullet_recall_attached_but_the_budget_cut_is_an_over_budget_near_miss(vault):
    message = "my script fails with database is locked when two workers write to sqlite at the same time"
    with Api(vault) as api:
        full = api.search(message, recall=True, explain=True)
        assert len(full["results"]) == 2
        cut = api.search(message, recall=True, explain=True, budget=full["results"][0]["tokens"])
    assert [r["line"] for r in cut["results"]] == [full["results"][0]["line"]]
    dropped = full["results"][1]
    first = cut["near_misses"][0]
    assert (first["line"], first["verdict"], first["checks"]) == (dropped["line"], "over_budget", dropped["checks"])
    scores = [m["score"] for m in cut["near_misses"]]
    assert scores == sorted(scores, reverse=True) and len(scores) <= 8  # still in BM25 order, still at most 8


def test_l12_below_best_and_over_limit_misses_agree_with_the_rule_and_come_in_bm25_order(index):
    rule = index.schema.recall
    seen = set()
    for message in eval_messages():
        for limit in (None, 1):
            attached, misses = explained(index, message, limit=limit)
            want = limit or rule.limit
            scores = [h.score for h, _ in misses]
            assert scores == sorted(scores, reverse=True), message
            for hit, verdict in misses:
                seen.add(verdict)
                if verdict == "below_best":
                    assert attached and len(attached) < want and hit.score < rule.relative * attached[0].score
                elif verdict == "over_limit":
                    assert len(attached) == want
    assert {"below_best", "over_limit"} <= seen


def test_l12_recall_examines_at_most_candidates_bullets(index, monkeypatch):
    import praetorium.search as search_module

    message = "every docker build reinstalls all the dependencies from scratch, so slow"
    attached, misses = explained(index, message)
    assert len(attached) + len(misses) > 3  # this message has more candidates than the cap below
    monkeypatch.setattr(search_module, "CANDIDATES", 3)
    attached, misses = explained(index, message)
    assert len(attached) + len(misses) <= 3
