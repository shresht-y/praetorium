"""The retrieval eval (evaluation.py, `prae eval`), Task 2f increment 1: case files, label checks, verdicts, the gate,
and the same run through the engine."""

import json
import shutil
from pathlib import Path

import pytest

from praetorium import evaluation
from praetorium.cli import EXIT_EVAL, EXIT_OK, EXIT_USAGE, main
from praetorium.errors import UsageError

EVAL = Path(__file__).parent.parent / "eval"


def run(capsys, *argv):
    code = main(list(argv))
    out, err = capsys.readouterr()
    return code, out, err


def cases_file(tmp_path: Path, text: str) -> Path:
    path = tmp_path / "cases.toml"
    path.write_text(text, encoding="utf-8")
    return path


LOCKED = """
[search]
limit = 2

[[case]]
q = "database is locked with parallel writers"
note = "SQLite"
match = "busy_timeout"

[[case]]
q = "bm25 negative scores"
note = "Knowledge/SQLite.md"
block = "^b-bm25"

[[case]]
q = "zebra giraffe safari"
nothing = true
"""


def test_the_eval_vault_runs_and_every_label_names_one_bullet(tmp_path, capsys, monkeypatch):
    monkeypatch.delenv("PRAETORIUM_URL", raising=False)
    vault = tmp_path / "vault"
    shutil.copytree(EVAL / "vault", vault)  # the eval writes search events into the vault's .praetorium/
    code, out, err = run(capsys, "eval", str(EVAL / "recall.toml"), "--vault", str(vault), "--json")
    assert code == EXIT_OK, err
    summary = json.loads(out)["summary"]
    assert (summary["should_hit"], summary["should_be_empty"]) == (20, 7)
    assert json.loads(out)["gate"] == {
        "checked": {"hits": 17, "found": 18, "false_attaches": 0, "median_tokens": 200},
        "failed": [],
    }


def test_verdicts_gate_and_text_report(vault, tmp_path, capsys):
    path = cases_file(tmp_path, LOCKED + "\n[gate]\nhits = 2\nfalse_attaches = 0\nmedian_tokens = 500\n")
    code, out, _ = run(capsys, "eval", str(path), "--vault", str(vault))
    assert code == EXIT_OK
    assert out.splitlines()[0].startswith("eval: cases.toml (3 cases; limit 2)")
    assert "hits 2/2" in out and "false attaches 0/1" in out and "gate: pass" in out

    strict = cases_file(tmp_path, LOCKED + "\n[gate]\nhits = 3\nfound = 3\nmedian_tokens = 1\n")
    code, out, _ = run(capsys, "eval", str(strict), "--vault", str(vault), "--json")
    assert code == EXIT_EVAL
    failed = json.loads(out)["gate"]["failed"]
    assert failed[:2] == ["hits 2 < 3", "found 2 < 3"] and failed[2].startswith("median answer")


def test_a_wrong_first_result_is_late_or_a_miss_and_shows_what_came_first(vault, tmp_path, capsys):
    path = cases_file(
        tmp_path,
        """
[search]
limit = 3

[[case]]
q = "SQLite busy timeout database locked"
note = "SQLite"
match = "wal_checkpoint"

[[case]]
q = "SQLite busy timeout database locked"
note = "SQLite"
match = "smaller is better"
""",
    )
    code, out, _ = run(capsys, "eval", str(path), "--vault", str(vault), "--json")
    assert code == EXIT_OK  # no gate: a report only
    verdicts = [c["verdict"] for c in json.loads(out)["cases"]]
    assert verdicts[0] in ("late", "miss") and verdicts[1] in ("late", "miss")
    _, text, _ = run(capsys, "eval", str(path), "--vault", str(vault))
    assert "first: Knowledge/SQLite › Gotchas:" in text


def test_a_false_attach_is_counted(vault, tmp_path, capsys):
    path = cases_file(tmp_path, '[[case]]\nq = "database locked"\nnothing = true\n[gate]\nfalse_attaches = 0\n')
    code, out, _ = run(capsys, "eval", str(path), "--vault", str(vault))
    assert code == EXIT_EVAL
    assert "FALSE" in out and "false attaches 1 > 0" in out


def test_labels_that_name_no_bullet_or_several_are_all_reported(vault, tmp_path, capsys):
    path = cases_file(
        tmp_path,
        """
[[case]]
q = "a"
note = "SQLite"
match = "no such words anywhere"

[[case]]
q = "b"
note = "SQLite"
match = "2026-11"

[[case]]
q = "c"
note = "No such note"
match = "x"

[[case]]
q = "d"
note = "SQLite"
block = "b-none"
""",
    )
    code, _, err = run(capsys, "eval", str(path), "--vault", str(vault))
    assert code == EXIT_USAGE
    assert "case 1: 0 bullets" in err and "case 2: 3 bullets" in err
    assert "case 3:" in err and "case 4:" in err and "b-none" in err


@pytest.mark.parametrize(
    ("text", "complaint"),
    [
        ("[[case]]\nq = 'x'\nnothing = true\n[serach]\nunit = 'note'\n", "unknown tables serach"),
        ("[search]\nlimt = 2\n[[case]]\nq = 'x'\nnothing = true\n", "unknown [search] keys limt"),
        ("[gate]\nhit = 2\n[[case]]\nq = 'x'\nnothing = true\n", "unknown [gate] keys hit"),
        ("[gate]\nhits = 'all'\n[[case]]\nq = 'x'\nnothing = true\n", "whole numbers"),
        ("[gate]\nhits = 2\n", "no [[case]] entries"),
        ("[[case]]\nq = 'x'\nnote = 'SQLite'\nmatch = 'y'\nnotes = 'z'\n", "case 1: unknown keys notes"),
        ("[[case]]\nnothing = true\n", "`q` (the message) is missing"),
        ("[[case]]\nq = 'x'\nnothing = true\nnote = 'SQLite'\n", "names no bullet"),
        ("[[case]]\nq = 'x'\nnote = 'SQLite'\n", "name the expected bullet"),
        ("[[case]\nq = 'x'\n", "Can't read the case file"),
    ],
)
def test_malformed_case_files_are_usage_errors(tmp_path, text, complaint):
    with pytest.raises(UsageError, match=None) as caught:
        evaluation.load(cases_file(tmp_path, text))
    assert complaint in str(caught.value)


def test_a_missing_case_file_is_a_usage_error(vault, tmp_path, capsys):
    code, _, err = run(capsys, "eval", str(tmp_path / "nope.toml"), "--vault", str(vault))
    assert code == EXIT_USAGE and "Can't read the case file" in err


def test_eval_is_not_an_mcp_tool():
    from praetorium.mcp import NOT_TOOLS

    assert "eval" in NOT_TOOLS


def test_the_same_cases_run_through_the_engine(daemon, tokens, tmp_path, capsys, monkeypatch):
    token, _ = tokens.new("eval")
    monkeypatch.setenv("PRAETORIUM_URL", daemon.urls[0])
    monkeypatch.setenv("PRAETORIUM_TOKEN", token)
    path = cases_file(tmp_path, LOCKED + "\n[gate]\nhits = 2\nfalse_attaches = 0\n")
    code, out, err = run(capsys, "eval", str(path), "--json")
    assert code == EXIT_OK, err
    result = json.loads(out)
    assert result["summary"]["hits"] == 2
    assert result["cases"][1]["results"][0]["block"] == "b-bm25"
