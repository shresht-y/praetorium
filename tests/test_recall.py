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
